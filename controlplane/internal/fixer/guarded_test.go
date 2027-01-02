package fixer

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/murasame29/iris/controlplane/internal/diffpolicy"
)

var testPolicy = diffpolicy.Policy{AllowPaths: []string{"add.js"}, MaxFiles: 2, MaxFileSize: 1000}

// fakeFixer は base から作業ディレクトリを作り、fn で変更したコミットを返す。Push は bare の ref へ送る。
type fakeFixer struct {
	t    *testing.T
	root string
	fn   func(work string)
}

type fakeCand struct {
	dir, sha, remote, ref string
	t                     *testing.T
	closed                bool
}

func (c *fakeCand) SHA() string { return c.sha }
func (c *fakeCand) Dir() string { return c.dir }
func (c *fakeCand) Push(context.Context) error {
	run(c.t, c.dir, "push", c.remote, "HEAD:refs/heads/"+c.ref)
	return nil
}
func (c *fakeCand) Close() error { c.closed = true; return nil }

func (f *fakeFixer) Prepare(_ context.Context, req Request) (Candidate, error) {
	dir := filepath.Join(f.t.TempDir(), "cand")
	remote := "file://" + filepath.Join(f.root, "iris", "task-1.git")
	run(f.t, f.t.TempDir(), "clone", "-q", remote, dir)
	run(f.t, dir, "checkout", "-q", "--detach", req.BaseSHA)
	f.fn(dir)
	run(f.t, dir, "add", "-A")
	run(f.t, dir, "commit", "-q", "-m", "fix")
	return &fakeCand{t: f.t, dir: dir, sha: run(f.t, dir, "rev-parse", "HEAD"), remote: remote, ref: req.Ref}, nil
}

type errFixer struct{ err error }

func (e errFixer) Prepare(context.Context, Request) (Candidate, error) { return nil, e.err }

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
		{"workflow rewritten", func(t *testing.T, w string) {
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
	const ref = "iris/r1/repair-1"
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			root, base := seed(t, "export function add(a, b) {\n  return a - b;\n}\n")
			bare := filepath.Join(root, "iris", "task-1.git")
			before := run(t, bare, "for-each-ref")
			g := &Guarded{Inner: &fakeFixer{t: t, root: root, fn: func(w string) { tt.fn(t, w) }}, Policy: testPolicy}
			cand, err := g.Prepare(context.Background(), Request{Repo: "task-1", BaseSHA: base, Ref: ref})
			if tt.want == "" {
				if err != nil {
					t.Fatal(err)
				}
				if got := cand.SHA(); len(got) != 40 || got == base {
					t.Fatalf("SHA = %q", got)
				}
				if run(t, bare, "for-each-ref") != before {
					t.Fatal("Push 前に ref が変わった")
				}
				if err := cand.Push(context.Background()); err != nil {
					t.Fatal(err)
				}
				if got := run(t, bare, "rev-parse", "refs/heads/"+ref); got != cand.SHA() {
					t.Fatalf("push 先の SHA = %s, want %s", got, cand.SHA())
				}
				return
			}
			var pe *PolicyError
			if !errors.As(err, &pe) || cand != nil {
				t.Fatalf("want PolicyError and nil candidate, got %v, %v", cand, err)
			}
			if pe.BaseSHA != base || len(pe.FixSHA) != 40 || !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("unexpected error: %v", err)
			}
			if run(t, bare, "for-each-ref") != before {
				t.Fatal("拒否した候補でリモートの ref が変わった")
			}
		})
	}
}

func TestGuardedClosesRejectedCandidate(t *testing.T) {
	root, base := seed(t, "x\n")
	var made *fakeCand
	inner := innerFunc(func(ctx context.Context, req Request) (Candidate, error) {
		c, err := (&fakeFixer{t: t, root: root, fn: func(w string) { write(t, w, "other.js", "x\n", 0o644) }}).Prepare(ctx, req)
		made, _ = c.(*fakeCand)
		return c, err
	})
	g := &Guarded{Inner: inner, Policy: testPolicy}
	if _, err := g.Prepare(context.Background(), Request{Repo: "task-1", BaseSHA: base, Ref: "r"}); err == nil || !made.closed {
		t.Fatalf("err=%v closed=%v", err, made != nil && made.closed)
	}
}

type innerFunc func(context.Context, Request) (Candidate, error)

func (f innerFunc) Prepare(ctx context.Context, r Request) (Candidate, error) { return f(ctx, r) }

func TestGuardedPropagatesInnerError(t *testing.T) {
	want := errors.New("boom")
	g := &Guarded{Inner: errFixer{err: want}, Policy: testPolicy}
	if _, err := g.Prepare(context.Background(), Request{}); !errors.Is(err, want) {
		t.Fatalf("got %v", err)
	}
}

func TestGuardedUnreadableDiffIsPolicyError(t *testing.T) {
	_, base := seed(t, "x\n")
	bad := &badCand{dir: t.TempDir()}
	g := &Guarded{Inner: innerFunc(func(context.Context, Request) (Candidate, error) { return bad, nil }), Policy: testPolicy}
	var pe *PolicyError
	if _, err := g.Prepare(context.Background(), Request{Repo: "task-1", BaseSHA: base}); !errors.As(err, &pe) || pe.Err == nil || !bad.closed {
		t.Fatalf("got %v closed=%v", err, bad.closed)
	}
}

type badCand struct {
	dir    string
	closed bool
}

func (b *badCand) SHA() string                { return strings.Repeat("b", 40) }
func (b *badCand) Dir() string                { return b.dir }
func (b *badCand) Push(context.Context) error { return nil }
func (b *badCand) Close() error               { b.closed = true; return nil }
