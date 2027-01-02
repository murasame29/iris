// Package publish は提出専用の承認と最新の検査結果を照合して Draft PR を作成する。
package publish

import (
	"github.com/murasame29/iris/controlplane/internal/approval"
	"github.com/murasame29/iris/controlplane/internal/ci"
)

// Target は本人のトークンで照会した提出先。
type Target struct {
	ActorID      string
	CanWrite     bool
	RepositoryID int64
	Repository   string
	Branch       string
	BaseSHA      string
}

// Review は管理側が再取得した Run と内部 Git の状態。Verdict は固定件数に対する ci.Judge の判定。
type Review struct {
	OwnerID         string
	TaskID          string
	RunID           string
	Attempt         int
	Succeeded       bool
	BaseSHA         string
	HeadSHA         string
	InternalHeadSHA string
	CISHA           string
	CIRunID         int64
	CIJobID         int64
	WorkflowSHA     string
	Tests           int
	Verdict         ci.Verdict
}

type Latest struct {
	Target Target
	Review Review
}

type Reason string

const (
	Allowed              Reason = ""
	InvalidApproval      Reason = "invalid_approval"
	WrongActor           Reason = "wrong_actor"
	NoWriteAccess        Reason = "no_write_access"
	RepositoryIDChanged  Reason = "repository_id_changed"
	RepositoryChanged    Reason = "repository_changed"
	BranchChanged        Reason = "branch_changed"
	BaseChanged          Reason = "base_changed"
	OwnerChanged         Reason = "owner_changed"
	TaskChanged          Reason = "task_changed"
	RunChanged           Reason = "run_changed"
	AttemptChanged       Reason = "attempt_changed"
	RunNotSuccessful     Reason = "run_not_successful"
	RunBaseChanged       Reason = "run_base_changed"
	HeadChanged          Reason = "head_changed"
	InternalHeadChanged  Reason = "internal_head_changed"
	CISHAChanged         Reason = "ci_sha_changed"
	CIRunChanged         Reason = "ci_run_changed"
	CIJobChanged         Reason = "ci_job_changed"
	WorkflowChanged      Reason = "workflow_changed"
	TestsChanged         Reason = "tests_changed"
	CINotPassed          Reason = "ci_not_passed"
	PublishedHeadChanged Reason = "published_head_changed"
)

func (r Reason) Error() string { return string(r) }

func (t Target) check(a approval.Approval) Reason {
	switch {
	case t.ActorID != a.OwnerID:
		return WrongActor
	case !t.CanWrite:
		return NoWriteAccess
	case t.RepositoryID != a.RepositoryID:
		return RepositoryIDChanged
	case t.Repository != a.Repository:
		return RepositoryChanged
	case t.Branch != a.Branch:
		return BranchChanged
	}
	return Allowed
}

// Eligible は最初に一致しなかった条件を返す。期限・取消・二重消費は Store が判定する。
func Eligible(a approval.Approval, latest Latest) Reason {
	if !a.Valid() {
		return InvalidApproval
	}
	if reason := latest.Target.check(a); reason != Allowed {
		return reason
	}
	r := latest.Review
	switch {
	case latest.Target.BaseSHA != a.BaseSHA:
		return BaseChanged
	case r.OwnerID != a.OwnerID:
		return OwnerChanged
	case r.TaskID != a.TaskID:
		return TaskChanged
	case r.RunID != a.RunID:
		return RunChanged
	case r.Attempt != a.Attempt:
		return AttemptChanged
	case !r.Succeeded:
		return RunNotSuccessful
	case r.BaseSHA != a.BaseSHA:
		return RunBaseChanged
	case r.HeadSHA != a.HeadSHA:
		return HeadChanged
	case r.InternalHeadSHA != a.HeadSHA:
		return InternalHeadChanged
	case r.CISHA != a.HeadSHA:
		return CISHAChanged
	case r.CIRunID != a.CIRunID:
		return CIRunChanged
	case r.CIJobID != a.CIJobID:
		return CIJobChanged
	case r.WorkflowSHA != a.WorkflowSHA:
		return WorkflowChanged
	case r.Tests != a.Tests:
		return TestsChanged
	case r.Verdict != ci.Passed:
		return CINotPassed
	}
	return Allowed
}
