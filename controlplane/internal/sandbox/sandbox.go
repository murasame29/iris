// Package sandbox は Agent Sandbox (agents.x-k8s.io/v1beta1) の CR を作成・照合・回収する。
// CRD の Go 型には依存せず、unstructured で扱う。
package sandbox

import (
	"context"
	"errors"
	"fmt"
	"strings"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/utils/ptr"
	"sigs.k8s.io/controller-runtime/pkg/client"

	irisv1 "github.com/murasame29/iris/controlplane/api/v1alpha1"
)

var GVK = schema.GroupVersionKind{Group: "agents.x-k8s.io", Version: "v1beta1", Kind: "Sandbox"}

const DefaultProfile = "default"

var (
	ErrUnknownProfile = errors.New("profile is not in the allow-list")
	ErrNotOwned       = errors.New("sandbox is not owned by this run")
)

// Profile は管理者が許可した実行条件。Run の spec から上書きできない。
type Profile struct {
	Image            string
	RuntimeClassName string
}

// Profiles は管理者の許可リスト。
type Profiles map[string]Profile

// Resolve は名前を解決する。許可リストにない名前は、既定値に置き換えずに拒否する。
func (p Profiles) Resolve(name string) (Profile, error) {
	if name == "" {
		name = DefaultProfile
	}
	profile, ok := p[name]
	if !ok {
		return Profile{}, fmt.Errorf("%w: %q", ErrUnknownProfile, name)
	}
	if !strings.Contains(profile.Image, "@sha256:") {
		return Profile{}, fmt.Errorf("profile %q: image must be pinned by digest", name)
	}
	return profile, nil
}

// Name は Run と試行番号から決まる Sandbox 名。
func Name(run string, attempt int32) string { return fmt.Sprintf("%s-a%d", run, attempt) }

type Manager struct {
	Client client.Client
}

func newObject() *unstructured.Unstructured {
	obj := &unstructured.Unstructured{}
	obj.SetGroupVersionKind(GVK)
	return obj
}

// Object は Owns() 用の空の Sandbox を返す。
func Object() *unstructured.Unstructured { return newObject() }

// Get は Sandbox を取得する。
func (m *Manager) Get(ctx context.Context, namespace, name string) (*unstructured.Unstructured, error) {
	obj := newObject()
	err := m.Client.Get(ctx, types.NamespacedName{Namespace: namespace, Name: name}, obj)
	return obj, err
}

// OwnedBy は Sandbox の controller が run かを確認する。
func OwnedBy(obj *unstructured.Unstructured, run *irisv1.Run) bool {
	for _, ref := range obj.GetOwnerReferences() {
		if ref.Controller != nil && *ref.Controller && ref.UID == run.UID && ref.Kind == "Run" {
			return true
		}
	}
	return false
}

// Create は Sandbox を作成する。UID が得られない場合はエラーにする。
func (m *Manager) Create(ctx context.Context, run *irisv1.Run, attempt int32, profile Profile) (*unstructured.Unstructured, error) {
	obj := build(run, attempt, profile)
	if err := m.Client.Create(ctx, obj); err != nil {
		return nil, err
	}
	if obj.GetUID() == "" {
		return nil, errors.New("sandbox was created without a UID")
	}
	return obj, nil
}

// Delete は記録した UID を条件に Sandbox を削除する。既に無い、または UID が変わっている場合は何もしない。
func (m *Manager) Delete(ctx context.Context, namespace, name string, uid types.UID) error {
	obj := newObject()
	obj.SetNamespace(namespace)
	obj.SetName(name)
	err := m.Client.Delete(ctx, obj, client.Preconditions{UID: &uid}, client.PropagationPolicy(metav1.DeletePropagationBackground))
	if apierrors.IsNotFound(err) || apierrors.IsConflict(err) {
		return nil
	}
	return err
}

func build(run *irisv1.Run, attempt int32, profile Profile) *unstructured.Unstructured {
	obj := newObject()
	obj.SetNamespace(run.Namespace)
	obj.SetName(Name(run.Name, attempt))
	obj.SetLabels(map[string]string{"iris.murasame29.dev/run": run.Name})
	obj.SetOwnerReferences([]metav1.OwnerReference{{
		APIVersion:         irisv1.GroupVersion.String(),
		Kind:               "Run",
		Name:               run.Name,
		UID:                run.UID,
		Controller:         ptr.To(true),
		BlockOwnerDeletion: ptr.To(true),
	}})

	pod := map[string]any{
		"automountServiceAccountToken":  false,
		"enableServiceLinks":            false,
		"restartPolicy":                 "Never",
		"terminationGracePeriodSeconds": int64(2),
		"securityContext": map[string]any{
			"runAsNonRoot":   true,
			"runAsUser":      int64(10001),
			"runAsGroup":     int64(10001),
			"fsGroup":        int64(10001),
			"seccompProfile": map[string]any{"type": "RuntimeDefault"},
		},
		"containers": []any{map[string]any{
			"name":    "workspace",
			"image":   profile.Image,
			"command": []any{"sh", "-ec", "mkdir -p /work/home && exec sleep 86400"},
			"env":     []any{map[string]any{"name": "HOME", "value": "/work/home"}},
			"securityContext": map[string]any{
				"allowPrivilegeEscalation": false,
				"readOnlyRootFilesystem":   true,
				"capabilities":             map[string]any{"drop": []any{"ALL"}},
			},
			"resources": map[string]any{"limits": map[string]any{
				"cpu": "1", "memory": "512Mi", "ephemeral-storage": "512Mi",
			}},
			"volumeMounts": []any{map[string]any{"name": "work", "mountPath": "/work"}},
		}},
		"volumes": []any{map[string]any{"name": "work", "emptyDir": map[string]any{"sizeLimit": "256Mi"}}},
	}
	if profile.RuntimeClassName != "" {
		pod["runtimeClassName"] = profile.RuntimeClassName
	}

	obj.Object["spec"] = map[string]any{
		"shutdownPolicy": "Delete",
		"shutdownTime":   run.Spec.Deadline.UTC().Format("2006-01-02T15:04:05Z"),
		"service":        false,
		"podTemplate": map[string]any{
			"metadata": map[string]any{"labels": map[string]any{
				"role": "run", "run": run.Name,
			}},
			"spec": pod,
		},
	}
	return obj
}

// Ready は Sandbox が削除中でなく、Ready 条件が True かを返す。
func Ready(obj *unstructured.Unstructured) bool {
	if obj.GetDeletionTimestamp() != nil {
		return false
	}
	conditions, _, _ := unstructured.NestedSlice(obj.Object, "status", "conditions")
	for _, c := range conditions {
		m, ok := c.(map[string]any)
		if ok && m["type"] == "Ready" && m["status"] == "True" {
			return true
		}
	}
	return false
}
