package fixer

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"strings"

	"github.com/murasame29/iris/controlplane/internal/diffpolicy"
)

// PolicyError は修正 SHA が差分ポリシーに違反した（または検査できなかった）ことを表す。
// 違反した候補は Close され、push されない。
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

// Guarded は内側の Fixer が作った候補の差分を手元の git だけで検査する。
// 違反した候補は Close して PolicyError を返すため、内部 Git には何も送られない。
type Guarded struct {
	Inner  Fixer
	Policy diffpolicy.Policy
}

func (g *Guarded) Prepare(ctx context.Context, req Request) (Candidate, error) {
	cand, err := g.Inner.Prepare(ctx, req)
	if err != nil {
		return nil, err
	}
	perr := &PolicyError{Repo: req.Repo, BaseSHA: req.BaseSHA, FixSHA: cand.SHA()}
	changes, err := g.changes(ctx, cand.Dir(), req.BaseSHA, cand.SHA())
	if err != nil {
		perr.Err = err
	} else if vs := diffpolicy.Check(g.Policy, changes); len(vs) > 0 {
		perr.Violations = vs
	} else {
		return cand, nil
	}
	_ = cand.Close()
	return nil, perr
}

func (g *Guarded) changes(ctx context.Context, dir, baseSHA, fixSHA string) ([]diffpolicy.Change, error) {
	home, err := os.MkdirTemp("", "iris-guard-home-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(home)

	raw, err := localGit(ctx, dir, home, "diff", "--raw", "-z", "--no-renames", "--no-abbrev", baseSHA, fixSHA)
	if err != nil {
		return nil, err
	}
	changes, err := diffpolicy.ParseRaw(raw)
	if err != nil {
		return nil, err
	}
	numstat, err := localGit(ctx, dir, home, "diff", "--numstat", "-z", "--no-renames", baseSHA, fixSHA)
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
		out, err := localGit(ctx, dir, home, "cat-file", "-s", fixSHA+":"+c.Path)
		if err != nil {
			return nil, err
		}
		if changes[i].Size, err = diffpolicy.ParseSize(out); err != nil {
			return nil, err
		}
	}
	return changes, nil
}

// localGit は作業ディレクトリ内の設定とフックを使わず、ローカルの git だけを実行する。
func localGit(ctx context.Context, dir, home string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, "git", append([]string{"-C", dir}, args...)...)
	cmd.Env = []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + home,
		"GIT_TERMINAL_PROMPT=0",
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL=/dev/null",
		"GIT_CONFIG_COUNT=2",
		"GIT_CONFIG_KEY_0=core.hooksPath",
		"GIT_CONFIG_VALUE_0=/dev/null",
		"GIT_CONFIG_KEY_1=core.fsmonitor",
		"GIT_CONFIG_VALUE_1=false",
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("git %s failed: %s", args[0], out)
	}
	return strings.TrimRight(string(out), "\n"), nil
}
