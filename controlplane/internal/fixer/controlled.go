package fixer

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/murasame29/iris/controlplane/internal/gitea"
)

// Controlled は固定サンプル（加算）の演算子だけを直す。モデルは使わない。
// 想定と異なる内容のときは何も変更せずに失敗する。
type Controlled struct {
	Git *gitea.Client
}

const (
	target = "add.js"
	broken = "return a - b;"
	fixed  = "return a + b;"
)

type candidate struct {
	git  *gitea.Client
	repo string
	ref  string
	dir  string
	sha  string
}

func (c *candidate) SHA() string { return c.sha }
func (c *candidate) Dir() string { return c.dir }
func (c *candidate) Push(ctx context.Context) error {
	return c.git.Push(ctx, c.dir, c.repo, c.ref)
}
func (c *candidate) Close() error { return os.RemoveAll(c.dir) }

func (f *Controlled) Prepare(ctx context.Context, req Request) (Candidate, error) {
	dir, err := os.MkdirTemp("", "iris-fix-")
	if err != nil {
		return nil, err
	}
	cand := &candidate{git: f.Git, repo: req.Repo, ref: req.Ref, dir: dir}
	ok := false
	defer func() {
		if !ok {
			_ = cand.Close()
		}
	}()

	if err := f.Git.Checkout(ctx, req.Repo, req.BaseSHA, dir); err != nil {
		return nil, err
	}
	path := filepath.Join(dir, target)
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", target, err)
	}
	if strings.Count(string(data), broken) != 1 {
		return nil, fmt.Errorf("%s does not contain the expected defect", target)
	}
	if err := os.WriteFile(path, []byte(strings.Replace(string(data), broken, fixed, 1)), 0o644); err != nil {
		return nil, err
	}
	sha, err := f.Git.CommitAll(ctx, dir, "Fix the operator in add()")
	if err != nil {
		return nil, err
	}
	cand.sha = sha
	ok = true
	return cand, nil
}
