package fixer

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/murasame29/iris/controlplane/internal/gitea"
	"github.com/murasame29/iris/controlplane/internal/harness"
)

type modelFunc func(context.Context, harness.Input) (harness.Proposal, error)

func (d modelFunc) Propose(ctx context.Context, in harness.Input) (harness.Proposal, error) {
	return d(ctx, in)
}

func TestModelFix(t *testing.T) {
	root, base := seed(t, broken+"\n")
	tmp := t.TempDir()
	t.Setenv("TMPDIR", tmp)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	driver := modelFunc(func(call context.Context, in harness.Input) (harness.Proposal, error) {
		want, _ := ctx.Deadline()
		if got, ok := call.Deadline(); !ok || !got.Equal(want) || in.Instruction != "加算を直す" ||
			!slices.Equal(in.Paths(), []string{target}) {
			return harness.Proposal{}, errors.New("unexpected input")
		}
		text, err := in.ReadFile(target)
		if err != nil || text != broken+"\n" {
			return harness.Proposal{}, errors.New("wrong revision")
		}
		return harness.Proposal{Files: []harness.Change{{Path: target, Content: fixed + "\n"}}}, nil
	})
	f := Model{
		Git:    &gitea.Client{BaseURL: "file://" + root, Org: "iris"},
		Driver: driver, Instruction: "加算を直す", Current: func(context.Context) bool { return true },
	}
	sha, err := f.Fix(ctx, "task-1", base)
	if err != nil {
		t.Fatal(err)
	}
	bare := filepath.Join(root, "iris", "task-1.git")
	if sha == base || run(t, bare, "rev-parse", "refs/heads/fix-"+base[:7]) != sha ||
		run(t, bare, "rev-parse", sha+"^") != base || run(t, bare, "show", sha+":"+target) != fixed ||
		run(t, bare, "diff", "--name-only", base, sha) != target {
		t.Fatal("元の SHA に対する提案どおりのコミットになっていない")
	}
	if files, err := os.ReadDir(tmp); err != nil || len(files) != 0 {
		t.Fatal("checkout の一時領域が残った")
	}
}

func TestModelDoesNotPush(t *testing.T) {
	root, base := seed(t, broken)
	bare := filepath.Join(root, "iris", "task-1.git")
	for _, reason := range []string{"invalid", "driver error", "cancel", "revoked before push", "bad base", "bad repo", "missing guard", "no change"} {
		t.Run(reason, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			var checks int
			f := Model{
				Git:         &gitea.Client{BaseURL: "file://" + root, Org: "iris"},
				Instruction: "直す",
				Current: func(context.Context) bool {
					checks++
					return reason != "revoked before push" || checks < 5
				},
				Driver: modelFunc(func(ctx context.Context, in harness.Input) (harness.Proposal, error) {
					if _, ok := ctx.Deadline(); !ok {
						t.Error("呼び出しに期限がない")
					}
					p := harness.Proposal{Files: []harness.Change{{Path: target, Content: fixed}}}
					switch reason {
					case "cancel":
						cancel()
					case "invalid":
						p.Files = append(p.Files, harness.Change{Path: ".github/workflows/x", Content: "x"})
					case "driver error":
						return p, errors.New("private driver output")
					case "no change":
						p.Files[0].Content = broken
					case "bad base", "bad repo", "missing guard":
						t.Error("不正な設定で起動した")
					}
					return p, nil
				}),
			}
			start, repo := base, "task-1"
			switch reason {
			case "bad base":
				start = "main"
			case "bad repo":
				repo = "../task-1"
			case "missing guard":
				f.Current = nil
			}
			sha, err := f.Fix(ctx, repo, start)
			if sha != "" || err == nil || strings.Contains(err.Error(), "private") {
				t.Fatal("不正な修正結果")
			}
			if reason == "revoked before push" && checks != 5 {
				t.Fatal("push 前の権限を再確認していない")
			}
			if reason == "cancel" && !errors.Is(err, context.Canceled) {
				t.Fatal("中断を検知していない")
			}
			if got := run(t, bare, "for-each-ref", "--format=%(refname)", "refs/heads"); got != "refs/heads/base" {
				t.Fatalf("想定外のブランチがある: %s", got)
			}
		})
	}
}
