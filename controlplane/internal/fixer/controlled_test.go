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

func TestControlledPrepareDoesNotTouchTheRemoteUntilPush(t *testing.T) {
	root, base := seed(t, "export function add(a, b) {\n  return a - b;\n}\n")
	git := &gitea.Client{BaseURL: "file://" + root, Token: "t", Org: "iris"}
	cand, err := (&Controlled{Git: git}).Prepare(context.Background(), Request{Repo: "task-1", BaseSHA: base, Ref: "iris/r1/repair-1"})
	if err != nil {
		t.Fatal(err)
	}
	defer cand.Close()
	if cand.SHA() == base || len(cand.SHA()) != 40 {
		t.Fatalf("修正 SHA が不正: %s", cand.SHA())
	}
	bare := filepath.Join(root, "iris", "task-1.git")
	if refs := run(t, bare, "for-each-ref", "--format=%(refname)"); strings.Contains(refs, "iris/r1") {
		t.Fatalf("Push 前に ref が作られた: %s", refs)
	}
	if err := cand.Push(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := run(t, bare, "rev-parse", "refs/heads/iris/r1/repair-1"); got != cand.SHA() {
		t.Fatalf("push 先の SHA = %s, want %s", got, cand.SHA())
	}
	if got := run(t, bare, "show", cand.SHA()+":add.js"); !strings.Contains(got, "return a + b;") {
		t.Fatalf("演算子が直っていない: %s", got)
	}
	if files := run(t, bare, "diff", "--name-only", base, cand.SHA()); files != "add.js" {
		t.Fatalf("変更したファイル: %q", files)
	}
}

func TestControlledRefusesUnexpectedContent(t *testing.T) {
	root, base := seed(t, "export const add = (a, b) => a * b;\n")
	git := &gitea.Client{BaseURL: "file://" + root, Token: "t", Org: "iris"}
	if _, err := (&Controlled{Git: git}).Prepare(context.Background(), Request{Repo: "task-1", BaseSHA: base, Ref: "iris/r1/repair-1"}); err == nil {
		t.Fatal("想定外の内容を修正した")
	}
}

func TestDifferentRunsUseDifferentRefsForTheSameBase(t *testing.T) {
	root, base := seed(t, "export function add(a, b) {\n  return a - b;\n}\n")
	git := &gitea.Client{BaseURL: "file://" + root, Token: "t", Org: "iris"}
	for _, ref := range []string{"iris/r1/repair-1", "iris/r2/repair-1"} {
		cand, err := (&Controlled{Git: git}).Prepare(context.Background(), Request{Repo: "task-1", BaseSHA: base, Ref: ref})
		if err != nil {
			t.Fatal(err)
		}
		if err := cand.Push(context.Background()); err != nil {
			t.Fatalf("%s: %v", ref, err)
		}
		cand.Close()
	}
}
