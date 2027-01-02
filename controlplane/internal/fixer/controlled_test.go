package fixer

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/murasame29/iris/controlplane/internal/gitea"
)

func run(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@example.invalid", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@example.invalid")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

// seed は org/task-1.git の bare リポジトリに、add.js を持つコミットを作る。
func seed(t *testing.T, content string) (root, base string) {
	t.Helper()
	root = t.TempDir()
	bare := filepath.Join(root, "iris", "task-1.git")
	if err := os.MkdirAll(bare, 0o755); err != nil {
		t.Fatal(err)
	}
	run(t, bare, "init", "--bare", "-b", "main")
	work := filepath.Join(root, "work")
	if err := os.MkdirAll(work, 0o755); err != nil {
		t.Fatal(err)
	}
	run(t, work, "init", "-b", "main")
	if err := os.WriteFile(filepath.Join(work, "add.js"), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	run(t, work, "add", ".")
	run(t, work, "commit", "-m", "base")
	run(t, work, "push", "file://"+bare, "HEAD:refs/heads/base")
	return root, run(t, work, "rev-parse", "HEAD")
}

func TestControlledFixChangesOnlyTheOperator(t *testing.T) {
	root, base := seed(t, "export function add(a, b) {\n  return a - b;\n}\n")
	git := &gitea.Client{BaseURL: "file://" + root, Token: "t", Org: "iris"}
	sha, err := (&Controlled{Git: git}).Fix(context.Background(), "task-1", base)
	if err != nil {
		t.Fatal(err)
	}
	if sha == base || len(sha) != 40 {
		t.Fatalf("修正 SHA が不正: %s", sha)
	}
	bare := filepath.Join(root, "iris", "task-1.git")
	if got := run(t, bare, "rev-parse", "refs/heads/fix-"+base[:7]); got != sha {
		t.Fatalf("push 先の SHA = %s, want %s", got, sha)
	}
	if got := run(t, bare, "show", sha+":add.js"); !strings.Contains(got, "return a + b;") {
		t.Fatalf("演算子が直っていない: %s", got)
	}
	if files := run(t, bare, "diff", "--name-only", base, sha); files != "add.js" {
		t.Fatalf("変更したファイル: %q", files)
	}
}

func TestControlledFixRefusesUnexpectedContent(t *testing.T) {
	root, base := seed(t, "export const add = (a, b) => a * b;\n")
	git := &gitea.Client{BaseURL: "file://" + root, Token: "t", Org: "iris"}
	if _, err := (&Controlled{Git: git}).Fix(context.Background(), "task-1", base); err == nil {
		t.Fatal("想定外の内容を修正した")
	}
}
