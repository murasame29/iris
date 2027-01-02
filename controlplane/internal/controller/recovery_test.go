package controller

import (
	"context"
	"testing"
	"time"

	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/utils/ptr"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	irisv1 "github.com/murasame29/iris/controlplane/api/v1alpha1"
	"github.com/murasame29/iris/controlplane/internal/sandbox"
)

// Controller の再起動後を、status の状態を直接作って再現する。

func fakeReconciler(t *testing.T, objs ...client.Object) (*RunReconciler, client.Client) {
	t.Helper()
	scheme := runtime.NewScheme()
	if err := irisv1.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	c := fake.NewClientBuilder().WithScheme(scheme).WithStatusSubresource(&irisv1.Run{}).WithObjects(objs...).Build()
	return &RunReconciler{Client: c, Profiles: testProfiles}, c
}

func storedRun(name string, uid types.UID) *irisv1.Run {
	run := newRun(name, sha)
	run.UID = uid
	return run
}

func ownedSandbox(run *irisv1.Run, uid types.UID) client.Object {
	sb := readySandbox(run, uid)
	sb.Object["status"] = map[string]any{"conditions": []any{map[string]any{"type": "Ready", "status": "True"}}}
	return sb
}

func readySandbox(run *irisv1.Run, uid types.UID) *unstructured.Unstructured {
	sb := sandbox.Object()
	sb.SetNamespace(run.Namespace)
	sb.SetName(sandbox.Name(run.Name, 0))
	sb.SetUID(uid)
	sb.SetOwnerReferences([]metav1.OwnerReference{{
		APIVersion: irisv1.GroupVersion.String(), Kind: "Run", Name: run.Name, UID: run.UID,
		Controller: ptr.To(true),
	}})
	return sb
}

func reason(run *irisv1.Run) string {
	cond := meta.FindStatusCondition(run.Status.Conditions, conditionSandboxReady)
	if cond == nil {
		return ""
	}
	return cond.Reason
}

func TestRestartAdoptsSandboxCreatedBeforeStatusWasRecorded(t *testing.T) {
	run := storedRun("adopt-1", "run-uid")
	r, c := fakeReconciler(t, run, ownedSandbox(run, "sb-uid"))
	if _, err := r.Reconcile(context.Background(), ctrl.Request{NamespacedName: key("adopt-1")}); err != nil {
		t.Fatal(err)
	}
	got := getRun(t, c, "adopt-1")
	if got.Status.Phase != irisv1.RunRunning || got.Status.SandboxUID != "sb-uid" {
		t.Fatalf("UID を引き継げていない: %+v", got.Status)
	}
}

func TestRestartFailsWhenSandboxUIDChanged(t *testing.T) {
	run := storedRun("mismatch-1", "run-uid")
	run.Status.Phase = irisv1.RunRunning
	run.Status.Attempt = ptr.To(int32(0))
	run.Status.SandboxUID = "old-uid"
	r, c := fakeReconciler(t, run, ownedSandbox(run, "new-uid"))
	if _, err := r.Reconcile(context.Background(), ctrl.Request{NamespacedName: key("mismatch-1")}); err != nil {
		t.Fatal(err)
	}
	got := getRun(t, c, "mismatch-1")
	if got.Status.Phase != irisv1.RunFailed || reason(got) != ReasonSandboxUIDMismatch {
		t.Fatalf("UID 不一致を検知していない: %+v", got.Status)
	}
}

func TestRestartFailsWhenRecordedSandboxIsGone(t *testing.T) {
	run := storedRun("lost-1", "run-uid")
	run.Status.Phase = irisv1.RunRunning
	run.Status.Attempt = ptr.To(int32(0))
	run.Status.SandboxUID = "old-uid"
	r, c := fakeReconciler(t, run)
	if _, err := r.Reconcile(context.Background(), ctrl.Request{NamespacedName: key("lost-1")}); err != nil {
		t.Fatal(err)
	}
	got := getRun(t, c, "lost-1")
	if got.Status.Phase != irisv1.RunFailed || reason(got) != ReasonSandboxLost {
		t.Fatalf("Sandbox の消失で再作成してはならない: %+v", got.Status)
	}
	if sandboxExists(c, sandbox.Name("lost-1", 0)) {
		t.Fatal("記録済みの Sandbox が消えたのに再作成した")
	}
}

func TestRequeueAtDeadlineWhileRunning(t *testing.T) {
	run := storedRun("requeue-1", "run-uid")
	run.Spec.Deadline = metav1.NewTime(time.Now().Add(time.Hour))
	r, _ := fakeReconciler(t, run, ownedSandbox(run, "sb-uid"))
	res, err := r.Reconcile(context.Background(), ctrl.Request{NamespacedName: key("requeue-1")})
	if err != nil {
		t.Fatal(err)
	}
	if res.RequeueAfter < 59*time.Minute {
		t.Fatalf("期限に合わせて再実行する: %v", res.RequeueAfter)
	}
}

func TestSandboxThatIsNotReadyKeepsTheRunQueued(t *testing.T) {
	run := storedRun("notready-1", "run-uid")
	r, c := fakeReconciler(t, run, readySandbox(run, "sb-uid"))
	if _, err := r.Reconcile(context.Background(), ctrl.Request{NamespacedName: key("notready-1")}); err != nil {
		t.Fatal(err)
	}
	got := getRun(t, c, "notready-1")
	if got.Status.Phase != irisv1.RunQueued || got.Status.SandboxUID != "sb-uid" {
		t.Fatalf("Ready 前に Running になった、または UID を記録していない: %+v", got.Status)
	}
	if cond := meta.FindStatusCondition(got.Status.Conditions, conditionSandboxReady); cond == nil || cond.Status != metav1.ConditionFalse {
		t.Fatalf("SandboxReady は False: %+v", cond)
	}
}

func TestReplacedSandboxSurvivesFurtherReconciles(t *testing.T) {
	run := storedRun("replaced-1", "run-uid")
	run.Status.Phase = irisv1.RunRunning
	run.Status.Attempt = ptr.To(int32(0))
	run.Status.SandboxUID = "old-uid"
	r, c := fakeReconciler(t, run, ownedSandbox(run, "new-uid"))
	for i := 0; i < 3; i++ {
		if _, err := r.Reconcile(context.Background(), ctrl.Request{NamespacedName: key("replaced-1")}); err != nil {
			t.Fatal(err)
		}
	}
	if got := getRun(t, c, "replaced-1"); got.Status.Phase != irisv1.RunFailed || reason(got) != ReasonSandboxUIDMismatch {
		t.Fatalf("UID 不一致の失敗: %+v", got.Status)
	}
	if !sandboxExists(c, sandbox.Name("replaced-1", 0)) {
		t.Fatal("UID が異なる Sandbox を、終了後の回収で削除した")
	}
}
