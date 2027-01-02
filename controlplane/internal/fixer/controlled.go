// Package fixer は内部 Git のコミットから修正コミットを作る。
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

func (f *Controlled) Fix(ctx context.Context, repo, baseSHA string) (string, error) {
	dir, err := os.MkdirTemp("", "iris-fix-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(dir)

	if err := f.Git.Checkout(ctx, repo, baseSHA, dir); err != nil {
		return "", err
	}
	path := filepath.Join(dir, target)
	data, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("read %s: %w", target, err)
	}
	if strings.Count(string(data), broken) != 1 {
		return "", fmt.Errorf("%s does not contain the expected defect", target)
	}
	if err := os.WriteFile(path, []byte(strings.Replace(string(data), broken, fixed, 1)), 0o644); err != nil {
		return "", err
	}
	sha, err := f.Git.CommitAll(ctx, dir, "Fix the operator in add()")
	if err != nil {
		return "", err
	}
	if err := f.Git.Push(ctx, dir, repo, "fix-"+baseSHA[:7]); err != nil {
		return "", err
	}
	return sha, nil
}
