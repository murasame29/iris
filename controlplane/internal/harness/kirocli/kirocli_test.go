package kirocli

import (
	"bufio"
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/murasame29/iris/controlplane/internal/harness"
)

// 偽 ACP エージェント。テストバイナリ自身を "--fake-acp <mode> [arg]" で起動する。
func TestMain(m *testing.M) {
	for i, a := range os.Args {
		if a == "--fake-acp" && i+1 < len(os.Args) {
			fakeAgent(os.Args[i+1], os.Args[i+2:])
			os.Exit(0)
		}
	}
	os.Exit(m.Run())
}

type rpc = map[string]any

func fakeAgent(mode string, extra []string) {
	in := bufio.NewReaderSize(os.Stdin, 1<<20)
	out := os.Stdout
	write := func(v any) {
		b, _ := json.Marshal(v)
		out.Write(append(b, '\n'))
	}
	read := func() rpc {
		line, err := in.ReadBytes('\n')
		if err != nil {
			os.Exit(0)
		}
		var m rpc
		_ = json.Unmarshal(line, &m)
		return m
	}
	if mode == "marker" {
		_ = os.WriteFile(extra[0], nil, 0o600)
		return
	}
	if mode == "sleep" {
		time.Sleep(time.Minute)
		return
	}
	req := read()
	if mode == "badjson" {
		out.WriteString("not json\n")
		return
	}
	if mode == "huge" {
		out.WriteString(strings.Repeat("x", 2<<20))
		return
	}
	if mode == "hang" {
		time.Sleep(time.Minute)
		return
	}
	write(rpc{"jsonrpc": "2.0", "id": req["id"], "result": rpc{"protocolVersion": 1}})
	if mode == "exit" {
		os.Exit(3)
	}
	req = read()
	cwd := req["params"].(rpc)["cwd"].(string)
	write(rpc{"jsonrpc": "2.0", "id": req["id"], "result": rpc{"sessionId": "s1", "modes": rpc{"currentModeId": agentName}}})
	req = read() // session/prompt
	if mode == "spawn" {
		c := exec.Command(os.Args[0], "--fake-acp", "sleep")
		_ = c.Start()
		_ = os.WriteFile(extra[0], []byte(strconv.Itoa(c.Process.Pid)), 0o600)
		time.Sleep(time.Minute)
		return
	}
	chunk := func(text string) {
		write(rpc{"jsonrpc": "2.0", "method": "session/update", "params": rpc{
			"sessionId": "s1", "update": rpc{"sessionUpdate": "agent_message_chunk", "content": rpc{"type": "text", "text": text}}}})
	}
	ask := func(id int, method string, params rpc) rpc {
		write(rpc{"jsonrpc": "2.0", "id": id, "method": method, "params": params})
		return read()
	}
	answer := `{"files":[{"path":"a.txt","content":"new"}]}`
	switch mode {
	case "write":
		ask(10, "fs/write_text_file", rpc{"sessionId": "s1", "path": filepath.Join(cwd, "a.txt"), "content": "x"})
	case "terminal":
		ask(10, "terminal/create", rpc{"sessionId": "s1", "command": "id"})
	case "permission":
		ask(10, "session/request_permission", rpc{"sessionId": "s1", "toolCall": rpc{"toolCallId": "t1"}, "options": []any{}})
	case "tool":
		write(rpc{"jsonrpc": "2.0", "method": "session/update", "params": rpc{
			"sessionId": "s1", "update": rpc{"sessionUpdate": "tool_call", "toolCallId": "t1"}}})
		time.Sleep(time.Second)
	case "read":
		if r := ask(10, "fs/read_text_file", rpc{"sessionId": "s1", "path": "/etc/hostname"}); r["error"] == nil {
			answer = "leaked"
		}
		if r := ask(11, "fs/read_text_file", rpc{"sessionId": "s1", "path": filepath.Join(cwd, "..", "home")}); r["error"] == nil {
			answer = "leaked"
		}
		r := ask(12, "fs/read_text_file", rpc{"sessionId": "s1", "path": filepath.Join(cwd, "a.txt")})
		res, _ := r["result"].(rpc)
		if res == nil || res["content"] != "old" {
			answer = "unreadable"
		}
	case "env":
		b, _ := json.Marshal(rpc{"files": []rpc{{"path": "a.txt", "content": strings.Join(os.Environ(), ",")}}})
		answer = string(b)
	case "badproposal":
		answer = `{"files":[{"path":"a.txt","content":"new"}]} trailing`
	case "unknown":
		answer = `{"files":[{"path":"a.txt","content":"new"}],"extra":1}`
	case "outside":
		answer = `{"files":[{"path":"other.txt","content":"new"}]}`
	case "bigchunk":
		chunk(strings.Repeat("x", 100<<10))
	}
	chunk(answer)
	write(rpc{"jsonrpc": "2.0", "id": req["id"], "result": rpc{"stopReason": "end_turn"}})
	// 応答後も親が終了を待つことを確認するため stdin が閉じるまで待つ。
	_, _ = in.ReadBytes('\n')
}

type capture struct {
	k   Kiro
	err error
}

func (c *capture) Propose(ctx context.Context, in harness.Input) (harness.Proposal, error) {
	p, err := c.k.Propose(ctx, in)
	c.err = err
	return p, err
}

func run(t *testing.T, mode string, extra ...string) (string, error) {
	t.Helper()
	dir, _, err := runCapture(t, mode, extra...)
	return dir, err
}

func runCapture(t *testing.T, mode string, extra ...string) (string, error, error) {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	k := Kiro{Path: exe, Args: append([]string{"--fake-acp", mode}, extra...), AllowIncludedCredits: true}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	c := &capture{k: k}
	err = harness.Run(ctx, dir, c, "a.txt を修正", func(context.Context) bool { return true })
	return dir, c.err, err
}

func content(t *testing.T, dir string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, "a.txt"))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestKiro_Propose正常系(t *testing.T) {
	for _, mode := range []string{"ok", "read"} {
		dir, err := run(t, mode)
		if err != nil || content(t, dir) != "new" {
			t.Fatalf("%s: err=%v content=%q", mode, err, content(t, dir))
		}
	}
}

func TestKiro_Propose拒否(t *testing.T) {
	for _, mode := range []string{"write", "terminal", "permission", "tool"} {
		dir, driverErr, err := runCapture(t, mode)
		if !errors.Is(driverErr, ErrDenied) {
			t.Errorf("%s: driver err=%v", mode, driverErr)
		}
		if err == nil || content(t, dir) != "old" {
			t.Errorf("%s: 拒否後にファイルが変わった", mode)
		}
	}
}

func TestKiro_失敗系(t *testing.T) {
	for _, mode := range []string{"badjson", "huge", "exit", "badproposal", "unknown", "outside", "bigchunk"} {
		dir, err := run(t, mode)
		if err == nil || content(t, dir) != "old" {
			t.Errorf("%s: err=%v content=%q", mode, err, content(t, dir))
		}
	}
}

func TestKiro_環境変数を引き継がない(t *testing.T) {
	t.Setenv("IRIS_TEST_SECRET", "9.9.9-test")
	t.Setenv("AWS_PROFILE", "9.9.9-test")
	dir, err := run(t, "env")
	if err != nil {
		t.Fatal(err)
	}
	got := content(t, dir)
	if strings.Contains(got, "9.9.9-test") || strings.Contains(got, os.Getenv("HOME")+",") {
		t.Fatalf("環境変数が漏れた: %q", got)
	}
	if !strings.Contains(got, "HOME=") || !strings.Contains(got, "/iris-kiro-") {
		t.Fatalf("HOME が一時ディレクトリでない: %q", got)
	}
}

func TestKiro_クレジットの明示許可がないと起動しない(t *testing.T) {
	exe, _ := os.Executable()
	marker := filepath.Join(t.TempDir(), "started")
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	k := Kiro{Path: exe, Args: []string{"--fake-acp", "marker", marker}}
	_, err := k.Propose(t.Context(), harness.Input{})
	if !errors.Is(err, ErrCreditsNotAllowed) {
		t.Fatalf("err=%v", err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	err = harness.Run(ctx, dir, k, "a.txt を修正", func(context.Context) bool { return true })
	if err == nil {
		t.Fatal("起動した")
	}
	if _, statErr := os.Stat(marker); statErr == nil {
		t.Fatal("プロセスが起動した")
	}
	// 許可すると同じ条件で起動する。
	k.AllowIncludedCredits = true
	_ = harness.Run(ctx, dir, k, "a.txt を修正", func(context.Context) bool { return true })
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if _, statErr := os.Stat(marker); statErr == nil {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("許可後も起動しない")
}

func TestKiro_残量確認の失敗では送信しない(t *testing.T) {
	exe, _ := os.Executable()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	k := Kiro{Path: exe, Args: []string{"--fake-acp", "ok"}, AllowIncludedCredits: true,
		CheckCredits: func(context.Context) error { return errors.New("no credits") }}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if err := harness.Run(ctx, dir, k, "a.txt を修正", func(context.Context) bool { return true }); err == nil || content(t, dir) != "old" {
		t.Fatalf("err=%v", err)
	}
}

func TestKiro_期限切れ(t *testing.T) {
	exe, _ := os.Executable()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	k := Kiro{Path: exe, Args: []string{"--fake-acp", "hang"}, AllowIncludedCredits: true}
	ctx, cancel := context.WithTimeout(t.Context(), 500*time.Millisecond)
	defer cancel()
	start := time.Now()
	err := harness.Run(ctx, dir, k, "a.txt を修正", func(context.Context) bool { return true })
	if !errors.Is(err, context.DeadlineExceeded) || time.Since(start) > 5*time.Second {
		t.Fatalf("err=%v elapsed=%v", err, time.Since(start))
	}
}

func alive(pid int) bool {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return false
	}
	s := string(b)
	return s[strings.LastIndex(s, ")")+2] != 'Z'
}

func TestKiro_キャンセルで孫プロセスごと停止する(t *testing.T) {
	exe, _ := os.Executable()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	pidFile := filepath.Join(t.TempDir(), "pid")
	k := Kiro{Path: exe, Args: []string{"--fake-acp", "spawn", pidFile}, AllowIncludedCredits: true}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	errc := make(chan error, 1)
	go func() {
		errc <- harness.Run(ctx, dir, k, "a.txt を修正", func(context.Context) bool { return true })
	}()
	var pid int
	for range 500 {
		if b, err := os.ReadFile(pidFile); err == nil && len(b) > 0 {
			pid, _ = strconv.Atoi(string(b))
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if pid == 0 || !alive(pid) {
		t.Fatal("孫プロセスが起動していない")
	}
	cancel()
	select {
	case err := <-errc:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err=%v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("キャンセル後も戻らない")
	}
	for range 100 {
		if !alive(pid) {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	_ = syscall.Kill(pid, syscall.SIGKILL)
	t.Fatal("孫プロセスが残った")
}
