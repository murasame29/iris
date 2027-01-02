package codexacp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json/v2"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/murasame29/iris/controlplane/internal/harness"
)

const grace = 200 * time.Millisecond

func (d Driver) run(ctx context.Context, root string, current harness.Guard, prompt string) ([]byte, error) {
	home, work := filepath.Join(root, "home"), filepath.Join(root, "work")
	for _, dir := range []string{home, work} {
		if err := os.Mkdir(dir, 0o700); err != nil {
			return nil, err
		}
	}
	config, err := json.Marshal(map[string]any{
		"model": d.Model, "sandbox_mode": "read-only", "web_search": "disabled",
		"features":  map[string]bool{"shell_tool": false, "shell_snapshot": false},
		"analytics": map[string]bool{"enabled": false}, "check_for_update_on_startup": false,
	})
	if err != nil {
		return nil, errConfig
	}
	cmd := exec.Command(d.Path, d.Args...)
	cmd.Dir = work
	cmd.Env = []string{
		"HOME=" + home, "TMPDIR=" + home,
		"PATH=/usr/local/bin:/usr/bin:/bin", "NO_BROWSER=1", "INITIAL_AGENT_MODE=read-only", "CODEX_CONFIG=" + string(config),
	}
	if d.APIKey != "" {
		cmd.Env = append(cmd.Env, "CODEX_API_KEY="+d.APIKey, `DEFAULT_AUTH_REQUEST={"methodId":"api-key"}`)
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	var stderr diagnostics
	cmd.Stderr = &stderr
	cmd.WaitDelay = grace
	if err := current.Check(ctx); err != nil {
		return nil, err
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	defer stdin.Close()
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	defer stdout.Close()
	if err := cmd.Start(); err != nil {
		return nil, err
	}

	// Wait までリーダーを回収せず、先に終了しても同じグループの子孫へ送る。
	stop := sync.OnceFunc(func() {
		pgid := -cmd.Process.Pid
		_ = syscall.Kill(pgid, syscall.SIGTERM)
		time.Sleep(grace)
		_ = syscall.Kill(pgid, syscall.SIGKILL)
		_ = stdin.Close()
	})
	interrupt := context.AfterFunc(ctx, func() {
		time.Sleep(50 * time.Millisecond) // session/cancel の送信を待つ上限
		stop()
		_ = stdout.Close()
	})
	limited := &io.LimitedReader{R: stdout, N: maxOutput + 1}
	c := client{stdin: stdin, stdout: bufio.NewReader(limited)}
	answer, err := c.exchange(ctx, current, work, d.Model, prompt)
	interrupt()
	stop()
	// 1 ターン専用。完了応答の後ろに別の要求や壊れた JSON があれば破棄する。
	if err == nil {
		timeout := time.AfterFunc(grace, func() { _ = stdout.Close() })
		if _, tail := c.stdout.ReadByte(); tail != io.EOF || limited.N == 0 {
			err = errResponse
		}
		timeout.Stop()
	}
	if waitErr := cmd.Wait(); waitErr != nil && err == nil {
		var status syscall.WaitStatus
		if exit, ok := waitErr.(*exec.ExitError); ok {
			status, _ = exit.Sys().(syscall.WaitStatus)
		}
		if status.Signal() != syscall.SIGTERM && status.Signal() != syscall.SIGKILL {
			err = errResponse
		}
	}
	stderr.log(d.Logger, d.APIKey)
	return answer, err
}

const maxLog = 16 << 10

type diagnostics struct{ buf bytes.Buffer }

// 途中で分割されたトークンをログに残さないよう、上限を超えたら全体を伏せる。
func (d *diagnostics) Write(p []byte) (int, error) {
	n := len(p)
	if d.buf.Len() <= maxLog {
		d.buf.Write(p[:min(n, maxLog+1-d.buf.Len())])
	}
	return n, nil
}

var sensitive = regexp.MustCompile(`(?i)bearer|authorization|password|passwd|secret|token|api[_ -]?key|private key|sk-|gh[pousr]_|github_pat_|glpat-|[a-z0-9._~+/=-]{20,}`)

func (d *diagnostics) log(logger *slog.Logger, key string) {
	if d.buf.Len() == 0 {
		return
	}
	if logger == nil {
		logger = slog.Default()
	}
	msg := "[truncated]"
	if d.buf.Len() <= maxLog {
		lines := strings.Split(strings.TrimSuffix(d.buf.String(), "\n"), "\n")
		for i, line := range lines {
			if key != "" && strings.Contains(line, key) || sensitive.MatchString(line) {
				lines[i] = "[redacted]"
			}
		}
		msg = strings.Join(lines, "\n")
	}
	logger.Warn("Codex ACP stderr", "output", msg)
}
