package fixer

import (
	"context"
	"encoding/base64"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"strings"

	"github.com/murasame29/iris/controlplane/internal/diffpolicy"
	"github.com/murasame29/iris/controlplane/internal/gitea"
)

// Fixer は controller.Fixer と同じシグネチャ。
type Fixer interface {
	Fix(ctx context.Context, repo, baseSHA string) (string, error)
}

// PolicyError は修正 SHA が差分ポリシーに違反した（または検査できなかった）ことを表す。
// 内側の Fixer は push 済みの場合があるため、FixSHA を使って CI に使わない判断と記録ができる。
type PolicyError struct {
	Repo       string
	BaseSHA    string
	FixSHA     string
	Violations []diffpolicy.Violation
	Err        error
}

func (e *PolicyError) Error() string {
	if e.Err != nil {
		return fmt.Sprintf("diff policy check of %s failed: %v", e.FixSHA, e.Err)
	}
	parts := make([]string, len(e.Violations))
	for i, v := range e.Violations {
		parts[i] = v.String()
	}
	return fmt.Sprintf("fix %s violates the diff policy: %s", e.FixSHA, strings.Join(parts, "; "))
}

func (e *PolicyError) Unwrap() error { return e.Err }

// Guarded は内側の Fixer が返した修正 SHA の差分を検査し、違反なら SHA を返さずにエラーにする。
type Guarded struct {
	Inner  Fixer
	Git    *gitea.Client
	Policy diffpolicy.Policy
}

func (g *Guarded) Fix(ctx context.Context, repo, baseSHA string) (string, error) {
	sha, err := g.Inner.Fix(ctx, repo, baseSHA)
	if err != nil {
		return "", err
	}
	perr := &PolicyError{Repo: repo, BaseSHA: baseSHA, FixSHA: sha}
	changes, err := g.changes(ctx, repo, baseSHA, sha)
	if err != nil {
		perr.Err = err
		return "", perr
	}
	if vs := diffpolicy.Check(g.Policy, changes); len(vs) > 0 {
		perr.Violations = vs
		return "", perr
	}
	return sha, nil
}

func (g *Guarded) changes(ctx context.Context, repo, baseSHA, fixSHA string) ([]diffpolicy.Change, error) {
	dir, err := os.MkdirTemp("", "iris-guard-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)

	remote := strings.TrimRight(g.Git.BaseURL, "/") + "/" + url.PathEscape(g.Git.Org) + "/" + url.PathEscape(repo) + ".git"
	for _, args := range [][]string{{"init", "-q"}, {"fetch", "-q", "--depth", "1", remote, baseSHA}, {"fetch", "-q", "--depth", "1", remote, fixSHA}} {
		if _, err := g.git(ctx, dir, args...); err != nil {
			return nil, err
		}
	}
	raw, err := g.git(ctx, dir, "diff", "--raw", "-z", "--no-renames", "--no-abbrev", baseSHA, fixSHA)
	if err != nil {
		return nil, err
	}
	changes, err := diffpolicy.ParseRaw(raw)
	if err != nil {
		return nil, err
	}
	numstat, err := g.git(ctx, dir, "diff", "--numstat", "-z", "--no-renames", baseSHA, fixSHA)
	if err != nil {
		return nil, err
	}
	if err := diffpolicy.MarkBinary(changes, numstat); err != nil {
		return nil, err
	}
	// 件数超過は Check が拒否するので、その場合はサイズ取得を省く。
	if len(changes) > g.Policy.MaxFiles {
		return changes, nil
	}
	for i, c := range changes {
		if c.Mode == "" || c.Symlink || c.Submodule {
			continue
		}
		out, err := g.git(ctx, dir, "cat-file", "-s", fixSHA+":"+c.Path)
		if err != nil {
			return nil, err
		}
		if changes[i].Size, err = diffpolicy.ParseSize(out); err != nil {
			return nil, err
		}
	}
	return changes, nil
}

// git は internal/gitea の Client.git と同じ方法でトークンを環境変数に渡す。出力からトークンは除く。
func (g *Guarded) git(ctx context.Context, dir string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, "git", append([]string{"-C", dir}, args...)...)
	basic := base64.StdEncoding.EncodeToString([]byte("x-access-token:" + g.Git.Token))
	cmd.Env = append(os.Environ(),
		"GIT_TERMINAL_PROMPT=0",
		"GIT_CONFIG_COUNT=1",
		"GIT_CONFIG_KEY_0=http.extraHeader",
		"GIT_CONFIG_VALUE_0=Authorization: Basic "+basic,
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		msg := string(out)
		for _, s := range []string{g.Git.Token, basic} {
			if s != "" {
				msg = strings.ReplaceAll(msg, s, "***")
			}
		}
		return "", fmt.Errorf("git %s failed: %s", args[0], msg)
	}
	return strings.TrimRight(string(out), "\n"), nil
}
