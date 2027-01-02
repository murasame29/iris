package controller

import (
	"context"
	"errors"
	"testing"
	"time"

	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/utils/ptr"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	irisv1 "github.com/murasame29/iris/controlplane/api/v1alpha1"
	"github.com/murasame29/iris/controlplane/internal/ci"
	"github.com/murasame29/iris/controlplane/internal/fixer"
	"github.com/murasame29/iris/controlplane/internal/gitea"
)

const fixSHA = "fedcba9876543210fedcba9876543210fedcba98"

type scriptedCI struct {
	bySHA map[string]gitea.Outcome
	calls []string
}

func (s *scriptedCI) Check(_ context.Context, _ string, e ci.Expect) (gitea.Outcome, error) {
	s.calls = append(s.calls, e.SHA)
	if out, ok := s.bySHA[e.SHA]; ok {
		return out, nil
	}
	return gitea.Outcome{Pending: true}, nil
}

type scriptedFixer struct {
	sha        string
	err        error
	pushErr    error
	calls      int
	pushes     int
	lastReq    fixer.Request
	beforePush func()
}

type fakeCandidate struct{ f *scriptedFixer }

func (c fakeCandidate) SHA() string  { return c.f.sha }
func (c fakeCandidate) Dir() string  { return "" }
func (c fakeCandidate) Close() error { return nil }
func (c fakeCandidate) Push(context.Context) error {
	if c.f.beforePush != nil {
		c.f.beforePush()
	}
	c.f.pushes++
	return c.f.pushErr
}

func (f *scriptedFixer) Prepare(_ context.Context, req fixer.Request) (fixer.Candidate, error) {
	f.calls++
	f.lastReq = req
	if f.err != nil {
		return nil, f.err
	}
	return fakeCandidate{f}, nil
}

func outcome(sha string, runID int64, v ci.Verdict) gitea.Outcome {
	return gitea.Outcome{Verdict: v, Reason: string(v), Report: ci.Report{SHA: sha, RunID: runID, JobID: runID * 10}}
}

func repairRun(name string) *irisv1.Run {
	run := storedRun(name, "run-uid")
	run.Spec.CI = &irisv1.CISpec{Repository: "task-1", Tests: 2}
	run.Status.Phase = irisv1.RunRunning
	return run
}

func newRepair(t *testing.T, run *irisv1.Run, checker *scriptedCI, fixer *scriptedFixer) (*RepairReconciler, client.Client) {
	t.Helper()
	scheme := runtime.NewScheme()
	if err := irisv1.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	c := fake.NewClientBuilder().WithScheme(scheme).WithStatusSubresource(&irisv1.Run{}).WithObjects(run).Build()
	return &RepairReconciler{Client: c, CI: checker, Fixer: fixer}, c
}

// step は 1 回 reconcile して最新の Run を返す。
func step(t *testing.T, r *RepairReconciler, c client.Client, name string) (*irisv1.Run, ctrl.Result) {
	t.Helper()
	res, err := r.Reconcile(context.Background(), ctrl.Request{NamespacedName: key(name)})
	if err != nil {
		t.Fatal(err)
	}
	return getRun(t, c, name), res
}

func resultReason(run *irisv1.Run) string {
	cond := meta.FindStatusCondition(run.Status.Conditions, conditionResult)
	if cond == nil {
		return ""
	}
	return cond.Reason
}

func TestRepairSucceedsAfterOneFix(t *testing.T) {
	checker := &scriptedCI{bySHA: map[string]gitea.Outcome{
		sha:    outcome(sha, 1, ci.Failed),
		fixSHA: outcome(fixSHA, 2, ci.Passed),
	}}
	fixer := &scriptedFixer{sha: fixSHA}
	r, c := newRepair(t, repairRun("rep-ok"), checker, fixer)

	want := []irisv1.RepairStep{irisv1.StepBaseCI, irisv1.StepFix, irisv1.StepFixCI, irisv1.StepDone}
	for i, step_ := range want {
		run, _ := step(t, r, c, "rep-ok")
		if run.Status.Repair == nil || run.Status.Repair.Step != step_ {
			t.Fatalf("手順 %d: step = %+v, want %s", i, run.Status.Repair, step_)
		}
	}
	run := getRun(t, c, "rep-ok")
	if run.Status.Phase != irisv1.RunSucceeded || resultReason(run) != ReasonRepaired {
		t.Fatalf("成功していない: %s %s", run.Status.Phase, resultReason(run))
	}
	if run.Status.Repair.FixSHA != fixSHA || run.Status.Repair.BaseCI.RunID != 1 || run.Status.Repair.FixCI.RunID != 2 {
		t.Fatalf("記録が違う: %+v", run.Status.Repair)
	}
	if fixer.calls != 1 || fixer.pushes != 1 {
		t.Fatalf("修正と push は 1 回: calls=%d pushes=%d", fixer.calls, fixer.pushes)
	}
	if fixer.lastReq.Ref != "iris/rep-ok/repair-1" || fixer.lastReq.BaseSHA != sha || fixer.lastReq.Repo != "task-1" {
		t.Fatalf("依頼の内容: %+v", fixer.lastReq)
	}
	// 終了後は何もしない。
	if _, res := step(t, r, c, "rep-ok"); res.RequeueAfter != 0 {
		t.Fatal("終了後に再実行を要求した")
	}
	if fixer.calls != 1 || fixer.pushes != 1 {
		t.Fatal("終了後に修正を再実行した")
	}
}

func TestRepairWaitsWhileCIIsPending(t *testing.T) {
	checker := &scriptedCI{bySHA: map[string]gitea.Outcome{}}
	r, c := newRepair(t, repairRun("rep-pending"), checker, &scriptedFixer{})
	step(t, r, c, "rep-pending") // BaseCI を開始
	run, res := step(t, r, c, "rep-pending")
	if res.RequeueAfter != ciPollInterval || run.Status.Repair.Step != irisv1.StepBaseCI {
		t.Fatalf("Pending なら待つ: %v %+v", res, run.Status.Repair)
	}
}

func TestRepairDoesNotFixWhenBasePasses(t *testing.T) {
	checker := &scriptedCI{bySHA: map[string]gitea.Outcome{sha: outcome(sha, 1, ci.Passed)}}
	fixer := &scriptedFixer{sha: fixSHA}
	r, c := newRepair(t, repairRun("rep-pass"), checker, fixer)
	step(t, r, c, "rep-pass")
	run, _ := step(t, r, c, "rep-pass")
	if run.Status.Phase != irisv1.RunFailed || resultReason(run) != ReasonNothingToFix || fixer.calls != 0 {
		t.Fatalf("最初から成功なら修正しない: %s %s calls=%d", run.Status.Phase, resultReason(run), fixer.calls)
	}
}

func TestRepairRejectsInvalidBaseResult(t *testing.T) {
	checker := &scriptedCI{bySHA: map[string]gitea.Outcome{sha: outcome(sha, 1, ci.Invalid)}}
	fixer := &scriptedFixer{sha: fixSHA}
	r, c := newRepair(t, repairRun("rep-invalid"), checker, fixer)
	step(t, r, c, "rep-invalid")
	run, _ := step(t, r, c, "rep-invalid")
	if run.Status.Phase != irisv1.RunFailed || resultReason(run) != ReasonCIInvalid || fixer.calls != 0 {
		t.Fatalf("判定不能なら修正しない: %s %s", run.Status.Phase, resultReason(run))
	}
}

func TestRepairStopsAfterOneFailedFix(t *testing.T) {
	checker := &scriptedCI{bySHA: map[string]gitea.Outcome{
		sha:    outcome(sha, 1, ci.Failed),
		fixSHA: outcome(fixSHA, 2, ci.Failed),
	}}
	fixer := &scriptedFixer{sha: fixSHA}
	r, c := newRepair(t, repairRun("rep-exhaust"), checker, fixer)
	for i := 0; i < 5; i++ {
		step(t, r, c, "rep-exhaust")
	}
	run := getRun(t, c, "rep-exhaust")
	if run.Status.Phase != irisv1.RunFailed || resultReason(run) != ReasonRepairExhausted || fixer.calls != 1 {
		t.Fatalf("再修正は 1 回まで: %s %s calls=%d", run.Status.Phase, resultReason(run), fixer.calls)
	}
}

func TestRepairRefusesToRerunAnInterruptedFix(t *testing.T) {
	run := repairRun("rep-claimed")
	run.Status.Repair = &irisv1.RepairStatus{Step: irisv1.StepFix, FixClaimed: true}
	fixer := &scriptedFixer{sha: fixSHA}
	r, c := newRepair(t, run, &scriptedCI{}, fixer)
	got, _ := step(t, r, c, "rep-claimed")
	if got.Status.Phase != irisv1.RunFailed || resultReason(got) != ReasonFixInterrupted || fixer.calls != 0 {
		t.Fatalf("中断した修正を再実行した: %s %s calls=%d", got.Status.Phase, resultReason(got), fixer.calls)
	}
}

func TestRepairFixerProblems(t *testing.T) {
	for name, fixer := range map[string]*scriptedFixer{
		"error":    {err: errors.New("boom")},
		"same sha": {sha: sha},
		"bad sha":  {sha: "xyz"},
	} {
		run := repairRun("rep-fixer")
		run.Status.Repair = &irisv1.RepairStatus{Step: irisv1.StepFix}
		r, c := newRepair(t, run, &scriptedCI{}, fixer)
		got, _ := step(t, r, c, "rep-fixer")
		if got.Status.Phase != irisv1.RunFailed || resultReason(got) != ReasonFixerFailed {
			t.Errorf("%s: %s %s", name, got.Status.Phase, resultReason(got))
		}
		if fixer.pushes != 0 {
			t.Errorf("%s: 不正な修正を push した", name)
		}
	}
}

func TestRepairRejectsReusedCIRun(t *testing.T) {
	checker := &scriptedCI{bySHA: map[string]gitea.Outcome{
		sha:    outcome(sha, 1, ci.Failed),
		fixSHA: outcome(fixSHA, 1, ci.Passed),
	}}
	r, c := newRepair(t, repairRun("rep-reuse"), checker, &scriptedFixer{sha: fixSHA})
	for i := 0; i < 5; i++ {
		step(t, r, c, "rep-reuse")
	}
	run := getRun(t, c, "rep-reuse")
	if run.Status.Phase != irisv1.RunFailed || resultReason(run) != ReasonCIInvalid {
		t.Fatalf("同じ実行 ID の成功を認めた: %s %s", run.Status.Phase, resultReason(run))
	}
}

func TestRepairIgnoresRunsThatAreNotEligible(t *testing.T) {
	cancelled := repairRun("rep-cancel")
	cancelled.Spec.Cancel = true
	queued := repairRun("rep-queued")
	queued.Status.Phase = irisv1.RunQueued
	plain := storedRun("rep-plain", "run-uid")
	plain.Status.Phase = irisv1.RunRunning
	for _, run := range []*irisv1.Run{cancelled, queued, plain} {
		checker := &scriptedCI{}
		r, c := newRepair(t, run, checker, &scriptedFixer{})
		got, _ := step(t, r, c, run.Name)
		if got.Status.Repair != nil || len(checker.calls) != 0 {
			t.Errorf("%s: 対象外の Run を処理した", run.Name)
		}
	}
}

func TestRepairHonorsAZeroRepairLimit(t *testing.T) {
	run := repairRun("rep-zero")
	run.Spec.MaxRepairs = ptr.To(int32(0))
	run.Status.Repair = &irisv1.RepairStatus{Step: irisv1.StepFix}
	fixer := &scriptedFixer{sha: fixSHA}
	r, c := newRepair(t, run, &scriptedCI{}, fixer)
	got, _ := step(t, r, c, "rep-zero")
	if got.Status.Phase != irisv1.RunFailed || resultReason(got) != ReasonRepairDisabled || fixer.calls != 0 || got.Status.Repair.FixClaimed {
		t.Fatalf("上限 0 で修正を始めた: %s %s calls=%d", got.Status.Phase, resultReason(got), fixer.calls)
	}
}

func TestRepairDoesNothingAfterTheDeadline(t *testing.T) {
	run := repairRun("rep-late")
	run.Spec.Deadline = metav1.NewTime(time.Now().Add(-time.Minute))
	run.Status.Repair = &irisv1.RepairStatus{Step: irisv1.StepFix}
	fixer := &scriptedFixer{sha: fixSHA}
	checker := &scriptedCI{}
	r, c := newRepair(t, run, checker, fixer)
	got, _ := step(t, r, c, "rep-late")
	if fixer.calls != 0 || len(checker.calls) != 0 || got.Status.Phase != irisv1.RunRunning {
		t.Fatalf("期限切れの Run を処理した: calls=%d ci=%v phase=%s", fixer.calls, checker.calls, got.Status.Phase)
	}
}

func TestRepairDoesNotPushWhenTheRunWasCancelledDuringTheFix(t *testing.T) {
	run := repairRun("rep-race")
	run.Status.Repair = &irisv1.RepairStatus{Step: irisv1.StepFix}
	fixer := &scriptedFixer{sha: fixSHA}
	r, c := newRepair(t, run, &scriptedCI{}, fixer)
	// Prepare と push の間に停止が要求された状況を、push の直前の読み直しで検知する。
	fixerWithCancel := &cancelBeforePush{scriptedFixer: fixer, c: c, name: "rep-race"}
	r.Fixer = fixerWithCancel
	if _, err := r.Reconcile(context.Background(), ctrl.Request{NamespacedName: key("rep-race")}); err != nil {
		t.Fatal(err)
	}
	if fixer.pushes != 0 {
		t.Fatal("停止要求の後に push した")
	}
	if got := getRun(t, c, "rep-race"); got.Status.Repair.FixSHA != "" {
		t.Fatalf("push していない修正 SHA を記録した: %+v", got.Status.Repair)
	}
}

type cancelBeforePush struct {
	*scriptedFixer
	c    client.Client
	name string
}

func (f *cancelBeforePush) Prepare(ctx context.Context, req fixer.Request) (fixer.Candidate, error) {
	cand, err := f.scriptedFixer.Prepare(ctx, req)
	var run irisv1.Run
	if getErr := f.c.Get(ctx, key(f.name), &run); getErr == nil {
		run.Spec.Cancel = true
		_ = f.c.Update(ctx, &run)
	}
	return cand, err
}
