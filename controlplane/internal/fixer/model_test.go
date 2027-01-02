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

func TestModelPrepareAndPushSeparateRuns(t *testing.T) {
	root, base := seed(t, broken+"\n")
	bare := filepath.Join(root, "iris", "task-1.git")
	tmp := t.TempDir()
	t.Setenv("TMPDIR", tmp)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	for _, tc := range []struct{ ref, content string }{
		{"iris/r1/repair-1", fixed},
		{"iris/r2/repair-1", "return b + a;"},
	} {
		t.Run(tc.ref, func(t *testing.T) {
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
				return harness.Proposal{Files: []harness.Change{{Path: target, Content: tc.content + "\n"}}}, nil
			})
			var f Fixer = &Model{
				Git:    &gitea.Client{BaseURL: "file://" + root, Org: "iris"},
				Driver: driver, Instruction: "加算を直す", Current: func(context.Context) bool { return true },
			}
			before := run(t, bare, "show-ref")
			cand, err := f.Prepare(ctx, Request{Repo: "task-1", BaseSHA: base, Ref: tc.ref})
			if err != nil {
				t.Fatal(err)
			}
			defer cand.Close()
			sha := cand.SHA()
			if run(t, bare, "show-ref") != before || run(t, cand.Dir(), "rev-parse", "HEAD") != sha ||
				run(t, cand.Dir(), "show", sha+":"+target) != tc.content {
				t.Fatal("Prepare が手元だけに修正コミットを作っていない")
			}
			if err := cand.Push(ctx); err != nil {
				t.Fatal(err)
			}
			if run(t, bare, "rev-parse", "refs/heads/"+tc.ref) != sha || run(t, bare, "rev-parse", sha+"^") != base ||
				run(t, bare, "diff", "--name-only", base, sha) != target {
				t.Fatal("検査した修正コミットが指定の ref に反映されていない")
			}
		})
	}
	if run(t, bare, "show", "iris/r1/repair-1:"+target) != fixed {
		t.Fatal("前の Run の修正が上書きされた")
	}
	if files, err := os.ReadDir(tmp); err != nil || len(files) != 0 {
		t.Fatal("checkout の一時領域が残った")
	}
}

func TestModelDoesNotPush(t *testing.T) {
	root, base := seed(t, broken)
	bare := filepath.Join(root, "iris", "task-1.git")
	before := run(t, bare, "show-ref")
	for _, reason := range []string{"invalid", "driver error", "cancel", "bad base", "bad repo", "bad ref", "missing guard", "no change"} {
		t.Run(reason, func(t *testing.T) {
			tmp := t.TempDir()
			t.Setenv("TMPDIR", tmp)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			f := Model{
				Git:         &gitea.Client{BaseURL: "file://" + root, Org: "iris"},
				Instruction: "直す",
				Current:     func(context.Context) bool { return true },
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
					case "bad base", "bad repo", "bad ref", "missing guard":
						t.Error("不正な設定で起動した")
					}
					return p, nil
				}),
			}
			req := Request{Repo: "task-1", BaseSHA: base, Ref: "iris/r1/repair-1"}
			switch reason {
			case "bad base":
				req.BaseSHA = "main"
			case "bad repo":
				req.Repo = "../task-1"
			case "bad ref":
				req.Ref = "iris/../main"
			case "missing guard":
				f.Current = nil
			}
			cand, err := f.Prepare(ctx, req)
			if cand != nil || err == nil || strings.Contains(err.Error(), "private") {
				t.Fatal("不正な修正結果")
			}
			if files, err := os.ReadDir(tmp); err != nil || len(files) != 0 {
				t.Fatal("失敗時に一時領域が残った")
			}
			if reason == "cancel" && !errors.Is(err, context.Canceled) {
				t.Fatal("中断を検知していない")
			}
			if run(t, bare, "show-ref") != before {
				t.Fatal("失敗時にリモートが変わった")
			}
		})
	}
}

func TestModelRejectsPreparedCandidate(t *testing.T) {
	root, base := seed(t, broken)
	bare := filepath.Join(root, "iris", "task-1.git")
	before := run(t, bare, "show-ref")
	for _, reason := range []string{"rejected", "revoked", "changed HEAD", "canceled"} {
		t.Run(reason, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			allowed := true
			f := Model{
				Git:         &gitea.Client{BaseURL: "file://" + root, Org: "iris"},
				Instruction: "直す", Current: func(context.Context) bool { return allowed },
				Driver: modelFunc(func(context.Context, harness.Input) (harness.Proposal, error) {
					return harness.Proposal{Files: []harness.Change{{Path: target, Content: fixed}}}, nil
				}),
			}
			cand, err := f.Prepare(ctx, Request{Repo: "task-1", BaseSHA: base, Ref: "iris/r1/repair-1"})
			if err != nil {
				t.Fatal(err)
			}
			switch reason {
			case "revoked":
				allowed = false
			case "changed HEAD":
				run(t, cand.Dir(), "checkout", "--detach", base)
			case "canceled":
				cancel()
			}
			if reason != "rejected" && cand.Push(ctx) == nil {
				t.Error("無効になった候補を push した")
			}
			if err := cand.Close(); err != nil {
				t.Fatal(err)
			}
			if run(t, bare, "show-ref") != before {
				t.Fatal("拒否した候補がリモートを変更した")
			}
		})
	}
}
