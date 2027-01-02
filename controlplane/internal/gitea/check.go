package gitea

import (
	"context"
	"errors"
	"fmt"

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
	// 結論だけで完了とみなさず、実行とジョブの両方が完了するまで待つ。
	if run.Status != "completed" {
		return Outcome{Pending: true}, nil
	}
	job, err := c.SingleJob(ctx, repo, run.ID)
	if errors.Is(err, ErrJobCount) {
		return Outcome{Verdict: ci.Invalid, Reason: err.Error()}, nil
	}
	if err != nil {
		return Outcome{}, err // 一時的な障害は呼び出し側で再試行する
	}
	if job.Status != "completed" {
		return Outcome{Pending: true}, nil
	}
	if job.Conclusion != run.Conclusion {
		return Outcome{Verdict: ci.Invalid, Reason: fmt.Sprintf("run concluded %q but the job concluded %q", run.Conclusion, job.Conclusion)}, nil
	}
	log, err := c.JobLog(ctx, repo, job.ID)
	if err != nil {
		return Outcome{}, err
	}
	report := ci.Report{SHA: run.HeadSHA, RunID: run.ID, JobID: job.ID, Conclusion: job.Conclusion, Log: log}
	verdict, reason := ci.Judge(expect, report)
	return Outcome{Report: report, Verdict: verdict, Reason: reason}, nil
}
