package fixer

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"

	"github.com/murasame29/iris/controlplane/internal/gitea"
	"github.com/murasame29/iris/controlplane/internal/harness"
)

// Model は管理側が試行ごとに設定する。Current は対象の Run と本人の権限を再確認する。
type Model struct {
	Git         *gitea.Client
	Driver      harness.Driver
	Instruction string
	Current     harness.Guard
}

var (
	repository = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)
	revision   = regexp.MustCompile(`^[a-f0-9]{40}$`)
)

type modelCandidate struct {
	candidate
	current  harness.Guard
	deadline time.Time
}

func (f *Model) Prepare(ctx context.Context, req Request) (Candidate, error) {
	ctx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	if f.Git == nil || f.Driver == nil || !repository.MatchString(req.Repo) || !revision.MatchString(req.BaseSHA) {
		return nil, errors.New("invalid model fix request")
	}
	if err := f.Current.Check(ctx); err != nil {
		return nil, err
	}
	if err := exec.CommandContext(ctx, "git", "check-ref-format", "refs/heads/"+req.Ref).Run(); err != nil {
		return nil, gitFailure(ctx, "check ref")
	}
	dir, err := os.MkdirTemp("", "iris-model-")
	if err != nil {
		return nil, errors.New("model workspace unavailable")
	}
	deadline, _ := ctx.Deadline()
	cand := &modelCandidate{
		candidate: candidate{git: f.Git, repo: req.Repo, ref: req.Ref, dir: dir},
		current:   f.Current,
		deadline:  deadline,
	}
	defer func() {
		if cand.sha == "" {
			_ = cand.Close()
		}
	}()

	if err := f.Git.Checkout(ctx, req.Repo, req.BaseSHA, dir); err != nil {
		return nil, gitFailure(ctx, "checkout")
	}
	if err := harness.Run(ctx, dir, f.Driver, f.Instruction, f.Current); err != nil {
		return nil, err
	}
	sha, err := f.Git.CommitAll(ctx, dir, "Apply the proposed repair")
	if err != nil || !revision.MatchString(sha) || sha == req.BaseSHA {
		return nil, gitFailure(ctx, "commit")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cand.sha = sha
	return cand, nil
}

func (c *modelCandidate) Push(ctx context.Context) error {
	ctx, cancel := context.WithDeadline(ctx, c.deadline)
	defer cancel()
	if err := c.current.Check(ctx); err != nil {
		return err
	}
	// gitea.Client.Push は HEAD を送るので、検査したコミットと照合する。
	head, err := exec.CommandContext(ctx, "git", "-C", c.dir, "rev-parse", "HEAD").Output()
	if err != nil || strings.TrimSpace(string(head)) != c.sha {
		return gitFailure(ctx, "verify HEAD")
	}
	if err := c.candidate.Push(ctx); err != nil {
		return gitFailure(ctx, "push")
	}
	return ctx.Err()
}

// Git の出力には未信頼の本文が含まれ得るため、Run の status には操作名だけを返す。
func gitFailure(ctx context.Context, op string) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return errors.New("model fix: " + op + " failed")
}
