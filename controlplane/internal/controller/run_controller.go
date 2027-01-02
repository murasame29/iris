package controller

import (
	"context"
	"errors"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"

	irisv1 "github.com/murasame29/iris/controlplane/api/v1alpha1"
	"github.com/murasame29/iris/controlplane/internal/sandbox"
)

const (
	finalizer = "iris.murasame29.dev/sandbox"

	ReasonProfileRejected        = "ProfileRejected"
	ReasonSandboxConflict        = "SandboxConflict"
	ReasonSandboxLost            = "SandboxLost"
	ReasonSandboxUIDMismatch     = "SandboxUIDMismatch"
	ReasonDeadlineExceeded       = "DeadlineExceeded"
	ReasonCancelled              = "Cancelled"
	conditionSandboxReady        = "SandboxReady"
	retryWhileSandboxTerminating = 2 * time.Second
)

// RunReconciler は Run ごとに 1 つの Sandbox を払い出し、停止・期限切れ・削除で回収する。
// 必要な CRD や許可リストの設定が欠けるときは開始せず、別の実行先へ切り替えない。
type RunReconciler struct {
	client.Client
	Profiles sandbox.Profiles
	Now      func() time.Time
}

// +kubebuilder:rbac:groups=iris.murasame29.dev,resources=runs,verbs=get;list;watch;update;patch
// +kubebuilder:rbac:groups=iris.murasame29.dev,resources=runs/status,verbs=get;update;patch
// +kubebuilder:rbac:groups=iris.murasame29.dev,resources=runs/finalizers,verbs=update
// +kubebuilder:rbac:groups=agents.x-k8s.io,resources=sandboxes,verbs=get;list;watch;create;delete

func (r *RunReconciler) now() time.Time {
	if r.Now != nil {
		return r.Now()
	}
	return time.Now()
}

func (r *RunReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	var run irisv1.Run
	if err := r.Get(ctx, req.NamespacedName, &run); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}
	mgr := &sandbox.Manager{Client: r.Client}

	if !run.DeletionTimestamp.IsZero() {
		return r.finalize(ctx, mgr, &run)
	}
	if controllerutil.AddFinalizer(&run, finalizer) {
		if err := r.Update(ctx, &run); err != nil {
			return ctrl.Result{}, err
		}
	}

	switch run.Status.Phase {
	case irisv1.RunSucceeded, irisv1.RunFailed, irisv1.RunCancelled:
		return r.release(ctx, mgr, &run)
	}

	if run.Spec.Cancel {
		return r.stop(ctx, mgr, &run, irisv1.RunCancelled, ReasonCancelled, "stop requested")
	}
	if !r.now().Before(run.Spec.Deadline.Time) {
		return r.stop(ctx, mgr, &run, irisv1.RunFailed, ReasonDeadlineExceeded, "deadline passed")
	}

	result, err := r.ensure(ctx, mgr, &run)
	if err != nil || result.RequeueAfter != 0 {
		return result, err
	}
	switch run.Status.Phase {
	case irisv1.RunQueued, irisv1.RunRunning, "":
		// Ready になるまで待つ Run も、期限で止める。
		return ctrl.Result{RequeueAfter: time.Until(run.Spec.Deadline.Time) + time.Second}, nil
	}
	return ctrl.Result{}, nil
}

// ensure は Sandbox を払い出し、UID を status に記録して照合する。
func (r *RunReconciler) ensure(ctx context.Context, mgr *sandbox.Manager, run *irisv1.Run) (ctrl.Result, error) {
	attempt := int32(0)
	if run.Status.Attempt != nil {
		attempt = *run.Status.Attempt
	}
	name := sandbox.Name(run.Name, attempt)

	existing, err := mgr.Get(ctx, run.Namespace, name)
	switch {
	case err == nil:
		if !sandbox.OwnedBy(existing, run) {
			return r.fail(ctx, run, ReasonSandboxConflict, "a sandbox with the same name is not owned by this run")
		}
		if run.Status.SandboxUID != "" && run.Status.SandboxUID != string(existing.GetUID()) {
			return r.fail(ctx, run, ReasonSandboxUIDMismatch, "the sandbox UID differs from the recorded UID")
		}
		// 記録前に停止した場合も、自分が作った Sandbox の UID を引き継ぐ。
		return r.record(ctx, run, attempt, existing.GetUID(), sandbox.Ready(existing))
	case !apierrors.IsNotFound(err):
		return ctrl.Result{}, err
	}

	if run.Status.SandboxUID != "" {
		return r.fail(ctx, run, ReasonSandboxLost, "the recorded sandbox no longer exists")
	}
	profile, err := r.Profiles.Resolve(run.Spec.Profile)
	if err != nil {
		return r.fail(ctx, run, ReasonProfileRejected, err.Error())
	}
	created, err := mgr.Create(ctx, run, attempt, profile)
	if err != nil {
		return ctrl.Result{}, err
	}
	return r.record(ctx, run, attempt, created.GetUID(), false)
}

// record は Sandbox の UID を記録する。Ready が確認できるまでは Queued のままにする。
func (r *RunReconciler) record(ctx context.Context, run *irisv1.Run, attempt int32, uid types.UID, ready bool) (ctrl.Result, error) {
	phase, status, reason, message := irisv1.RunQueued, metav1.ConditionFalse, "Provisioning", "waiting for the sandbox to become ready"
	if ready {
		phase, status, reason, message = irisv1.RunRunning, metav1.ConditionTrue, "Provisioned", "sandbox is ready"
	}
	current := meta.FindStatusCondition(run.Status.Conditions, conditionSandboxReady)
	if run.Status.Phase == phase && run.Status.SandboxUID == string(uid) && run.Status.Attempt != nil &&
		current != nil && current.Status == status {
		return ctrl.Result{}, nil
	}
	run.Status.Phase = phase
	run.Status.Attempt = &attempt
	run.Status.SandboxUID = string(uid)
	r.condition(run, status, reason, message)
	return ctrl.Result{}, r.Status().Update(ctx, run)
}

// fail は Sandbox を作らずに Run を失敗にする。Sandbox の回収は release が行う。
func (r *RunReconciler) fail(ctx context.Context, run *irisv1.Run, reason, message string) (ctrl.Result, error) {
	run.Status.Phase = irisv1.RunFailed
	r.condition(run, metav1.ConditionFalse, reason, message)
	return ctrl.Result{}, r.Status().Update(ctx, run)
}

// stop は Sandbox を回収してから終了状態にする。
func (r *RunReconciler) stop(ctx context.Context, mgr *sandbox.Manager, run *irisv1.Run, phase irisv1.RunPhase, reason, message string) (ctrl.Result, error) {
	gone, err := r.remove(ctx, mgr, run)
	if err != nil {
		return ctrl.Result{}, err
	}
	if !gone {
		return ctrl.Result{RequeueAfter: retryWhileSandboxTerminating}, nil
	}
	run.Status.Phase = phase
	r.condition(run, metav1.ConditionFalse, reason, message)
	return ctrl.Result{}, r.Status().Update(ctx, run)
}

// release は終了済みの Run の Sandbox が残っていれば回収する。
func (r *RunReconciler) release(ctx context.Context, mgr *sandbox.Manager, run *irisv1.Run) (ctrl.Result, error) {
	gone, err := r.remove(ctx, mgr, run)
	if err != nil {
		return ctrl.Result{}, err
	}
	if !gone {
		return ctrl.Result{RequeueAfter: retryWhileSandboxTerminating}, nil
	}
	return ctrl.Result{}, nil
}

func (r *RunReconciler) finalize(ctx context.Context, mgr *sandbox.Manager, run *irisv1.Run) (ctrl.Result, error) {
	if !controllerutil.ContainsFinalizer(run, finalizer) {
		return ctrl.Result{}, nil
	}
	gone, err := r.remove(ctx, mgr, run)
	if err != nil {
		return ctrl.Result{}, err
	}
	if !gone {
		return ctrl.Result{RequeueAfter: retryWhileSandboxTerminating}, nil
	}
	controllerutil.RemoveFinalizer(run, finalizer)
	return ctrl.Result{}, r.Update(ctx, run)
}

// remove は自分が所有する Sandbox を記録した UID を条件に削除し、消えたかを返す。
func (r *RunReconciler) remove(ctx context.Context, mgr *sandbox.Manager, run *irisv1.Run) (bool, error) {
	attempt := int32(0)
	if run.Status.Attempt != nil {
		attempt = *run.Status.Attempt
	}
	name := sandbox.Name(run.Name, attempt)
	obj, err := mgr.Get(ctx, run.Namespace, name)
	if apierrors.IsNotFound(err) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	if !sandbox.OwnedBy(obj, run) {
		// 同名の他者の Sandbox は削除しない。
		return true, nil
	}
	if recorded := run.Status.SandboxUID; recorded != "" && string(obj.GetUID()) != recorded {
		// 記録した UID と違う Sandbox は、置き換えられたものとして削除しない。
		return true, nil
	}
	if err := mgr.Delete(ctx, run.Namespace, name, obj.GetUID()); err != nil && !errors.Is(err, context.Canceled) {
		return false, err
	}
	return false, nil
}

func (r *RunReconciler) condition(run *irisv1.Run, status metav1.ConditionStatus, reason, message string) {
	meta.SetStatusCondition(&run.Status.Conditions, metav1.Condition{
		Type:               conditionSandboxReady,
		Status:             status,
		Reason:             reason,
		Message:            message,
		ObservedGeneration: run.Generation,
	})
}

func (r *RunReconciler) SetupWithManager(mgr ctrl.Manager) error {
	return ctrl.NewControllerManagedBy(mgr).
		For(&irisv1.Run{}).
		Owns(sandbox.Object()).
		Complete(r)
}
