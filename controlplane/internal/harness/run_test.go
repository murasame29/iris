package harness

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

type driverFunc func(context.Context, Input) (Proposal, error)

func (d driverFunc) Propose(ctx context.Context, in Input) (Proposal, error) {
	return d(ctx, in)
}

func allow(context.Context) bool { return true }

func deadline(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	t.Cleanup(cancel)
	return ctx
}

func workspace(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	for name, content := range files {
		path := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func checkFile(t *testing.T, dir, name, want string) {
	t.Helper()
	got, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil || string(got) != want {
		t.Fatalf("%s の内容が不正: %v", name, err)
	}
}

func TestRunReadOnlySnapshot(t *testing.T) {
	dir := workspace(t, map[string]string{
		"src/a": "before", "b": "old", ".git/config": "hidden", ".gitea/ci": "", ".Github/ci": "",
		".env": "hidden", "secrets.txt": "hidden", "bin": "\x00", "bad": "\xff",
		"hidden": "Bearer " + strings.Repeat("X", 20),
	})
	for name, target := range map[string]string{"link": "src/a", "parent": "src", "external": t.TempDir()} {
		if err := os.Symlink(target, filepath.Join(dir, name)); err != nil {
			t.Fatal(err)
		}
	}
	d := driverFunc(func(ctx context.Context, in Input) (Proposal, error) {
		if _, ok := ctx.Deadline(); !ok || in.Instruction != "修正" || !slices.Equal(in.Paths(), []string{"b", "src/a"}) {
			return Proposal{}, errors.New("unexpected input")
		}
		paths := in.Paths()
		paths[0] = "link"
		if s, err := in.ReadFile("src/a"); err != nil || s != "before" || in.Paths()[0] != "b" {
			return Proposal{}, errors.New("invalid snapshot")
		}
		for _, path := range []string{".git/config", ".env", "link", "parent/a", "../a", "external/a"} {
			if _, err := in.ReadFile(path); !errors.Is(err, fs.ErrNotExist) || Validate(in, change(path, "new")) == nil {
				return Proposal{}, errors.New("unexpected access")
			}
		}
		return Proposal{Files: []Change{{"src/a", "x"}, {"b", "longer text"}}}, nil
	})
	if err := Run(deadline(t), dir, d, "修正", allow); err != nil {
		t.Fatal(err)
	}
	checkFile(t, dir, "src/a", "x")
	checkFile(t, dir, "b", "longer text")
}

func TestRunRejectsSwappedLinksBeforeAnyWrite(t *testing.T) {
	for path, link := range map[string]string{"src": "other", "src/a": "../other/a"} {
		t.Run(path, func(t *testing.T) {
			dir := workspace(t, map[string]string{"first": "old", "src/a": "old", "other/a": "old"})
			d := driverFunc(func(context.Context, Input) (Proposal, error) {
				target := filepath.Join(dir, path)
				if err := os.Rename(target, target+".original"); err != nil {
					t.Error(err)
				}
				if err := os.Symlink(link, target); err != nil {
					t.Error(err)
				}
				return Proposal{Files: []Change{{"first", "new"}, {"src/a", "new"}}}, nil
			})
			if !errors.Is(Run(deadline(t), dir, d, "fix", allow), errProposal) {
				t.Fatal("差し替えたリンクを拒否しなかった")
			}
			checkFile(t, dir, "first", "old")
			checkFile(t, dir, "other/a", "old")
		})
	}
}

func TestRunBeforeDriver(t *testing.T) {
	dir := workspace(t, map[string]string{"a": "old"})
	ctx, cancel := context.WithCancel(deadline(t))
	cancel()
	expired, stop := context.WithDeadline(t.Context(), time.Now().Add(-time.Second))
	defer stop()
	d := driverFunc(func(context.Context, Input) (Proposal, error) {
		t.Error("起動禁止のドライバを呼んだ")
		return Proposal{}, nil
	})
	for _, ctx := range []context.Context{ctx, expired, t.Context()} {
		if Run(ctx, dir, d, "fix", allow) == nil {
			t.Fatal("停止済みか期限のない入力を許可した")
		}
	}
	for _, instruction := range []string{"", " \n", "\x00", "\xff", strings.Repeat("あ", 2731), "Bearer " + strings.Repeat("X", 20)} {
		if Run(deadline(t), dir, d, instruction, allow) == nil {
			t.Fatal("不正な指示を許可した")
		}
	}
	if Run(deadline(t), dir, d, "fix", nil) == nil {
		t.Fatal("認可なしで起動した")
	}
}

func TestRunDiscardsResponse(t *testing.T) {
	for _, reason := range []string{"cancel", "revoked", "invalid", "failed"} {
		t.Run(reason, func(t *testing.T) {
			dir := workspace(t, map[string]string{"a": "old"})
			ctx, cancel := context.WithCancel(deadline(t))
			defer cancel()
			calls := 0
			current := func(context.Context) bool { return reason != "revoked" || calls == 0 }
			d := driverFunc(func(context.Context, Input) (Proposal, error) {
				calls++
				p := change("a", "new")
				switch reason {
				case "cancel":
					cancel()
				case "invalid":
					p.Files = append(p.Files, Change{"../outside", "new"})
				case "failed":
					return p, errors.New("private driver output")
				}
				return p, nil
			})
			err := Run(ctx, dir, d, strings.Repeat("x", 8192), current)
			if err == nil || strings.Contains(err.Error(), "private") || (reason == "cancel" && !errors.Is(err, context.Canceled)) {
				t.Fatalf("応答を破棄できなかった: %v", err)
			}
			if calls != 1 {
				t.Fatalf("起動回数 %d", calls)
			}
			checkFile(t, dir, "a", "old")
		})
	}
}

func TestRunStopsWaitingForLateDriver(t *testing.T) {
	dir := workspace(t, map[string]string{"a": "old"})
	synctest.Test(t, func(t *testing.T) {
		release := make(chan struct{})
		defer close(release)
		started := make(chan struct{})
		d := driverFunc(func(context.Context, Input) (Proposal, error) {
			close(started)
			<-release
			return change("a", "late"), nil
		})
		if err := Run(deadline(t), dir, d, "fix", allow); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("期限の判定: %v", err)
		}
		select {
		case <-started:
		default:
			t.Fatal("ドライバの起動前に終了した")
		}
	})
	checkFile(t, dir, "a", "old")
}
