package fixer

import (
	"context"
	"errors"
	"os"
	"regexp"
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

func (f *Model) Fix(ctx context.Context, repo, baseSHA string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	if f.Git == nil || f.Driver == nil || !repository.MatchString(repo) || !revision.MatchString(baseSHA) {
		return "", errors.New("invalid model fix request")
	}
	if err := f.Current.Check(ctx); err != nil {
		return "", err
	}
	dir, err := os.MkdirTemp("", "iris-model-")
	if err != nil {
		return "", errors.New("model workspace unavailable")
	}
	defer os.RemoveAll(dir)

	if err := f.Git.Checkout(ctx, repo, baseSHA, dir); err != nil {
		return "", gitFailure(ctx, "checkout")
	}
	if err := harness.Run(ctx, dir, f.Driver, f.Instruction, f.Current); err != nil {
		return "", err
	}
	sha, err := f.Git.CommitAll(ctx, dir, "Apply the proposed repair")
	if err != nil || !revision.MatchString(sha) || sha == baseSHA {
		return "", gitFailure(ctx, "commit")
	}
	if err := f.Current.Check(ctx); err != nil {
		return "", err
	}
	if err := f.Git.Push(ctx, dir, repo, "fix-"+baseSHA[:7]); err != nil {
		return "", gitFailure(ctx, "push")
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	return sha, nil
}

// Git の出力には未信頼の本文が含まれ得るため、Run の status には操作名だけを返す。
func gitFailure(ctx context.Context, op string) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return errors.New("model fix: " + op + " failed")
}
