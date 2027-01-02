package gitea

import (
	"context"
	"errors"

	"github.com/murasame29/iris/controlplane/internal/ci"
)

// Outcome は CI の確認結果。Pending のときは Report と Verdict は空。
type Outcome struct {
	Pending bool
	Report  ci.Report
	Verdict ci.Verdict
	Reason  string
}

// Check は SHA の CI 結果を取得して判定する。実行が見つからない、または終了前なら Pending を返す。
func (c *Client) Check(ctx context.Context, repo string, expect ci.Expect) (Outcome, error) {
	run, err := c.RunFor(ctx, repo, expect.SHA)
	if errors.Is(err, ErrNotFound) {
		return Outcome{Pending: true}, nil
	}
	if err != nil {
		return Outcome{}, err
	}
	if run.Status != "completed" && run.Conclusion == "" {
		return Outcome{Pending: true}, nil
	}
	job, err := c.SingleJob(ctx, repo, run.ID)
	if err != nil {
		return Outcome{Verdict: ci.Invalid, Reason: err.Error()}, nil
	}
	log, err := c.JobLog(ctx, repo, job.ID)
	if err != nil {
		return Outcome{}, err
	}
	report := ci.Report{SHA: run.HeadSHA, RunID: run.ID, JobID: job.ID, Conclusion: run.Conclusion, Log: log}
	verdict, reason := ci.Judge(expect, report)
	return Outcome{Report: report, Verdict: verdict, Reason: reason}, nil
}
