package controller

import (
	"context"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	"k8s.io/utils/ptr"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/envtest"
	metricsserver "sigs.k8s.io/controller-runtime/pkg/metrics/server"

	irisv1 "github.com/murasame29/iris/controlplane/api/v1alpha1"
	"github.com/murasame29/iris/controlplane/internal/sandbox"
)

var testProfiles = sandbox.Profiles{
	sandbox.DefaultProfile: {Image: "registry.k8s.io/e2e-test-images/busybox:1.36.1-1@sha256:a9155b13325b2abef48e71de77bb8ac015412a566829f621d06bfae5c699b1b9"},
}

var (
	envOnce   sync.Once
	envClient client.Client
	envErr    error
)

// 全テストで 1 つの envtest と Manager を共有する (controller 名は一意にする必要がある)。
func startEnv(t *testing.T) client.Client {
	t.Helper()
	// バイナリの場所が未指定のときだけ省略する。指定があるのに起動できない場合は失敗にする。
	if os.Getenv("KUBEBUILDER_ASSETS") == "" {
		t.Skip("KUBEBUILDER_ASSETS が未設定のため envtest を省略する (make test で設定される)")
	}
	envOnce.Do(func() { envClient, envErr = bootEnv() })
	if envErr != nil {
		t.Fatalf("envtest を起動できない: %v", envErr)
	}
	return envClient
}

func bootEnv() (client.Client, error) {
	env := &envtest.Environment{
		CRDDirectoryPaths: []string{
			filepath.Join("..", "..", "config", "crd", "bases"),
			filepath.Join("..", "..", "testdata", "crd"),
		},
		ErrorIfCRDPathMissing: true,
	}
	cfg, err := env.Start()
	if err != nil {
		return nil, err
	}

	scheme := runtime.NewScheme()
	if err := clientgoscheme.AddToScheme(scheme); err != nil {
		return nil, err
	}
	if err := irisv1.AddToScheme(scheme); err != nil {
		return nil, err
	}
	mgr, err := ctrl.NewManager(cfg, ctrl.Options{
		Scheme:  scheme,
		Metrics: metricsserver.Options{BindAddress: "0"},
	})
	if err != nil {
		return nil, err
	}
	if err := (&RunReconciler{Client: mgr.GetClient(), Profiles: testProfiles}).SetupWithManager(mgr); err != nil {
		return nil, err
	}
	go func() { _ = mgr.Start(context.Background()) }()
	// キャッシュを介さない直接の client を返し、作成直後の読み取りを確実にする。
	direct, err := client.New(cfg, client.Options{Scheme: scheme})
	if err != nil {
		return nil, err
	}
	// 起動直後は認証が通らないことがあるため、読み取りが成功するまで待つ。
	for deadline := time.Now().Add(15 * time.Second); ; time.Sleep(200 * time.Millisecond) {
		err = direct.List(context.Background(), &irisv1.RunList{}, client.InNamespace("default"))
		if err == nil {
			return direct, nil
		}
		if time.Now().After(deadline) {
			return nil, err
		}
	}
}

func newRun(name, sha string) *irisv1.Run {
	return &irisv1.Run{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "default"},
		Spec: irisv1.RunSpec{
			TaskName:    "task-1",
			BaseSHA:     sha,
			Instruction: "fix add()",
			Deadline:    metav1.NewTime(time.Now().Add(time.Hour)),
		},
	}
}

func TestRunCRDAcceptsValidRunAndAppliesDefaults(t *testing.T) {
	c := startEnv(t)
	ctx := context.Background()
	run := newRun("run-ok", "0123456789abcdef0123456789abcdef01234567")
	if err := c.Create(ctx, run); err != nil {
		t.Fatal(err)
	}
	var got irisv1.Run
	if err := c.Get(ctx, types.NamespacedName{Namespace: "default", Name: "run-ok"}, &got); err != nil {
		t.Fatal(err)
	}
	if got.Spec.MaxRepairs == nil || *got.Spec.MaxRepairs != 1 {
		t.Fatalf("MaxRepairs の既定値は 1: got %v", got.Spec.MaxRepairs)
	}
}

func TestRunCRDRejectsInvalidBaseSHA(t *testing.T) {
	c := startEnv(t)
	if err := c.Create(context.Background(), newRun("run-bad", "not-a-sha")); err == nil {
		t.Fatal("不正な SHA を拒否していない")
	}
}

func TestRunCRDRejectsMoreThanOneRepair(t *testing.T) {
	c := startEnv(t)
	run := newRun("run-many", "0123456789abcdef0123456789abcdef01234567")
	run.Spec.MaxRepairs = ptr.To(int32(2))
	if err := c.Create(context.Background(), run); err == nil {
		t.Fatal("再修正 2 回を拒否していない")
	}
}

func TestRunCRDKeepsAnExplicitZeroMaxRepairs(t *testing.T) {
	c := startEnv(t)
	ctx := context.Background()
	run := newRun("run-zero", "0123456789abcdef0123456789abcdef01234567")
	run.Spec.MaxRepairs = ptr.To(int32(0))
	if err := c.Create(ctx, run); err != nil {
		t.Fatal(err)
	}
	var got irisv1.Run
	if err := c.Get(ctx, types.NamespacedName{Namespace: "default", Name: "run-zero"}, &got); err != nil {
		t.Fatal(err)
	}
	if got.Spec.MaxRepairs == nil || *got.Spec.MaxRepairs != 0 {
		t.Fatalf("明示した 0 が既定値に置き換わった: %v", got.Spec.MaxRepairs)
	}
}
