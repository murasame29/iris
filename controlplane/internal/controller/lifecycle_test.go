package controller

import (
	"context"
	"testing"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/client"

	irisv1 "github.com/murasame29/iris/controlplane/api/v1alpha1"
	"github.com/murasame29/iris/controlplane/internal/sandbox"
)

const sha = "0123456789abcdef0123456789abcdef01234567"

func eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("タイムアウト: %s", what)
}

func key(name string) types.NamespacedName {
	return types.NamespacedName{Namespace: "default", Name: name}
}

func getRun(t *testing.T, c client.Client, name string) *irisv1.Run {
	t.Helper()
	var run irisv1.Run
	if err := c.Get(context.Background(), key(name), &run); err != nil {
		t.Fatal(err)
	}
	return &run
}

func sandboxExists(c client.Client, name string) bool {
	_, err := (&sandbox.Manager{Client: c}).Get(context.Background(), "default", name)
	return err == nil
}

// markReady は Agent Sandbox Controller の代わりに Sandbox の Ready 条件を付ける。
func markReady(t *testing.T, c client.Client, name string) {
	t.Helper()
	var sb *unstructured.Unstructured
	eventually(t, name+" の Sandbox が作られる", func() bool {
		var err error
		sb, err = (&sandbox.Manager{Client: c}).Get(context.Background(), "default", name)
		return err == nil
	})
	sb.Object["status"] = map[string]any{"conditions": []any{map[string]any{
		"type": "Ready", "status": "True", "reason": "DependenciesReady", "message": "test",
		"lastTransitionTime": time.Now().UTC().Format(time.RFC3339),
	}}}
	if err := c.Status().Update(context.Background(), sb); err != nil {
		t.Fatal(err)
	}
}

func waitRunning(t *testing.T, c client.Client, name string) *irisv1.Run {
	t.Helper()
	markReady(t, c, sandbox.Name(name, 0))
	var run *irisv1.Run
	eventually(t, name+" が Running になる", func() bool {
		run = getRun(t, c, name)
		return run.Status.Phase == irisv1.RunRunning && run.Status.SandboxUID != ""
	})
	return run
}

func TestRunProvisionsSandboxAndRecordsUID(t *testing.T) {
	c := startEnv(t)
	run := newRun("prov-1", sha)
	if err := c.Create(context.Background(), run); err != nil {
		t.Fatal(err)
	}
	got := waitRunning(t, c, "prov-1")

	sb, err := (&sandbox.Manager{Client: c}).Get(context.Background(), "default", sandbox.Name("prov-1", 0))
	if err != nil {
		t.Fatal(err)
	}
	if string(sb.GetUID()) != got.Status.SandboxUID {
		t.Fatalf("status の UID が Sandbox と一致しない: %s != %s", got.Status.SandboxUID, sb.GetUID())
	}
	if !sandbox.OwnedBy(sb, got) {
		t.Fatal("Sandbox の所有者が Run でない")
	}
	shutdown, _, _ := unstructured.NestedString(sb.Object, "spec", "shutdownTime")
	if want := got.Spec.Deadline.UTC().Format("2006-01-02T15:04:05Z"); shutdown != want {
		t.Fatalf("shutdownTime = %q, want %q", shutdown, want)
	}
	if !controllerHasFinalizer(got) {
		t.Fatal("finalizer が付いていない")
	}
}

func TestCancelRemovesSandbox(t *testing.T) {
	c := startEnv(t)
	if err := c.Create(context.Background(), newRun("cancel-1", sha)); err != nil {
		t.Fatal(err)
	}
	waitRunning(t, c, "cancel-1")

	run := getRun(t, c, "cancel-1")
	run.Spec.Cancel = true
	if err := c.Update(context.Background(), run); err != nil {
		t.Fatal(err)
	}
	eventually(t, "Cancelled になり Sandbox が消える", func() bool {
		return getRun(t, c, "cancel-1").Status.Phase == irisv1.RunCancelled && !sandboxExists(c, sandbox.Name("cancel-1", 0))
	})
}

func TestDeadlineStopsRunAndRemovesSandbox(t *testing.T) {
	c := startEnv(t)
	run := newRun("deadline-1", sha)
	run.Spec.Deadline = metav1.NewTime(time.Now().Add(3 * time.Second))
	if err := c.Create(context.Background(), run); err != nil {
		t.Fatal(err)
	}
	waitRunning(t, c, "deadline-1")
	eventually(t, "期限切れで Failed になり Sandbox が消える", func() bool {
		got := getRun(t, c, "deadline-1")
		cond := meta.FindStatusCondition(got.Status.Conditions, conditionSandboxReady)
		return got.Status.Phase == irisv1.RunFailed && cond != nil && cond.Reason == ReasonDeadlineExceeded &&
			!sandboxExists(c, sandbox.Name("deadline-1", 0))
	})
}

func TestUnknownProfileIsRejectedWithoutFallback(t *testing.T) {
	c := startEnv(t)
	run := newRun("profile-1", sha)
	run.Spec.Profile = "not-allowed"
	if err := c.Create(context.Background(), run); err != nil {
		t.Fatal(err)
	}
	eventually(t, "ProfileRejected で Failed になる", func() bool {
		got := getRun(t, c, "profile-1")
		cond := meta.FindStatusCondition(got.Status.Conditions, conditionSandboxReady)
		return got.Status.Phase == irisv1.RunFailed && cond != nil && cond.Reason == ReasonProfileRejected
	})
	if sandboxExists(c, sandbox.Name("profile-1", 0)) {
		t.Fatal("許可リスト外のプロファイルで Sandbox が作られた")
	}
}

func TestDeletingRunRemovesSandboxBeforeFinalizerIsReleased(t *testing.T) {
	c := startEnv(t)
	if err := c.Create(context.Background(), newRun("delete-1", sha)); err != nil {
		t.Fatal(err)
	}
	waitRunning(t, c, "delete-1")
	if err := c.Delete(context.Background(), getRun(t, c, "delete-1")); err != nil {
		t.Fatal(err)
	}
	eventually(t, "Run が消え Sandbox も消える", func() bool {
		err := c.Get(context.Background(), key("delete-1"), &irisv1.Run{})
		return apierrors.IsNotFound(err) && !sandboxExists(c, sandbox.Name("delete-1", 0))
	})
}

func TestForeignSandboxWithSameNameIsNotTouched(t *testing.T) {
	c := startEnv(t)
	foreign := sandbox.Object()
	foreign.SetNamespace("default")
	foreign.SetName(sandbox.Name("conflict-1", 0))
	foreign.Object["spec"] = map[string]any{
		"podTemplate": map[string]any{"spec": map[string]any{"containers": []any{
			map[string]any{"name": "x", "image": "example.invalid/x@sha256:" + sha + sha[:24]},
		}}},
	}
	if err := c.Create(context.Background(), foreign); err != nil {
		t.Fatal(err)
	}
	if err := c.Create(context.Background(), newRun("conflict-1", sha)); err != nil {
		t.Fatal(err)
	}
	eventually(t, "SandboxConflict で Failed になる", func() bool {
		got := getRun(t, c, "conflict-1")
		cond := meta.FindStatusCondition(got.Status.Conditions, conditionSandboxReady)
		return got.Status.Phase == irisv1.RunFailed && cond != nil && cond.Reason == ReasonSandboxConflict
	})
	// 他者の Sandbox は Run の回収でも削除されない。
	time.Sleep(time.Second)
	if !sandboxExists(c, sandbox.Name("conflict-1", 0)) {
		t.Fatal("他者の Sandbox を削除した")
	}
}

func controllerHasFinalizer(run *irisv1.Run) bool {
	for _, f := range run.Finalizers {
		if f == finalizer {
			return true
		}
	}
	return false
}
