package fixer

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/murasame29/iris/controlplane/internal/diffpolicy"
	"github.com/murasame29/iris/controlplane/internal/gitea"
)

var testPolicy = diffpolicy.Policy{AllowPaths: []string{"add.js"}, MaxFiles: 2, MaxFileSize: 1000}

func applyFix(t *testing.T, root, base string, fn func(work string)) string {
	t.Helper()
	work := filepath.Join(root, "work")
	run(t, work, "checkout", "-q", "--detach", base)
	fn(work)
	run(t, work, "add", "-A")
	run(t, work, "commit", "-q", "-m", "fix")
	sha := run(t, work, "rev-parse", "HEAD")
	run(t, work, "push", "file://"+filepath.Join(root, "iris", "task-1.git"), "HEAD:refs/heads/fix")
	return sha
}

type fixedSHA struct {
	sha string
	err error
}

func (f fixedSHA) Fix(context.Context, string, string) (string, error) { return f.sha, f.err }

func write(t *testing.T, work, name, content string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(filepath.Join(work, name)), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(work, name), []byte(content), mode); err != nil {
		t.Fatal(err)
	}
}

func TestGuarded(t *testing.T) {
	tests := []struct {
		name string
		fn   func(t *testing.T, work string)
		want string // 空なら許可
	}{
		{"allowed change", func(t *testing.T, w string) { write(t, w, "add.js", "return a + b;\n", 0o644) }, ""},
		{"workflow added", func(t *testing.T, w string) {
			write(t, w, "add.js", "x\n", 0o644)
			write(t, w, ".gitea/workflows/ci.yml", "on: push\n", 0o644)
		}, "protected"},
		{"other path", func(t *testing.T, w string) { write(t, w, "other.js", "x\n", 0o644) }, "not allowed"},
		{"symlink", func(t *testing.T, w string) {
			if err := os.Remove(filepath.Join(w, "add.js")); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink("/etc/passwd", filepath.Join(w, "add.js")); err != nil {
				t.Fatal(err)
			}
		}, "symbolic link"},
		{"exec bit", func(t *testing.T, w string) {
			if err := os.Chmod(filepath.Join(w, "add.js"), 0o755); err != nil {
				t.Fatal(err)
			}
		}, "executable"},
		{"binary", func(t *testing.T, w string) { write(t, w, "add.js", "a\x00b\x00\x01\x02", 0o644) }, "binary"},
		{"too large", func(t *testing.T, w string) { write(t, w, "add.js", strings.Repeat("x", 2000), 0o644) }, "size"},
		{"deletion of a file", func(t *testing.T, w string) {
			if err := os.Remove(filepath.Join(w, "add.js")); err != nil {
				t.Fatal(err)
			}
		}, ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			root, base := seed(t, "export function add(a, b) {\n  return a - b;\n}\n")
			sha := applyFix(t, root, base, func(w string) { tt.fn(t, w) })
			git := &gitea.Client{BaseURL: "file://" + root, Token: "t", Org: "iris"}
			g := &Guarded{Inner: fixedSHA{sha: sha}, Git: git, Policy: testPolicy}
			got, err := g.Fix(context.Background(), "task-1", base)
			if tt.want == "" {
				if err != nil || got != sha {
					t.Fatalf("got %q, %v", got, err)
				}
				return
			}
			var pe *PolicyError
			if !errors.As(err, &pe) || got != "" {
				t.Fatalf("want PolicyError and empty SHA, got %q, %v", got, err)
			}
			if pe.FixSHA != sha || pe.BaseSHA != base || !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("unexpected error: %v", err)
			}
		})
	}
}

func TestGuardedPropagatesInnerError(t *testing.T) {
	want := errors.New("boom")
	g := &Guarded{Inner: fixedSHA{err: want}, Policy: testPolicy}
	if _, err := g.Fix(context.Background(), "task-1", "x"); !errors.Is(err, want) {
		t.Fatalf("got %v", err)
	}
}

func TestGuardedUnreadableFixIsPolicyError(t *testing.T) {
	root, base := seed(t, "x\n")
	git := &gitea.Client{BaseURL: "file://" + root, Token: "t", Org: "iris"}
	g := &Guarded{Inner: fixedSHA{sha: strings.Repeat("b", 40)}, Git: git, Policy: testPolicy}
	var pe *PolicyError
	if _, err := g.Fix(context.Background(), "task-1", base); !errors.As(err, &pe) || pe.Err == nil {
		t.Fatalf("got %v", err)
	}
}
