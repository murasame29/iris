package codexacp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/murasame29/iris/controlplane/internal/harness"
)

func allow(context.Context) bool { return true }

func setup(t *testing.T) (context.Context, string, string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	t.Cleanup(cancel)
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("before"), 0o600); err != nil {
		t.Fatal(err)
	}
	return ctx, dir, filepath.Join(t.TempDir(), "marker")
}

func read(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(name)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestRun(t *testing.T) {
	t.Setenv("IRIS_TEST_PARENT", "hidden")
	t.Setenv("OPENAI_API_KEY", "parent-test-only")
	t.Setenv("CODEX_API_KEY", "parent-test-only")
	ctx, dir, marker := setup(t)
	if err := harness.Run(ctx, dir, fake("ok", marker), "fix a.txt", allow); err != nil {
		t.Fatal(err)
	}
	if read(t, filepath.Join(dir, "a.txt")) != "after" {
		t.Fatal("提案が適用されなかった")
	}
	if _, err := os.Stat(read(t, marker+".home")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("HOME が残っている")
	}
}

type capture struct{ input harness.Input }

func (c *capture) Propose(_ context.Context, in harness.Input) (harness.Proposal, error) {
	c.input = in
	return harness.Proposal{}, errors.New("capture")
}

func input(t *testing.T, ctx context.Context, dir string) harness.Input {
	t.Helper()
	c := new(capture)
	_ = harness.Run(ctx, dir, c, "fix a.txt", allow)
	if c.input.Instruction == "" {
		t.Fatal("入力なし")
	}
	return c.input
}

func TestReject(t *testing.T) {
	for _, scenario := range []string{
		"fs/write_text_file", "fs/read_text_file", "terminal/create", "session/request_permission",
		"tool_call", "tool_call_update", "version", "mode", "model", "non-text", "changed-mode", "wrong-session",
		"invalid", "invalid-utf8", "trailing", "error", "duplicate-id", "wrong-id", "huge", "huge-answer", "incomplete",
		"duplicate", "unknown-member", "invalid-answer", "outside",
	} {
		t.Run(scenario, func(t *testing.T) {
			ctx, dir, marker := setup(t)
			p, err := fake(scenario, marker).Propose(ctx, input(t, ctx, dir))
			if err == nil || len(p.Files) != 0 || ctx.Err() != nil || strings.Contains(err.Error(), key) {
				t.Fatal("不正な応答を拒否できなかった")
			}
			want := "prompt"
			switch scenario {
			case "version":
				want = "version"
			case "mode", "model":
				want = "session"
			}
			if read(t, marker) != want || read(t, filepath.Join(dir, "a.txt")) != "before" {
				t.Fatal("停止段階または元のファイルが不正")
			}
		})
	}
}

func TestDenialReply(t *testing.T) {
	for _, method := range []string{"terminal/create", "fs/write_text_file", "fs/read_text_file", "session/request_permission"} {
		t.Run(method, func(t *testing.T) {
			var out bytes.Buffer
			request := `{"jsonrpc":"2.0","id":77,"method":"` + method + `","params":{}}` + "\n"
			c := client{stdin: &out, stdout: bufio.NewReader(strings.NewReader(request))}
			if c.receive(3, nil) == nil {
				t.Fatal("拒否後もターンを継続した")
			}
			var msg struct {
				JSONRPC string
				ID      int
				Error   *struct{ Code int }
				Result  *struct{ Outcome struct{ Outcome string } }
			}
			if json.Unmarshal(out.Bytes(), &msg) != nil || msg.JSONRPC != "2.0" || msg.ID != 77 {
				t.Fatal("不正な拒否応答")
			}
			if method == "session/request_permission" {
				if msg.Error != nil || msg.Result == nil || msg.Result.Outcome.Outcome != "cancelled" {
					t.Fatal("権限を拒否しなかった")
				}
			} else if msg.Result != nil || msg.Error == nil || msg.Error.Code != -32601 {
				t.Fatal("クライアント機能を拒否しなかった")
			}
		})
	}
}

func TestGuard(t *testing.T) {
	for stage, want := range map[string]string{"start": "", "prompt": "session", "response": "prompt", "grant": ""} {
		t.Run(stage, func(t *testing.T) {
			ctx, dir, marker := setup(t)
			in := input(t, ctx, dir)
			d := fake("ok", marker)
			switch stage {
			case "start":
				in.Current = nil
			case "grant":
				d = fake("log", marker)
				d.APIKey = key
			case "prompt", "response":
				in.Current = func(context.Context) bool {
					b, _ := os.ReadFile(marker)
					return string(b) != want
				}
			}
			if p, err := d.Propose(ctx, in); err == nil || len(p.Files) != 0 {
				t.Fatal("権限のない提案を取得した")
			}
			switch stage {
			case "start", "grant":
				if _, err := os.Stat(marker + ".home"); !errors.Is(err, os.ErrNotExist) {
					t.Fatal("起動を許可した")
				}
			case "prompt", "response":
				if read(t, marker) != want {
					t.Fatal("停止段階が不正")
				}
			}
		})
	}
}

func TestStderr(t *testing.T) {
	ctx, dir, marker := setup(t)
	var log bytes.Buffer
	d := fake("log", marker)
	d.APIKey, d.AllowModel = key, allow
	d.Logger = slog.New(slog.NewTextHandler(&log, nil))
	if err := harness.Run(ctx, dir, d, "fix a.txt", allow); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(log.String(), "diagnostic") {
		t.Fatal("診断ログがない")
	}
	for _, s := range []string{key, "fake-auth-value", "XXXX"} {
		if strings.Contains(log.String(), s) {
			t.Fatal("認証情報をログに出力した")
		}
	}
}

func TestStderrOverflow(t *testing.T) {
	ctx, dir, marker := setup(t)
	var log bytes.Buffer
	d := fake("log-overflow", marker)
	d.Logger = slog.New(slog.NewTextHandler(&log, nil))
	if err := harness.Run(ctx, dir, d, "fix a.txt", allow); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(log.String(), "[truncated]") || strings.Contains(log.String(), "partial-value") {
		t.Fatal("上限超過時に標準エラーを破棄しなかった")
	}
}

func TestStopProcessGroup(t *testing.T) {
	for _, scenario := range []string{"stuck", "deadline"} {
		t.Run(scenario, func(t *testing.T) {
			ctx, dir, marker := setup(t)
			in := input(t, ctx, dir)
			timeout, want := 6*time.Second, context.Canceled
			if scenario == "deadline" {
				timeout, want = 1500*time.Millisecond, context.DeadlineExceeded
			}
			ctx, cancel := context.WithTimeout(ctx, timeout)
			defer cancel()
			done := make(chan error, 1)
			go func() {
				_, err := fake(scenario, marker).Propose(ctx, in)
				done <- err
			}()
			var pid int
			for pid == 0 && ctx.Err() == nil {
				b, _ := os.ReadFile(marker + ".pid")
				pid, _ = strconv.Atoi(string(b))
				time.Sleep(5 * time.Millisecond)
			}
			if pid <= 0 {
				t.Fatal("停止試験の準備ができなかった")
			}
			if scenario == "stuck" {
				cancel()
			}
			select {
			case err := <-done:
				if !errors.Is(err, want) {
					t.Fatalf("停止エラー %v", err)
				}
			case <-time.After(4 * time.Second):
				t.Fatal("SIGTERM を無視したプロセスを停止できなかった")
			}
			if !errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) {
				t.Fatal("子プロセスが残っている")
			}
			if read(t, marker+".cancel") != "received" {
				t.Fatal("session/cancel が届かなかった")
			}
			if scenario == "stuck" && read(t, marker+".child") != "terminated" {
				t.Fatal("孫プロセスに SIGTERM が届かなかった")
			}
		})
	}
}
