package publish

import (
	"strings"
	"testing"
	"time"

	"github.com/murasame29/iris/controlplane/internal/approval"
	"github.com/murasame29/iris/controlplane/internal/ci"
)

func approved() approval.Approval {
	return approval.Approval{
		ID: "test-approval", OwnerID: "23", TaskID: "test-task", RunID: "test-run", Attempt: 1,
		RepositoryID: 42, Repository: "test-org/example", Branch: "release/1.x",
		BaseSHA: strings.Repeat("a", 40), HeadSHA: strings.Repeat("b", 40),
		CIRunID: 101, CIJobID: 102, WorkflowSHA: strings.Repeat("c", 40), Tests: 2,
		ExpiresAt: time.Now().Add(time.Hour),
	}
}

func latest(a approval.Approval) Latest {
	return Latest{
		Target: Target{
			ActorID: a.OwnerID, CanWrite: true, RepositoryID: a.RepositoryID,
			Repository: a.Repository, Branch: a.Branch, BaseSHA: a.BaseSHA,
		},
		Review: Review{
			OwnerID: a.OwnerID, TaskID: a.TaskID, RunID: a.RunID, Attempt: a.Attempt, Succeeded: true,
			BaseSHA: a.BaseSHA, HeadSHA: a.HeadSHA, InternalHeadSHA: a.HeadSHA, CISHA: a.HeadSHA,
			CIRunID: a.CIRunID, CIJobID: a.CIJobID, WorkflowSHA: a.WorkflowSHA, Tests: a.Tests, Verdict: ci.Passed,
		},
	}
}

func TestEligible(t *testing.T) {
	a := approved()
	for _, tc := range []struct {
		name   string
		change func(*Latest)
		want   Reason
	}{
		{"match", func(*Latest) {}, Allowed},
		{"actor", func(l *Latest) { l.Target.ActorID = "24" }, WrongActor},
		{"write", func(l *Latest) { l.Target.CanWrite = false }, NoWriteAccess},
		{"repo id", func(l *Latest) { l.Target.RepositoryID++ }, RepositoryIDChanged},
		{"repo", func(l *Latest) { l.Target.Repository = "other/example" }, RepositoryChanged},
		{"branch", func(l *Latest) { l.Target.Branch = "other" }, BranchChanged},
		{"base", func(l *Latest) { l.Target.BaseSHA = a.HeadSHA }, BaseChanged},
		{"owner", func(l *Latest) { l.Review.OwnerID = "24" }, OwnerChanged},
		{"task", func(l *Latest) { l.Review.TaskID = "other" }, TaskChanged},
		{"run", func(l *Latest) { l.Review.RunID = "other" }, RunChanged},
		{"attempt", func(l *Latest) { l.Review.Attempt++ }, AttemptChanged},
		{"run state", func(l *Latest) { l.Review.Succeeded = false }, RunNotSuccessful},
		{"run base", func(l *Latest) { l.Review.BaseSHA = a.HeadSHA }, RunBaseChanged},
		{"head", func(l *Latest) { l.Review.HeadSHA = a.BaseSHA }, HeadChanged},
		{"internal head", func(l *Latest) { l.Review.InternalHeadSHA = a.BaseSHA }, InternalHeadChanged},
		{"CI sha", func(l *Latest) { l.Review.CISHA = a.BaseSHA }, CISHAChanged},
		{"CI run", func(l *Latest) { l.Review.CIRunID++ }, CIRunChanged},
		{"CI job", func(l *Latest) { l.Review.CIJobID++ }, CIJobChanged},
		{"workflow", func(l *Latest) { l.Review.WorkflowSHA = a.BaseSHA }, WorkflowChanged},
		{"tests", func(l *Latest) { l.Review.Tests++ }, TestsChanged},
		{"failed", func(l *Latest) { l.Review.Verdict = ci.Failed }, CINotPassed},
		{"invalid", func(l *Latest) { l.Review.Verdict = ci.Invalid }, CINotPassed},
		{"pending", func(l *Latest) { l.Review.Verdict = "" }, CINotPassed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			l := latest(a)
			tc.change(&l)
			if got := Eligible(a, l); got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
	a.CIRunID = 0
	if got := Eligible(a, latest(a)); got != InvalidApproval {
		t.Fatalf("unrecorded CI run: %q", got)
	}
}
