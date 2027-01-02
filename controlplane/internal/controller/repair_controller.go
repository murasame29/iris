package controller

import (
	"context"
	"fmt"
	"regexp"
	"time"

	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"

	irisv1 "github.com/murasame29/iris/controlplane/api/v1alpha1"
	"github.com/murasame29/iris/controlplane/internal/ci"
	"github.com/murasame29/iris/controlplane/internal/fixer"
	"github.com/murasame29/iris/controlplane/internal/gitea"
)

const (
	conditionResult = "Result"

	ReasonNothingToFix    = "NothingToFix"
	ReasonCIInvalid       = "CIInvalid"
	ReasonFixerFailed     = "FixerFailed"
	ReasonFixInterrupted  = "FixInterrupted"
	ReasonRepairExhausted = "RepairExhausted"
	ReasonRepairDisabled  = "RepairDisabled"
	ReasonRepaired        = "Repaired"

	ciPollInterval = 2 * time.Second
)

var shaRe = regexp.MustCompile(`^[a-f0-9]{40}$`)

// CIChecker は内部 CI の結果を取得して判定する。
type CIChecker interface {
	Check(ctx context.Context, repo string, expect ci.Expect) (gitea.Outcome, error)
}

// Fixer は内部 Git のベース SHA から、手元に修正コミットを作る。
// push は検査の後に、この Reconciler が行う。
type Fixer = fixer.Fixer

// RepairReconciler は Run の内部 CI を使う修正ループを進める。
// ベース SHA の CI が実際に失敗したときだけ修正を依頼し、修正は 1 回までにする。
type RepairReconciler struct {
	client.Client
	CI    CIChecker
	Fixer Fixer
}

// +kubebuilder:rbac:groups=iris.murasame29.dev,resources=runs,verbs=get;list;watch
// +kubebuilder:rbac:groups=iris.murasame29.dev,resources=runs/status,verbs=get;update;patch

func (r *RepairReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	var run irisv1.Run
	if err := r.Get(ctx, req.NamespacedName, &run); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}
	spec := run.Spec.CI
	if spec == nil || !run.DeletionTimestamp.IsZero() || run.Spec.Cancel || run.Status.Phase != irisv1.RunRunning {
		return ctrl.Result{}, nil
	}
	// 期限を過ぎた Run は、修正も CI の確認も行わない（Sandbox の回収は Run の Controller が行う）。
	if !time.Now().Before(run.Spec.Deadline.Time) {
		return ctrl.Result{}, nil
	}
	var cancel context.CancelFunc
	ctx, cancel = context.WithDeadline(ctx, run.Spec.Deadline.Time)
	defer cancel()
	if run.Status.Repair == nil {
		run.Status.Repair = &irisv1.RepairStatus{Step: irisv1.StepBaseCI}
		return ctrl.Result{}, r.Status().Update(ctx, &run)
	}

	repair := run.Status.Repair
	switch repair.Step {
	case irisv1.StepBaseCI:
		return r.baseCI(ctx, &run, spec)
	case irisv1.StepFix:
		return r.fix(ctx, &run, spec)
	case irisv1.StepFixCI:
		return r.fixCI(ctx, &run, spec)
	}
	return ctrl.Result{}, nil
}

func result(o gitea.Outcome) *irisv1.CIResult {
	return &irisv1.CIResult{RunID: o.Report.RunID, JobID: o.Report.JobID, Verdict: string(o.Verdict), Reason: o.Reason}
}

func (r *RepairReconciler) baseCI(ctx context.Context, run *irisv1.Run, spec *irisv1.CISpec) (ctrl.Result, error) {
	out, err := r.CI.Check(ctx, spec.Repository, ci.Expect{SHA: run.Spec.BaseSHA, Tests: int(spec.Tests)})
	if err != nil {
		return ctrl.Result{}, err
	}
	if out.Pending {
		return ctrl.Result{RequeueAfter: ciPollInterval}, nil
	}
	run.Status.Repair.BaseCI = result(out)
	switch out.Verdict {
	case ci.Failed:
		run.Status.Repair.Step = irisv1.StepFix
		return ctrl.Result{}, r.Status().Update(ctx, run)
	case ci.Passed:
		return r.finish(ctx, run, irisv1.RunFailed, ReasonNothingToFix, "the base revision already passes")
	}
	return r.finish(ctx, run, irisv1.RunFailed, ReasonCIInvalid, out.Reason)
}

func (r *RepairReconciler) fix(ctx context.Context, run *irisv1.Run, spec *irisv1.CISpec) (ctrl.Result, error) {
	repair := run.Status.Repair
	if repair.FixClaimed {
		// 呼び出し後の状態が不明な修正は、自動で再実行しない。
		return r.finish(ctx, run, irisv1.RunFailed, ReasonFixInterrupted, "the fixer was started earlier and its result was not recorded")
	}
	if max := run.Spec.MaxRepairs; max != nil && *max <= 0 {
		return r.finish(ctx, run, irisv1.RunFailed, ReasonRepairDisabled, "repairs are disabled for this run")
	}
	repair.FixClaimed = true
	if err := r.Status().Update(ctx, run); err != nil {
		return ctrl.Result{}, err
	}

	req := fixer.Request{Repo: spec.Repository, BaseSHA: run.Spec.BaseSHA, Ref: fmt.Sprintf("iris/%s/repair-1", run.Name)}
	cand, err := r.Fixer.Prepare(ctx, req)
	if err != nil {
		return r.finish(ctx, run, irisv1.RunFailed, ReasonFixerFailed, err.Error())
	}
	defer cand.Close()
	sha := cand.SHA()
	if !shaRe.MatchString(sha) || sha == run.Spec.BaseSHA {
		return r.finish(ctx, run, irisv1.RunFailed, ReasonFixerFailed, "the fixer returned an invalid revision")
	}
	// push の直前に、停止・期限・Sandbox の置き換えがないかを読み直す。
	if !r.active(ctx, run) {
		return ctrl.Result{}, nil
	}
	if err := cand.Push(ctx); err != nil {
		return r.finish(ctx, run, irisv1.RunFailed, ReasonFixerFailed, err.Error())
	}
	// claim の更新でオブジェクトが置き換わるため、最新の status に書く。
	run.Status.Repair.FixSHA = sha
	run.Status.Repair.Step = irisv1.StepFixCI
	return ctrl.Result{}, r.Status().Update(ctx, run)
}

// active は Run が今も実行中で、期限内かつ停止要求がなく、同じ Sandbox を使っていることを確認する。
func (r *RepairReconciler) active(ctx context.Context, run *irisv1.Run) bool {
	var cur irisv1.Run
	if err := r.Get(ctx, client.ObjectKeyFromObject(run), &cur); err != nil {
		return false
	}
	return cur.UID == run.UID && cur.DeletionTimestamp.IsZero() && !cur.Spec.Cancel &&
		cur.Status.Phase == irisv1.RunRunning && cur.Status.SandboxUID == run.Status.SandboxUID &&
		time.Now().Before(cur.Spec.Deadline.Time)
}

func (r *RepairReconciler) fixCI(ctx context.Context, run *irisv1.Run, spec *irisv1.CISpec) (ctrl.Result, error) {
	repair := run.Status.Repair
	out, err := r.CI.Check(ctx, spec.Repository, ci.Expect{SHA: repair.FixSHA, Tests: int(spec.Tests)})
	if err != nil {
		return ctrl.Result{}, err
	}
	if out.Pending {
		return ctrl.Result{RequeueAfter: ciPollInterval}, nil
	}
	repair.FixCI = result(out)
	// ベース SHA の実行を使い回した成功は認めない。
	if out.Verdict == ci.Passed && repair.BaseCI != nil && out.Report.RunID == repair.BaseCI.RunID {
		return r.finish(ctx, run, irisv1.RunFailed, ReasonCIInvalid, "the fix reused the run of the base revision")
	}
	switch out.Verdict {
	case ci.Passed:
		if !r.active(ctx, run) {
			return ctrl.Result{}, nil
		}
		return r.finish(ctx, run, irisv1.RunSucceeded, ReasonRepaired, fmt.Sprintf("revision %s passes", repair.FixSHA[:7]))
	case ci.Failed:
		return r.finish(ctx, run, irisv1.RunFailed, ReasonRepairExhausted, "the fix still fails and no more repairs are allowed")
	}
	return r.finish(ctx, run, irisv1.RunFailed, ReasonCIInvalid, out.Reason)
}

func (r *RepairReconciler) finish(ctx context.Context, run *irisv1.Run, phase irisv1.RunPhase, reason, message string) (ctrl.Result, error) {
	run.Status.Repair.Step = irisv1.StepDone
	run.Status.Phase = phase
	status := metav1.ConditionFalse
	if phase == irisv1.RunSucceeded {
		status = metav1.ConditionTrue
	}
	meta.SetStatusCondition(&run.Status.Conditions, metav1.Condition{
		Type: conditionResult, Status: status, Reason: reason, Message: message, ObservedGeneration: run.Generation,
	})
	return ctrl.Result{}, r.Status().Update(ctx, run)
}

func (r *RepairReconciler) SetupWithManager(mgr ctrl.Manager) error {
	return ctrl.NewControllerManagedBy(mgr).Named("repair").For(&irisv1.Run{}).Complete(r)
}
