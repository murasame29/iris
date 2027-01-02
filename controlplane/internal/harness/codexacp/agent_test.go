package codexacp

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

const (
	model    = "iris-test-model"
	key      = "test-only-key"
	proposal = `{"files":[{"path":"a.txt","content":"after"}]}`
)

func fake(scenario, marker string) Driver {
	return Driver{
		Path: os.Args[0], Args: []string{"--iris-fake-agent", scenario, marker},
		Model: model,
	}
}

// 試験バイナリを ACP の相手として再起動する。失敗時に標準出力へ試験ログを混ぜない。
func TestMain(m *testing.M) {
	if len(os.Args) != 4 || os.Args[1] != "--iris-fake-agent" {
		os.Exit(m.Run())
	}
	scenario, marker := os.Args[2], os.Args[3]
	if scenario == "child" {
		term := make(chan os.Signal, 1)
		signal.Notify(term, syscall.SIGTERM)
		mark(marker+".child", "ready")
		select {
		case <-term:
			mark(marker+".child", "terminated")
		case <-time.After(8 * time.Second):
		}
		os.Exit(0)
	}
	home := os.Getenv("HOME")
	entries, err := os.ReadDir(home)
	cwd, _ := os.Getwd()
	if err != nil || len(entries) != 0 || home == cwd || !filepath.IsAbs(home) ||
		os.Getenv("IRIS_TEST_PARENT") != "" || os.Getenv("OPENAI_API_KEY") != "" ||
		os.Getenv("INITIAL_AGENT_MODE") != "read-only" || syscall.Getpgrp() != os.Getpid() {
		os.Exit(2)
	}
	if scenario == "log" {
		if os.Getenv("CODEX_API_KEY") != key || os.Getenv("DEFAULT_AUTH_REQUEST") != `{"methodId":"api-key"}` {
			os.Exit(3)
		}
		fmt.Fprintln(os.Stderr, "diagnostic")
		fmt.Fprint(os.Stderr, "test-only-")
		fmt.Fprintln(os.Stderr, "key")
		fmt.Fprintln(os.Stderr, "Bearer fake-auth-value")
		fmt.Fprintln(os.Stderr, "sk-"+strings.Repeat("X", 32))
	} else if os.Getenv("CODEX_API_KEY") != "" {
		os.Exit(4)
	}
	var config struct {
		Sandbox  string          `json:"sandbox_mode"`
		Model    string          `json:"model"`
		Features map[string]bool `json:"features"`
	}
	if json.Unmarshal([]byte(os.Getenv("CODEX_CONFIG")), &config) != nil || config.Sandbox != "read-only" || config.Model != model {
		os.Exit(12)
	}
	if shell, ok := config.Features["shell_tool"]; !ok || shell {
		os.Exit(13)
	}
	mark(marker+".home", home)

	dec := json.NewDecoder(os.Stdin)
	receive := func(id int, method string) map[string]any {
		var r struct {
			JSONRPC string
			ID      int
			Method  string
			Params  map[string]any
		}
		if dec.Decode(&r) != nil || r.JSONRPC != "2.0" || r.ID != id || r.Method != method {
			os.Exit(5)
		}
		return r.Params
	}
	init := receive(1, "initialize")
	if init["protocolVersion"] != float64(1) || len(init["clientCapabilities"].(map[string]any)) != 0 {
		os.Exit(6)
	}
	if scenario == "version" {
		mark(marker, "version")
		fmt.Println(`{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":2,"agentCapabilities":{}}}`)
	} else {
		fmt.Println(`{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{}}}`)
	}
	session := receive(2, "session/new")
	if session["cwd"] != cwd || len(session["mcpServers"].([]any)) != 0 {
		os.Exit(7)
	}
	mode, selected := "read-only", model
	if scenario == "mode" {
		mode = "agent"
	}
	if scenario == "model" {
		selected = "unexpected"
	}
	mark(marker, "session")
	fmt.Printf(`{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s","modes":{"currentModeId":%q},"models":{"currentModelId":%q}}}`+"\n", mode, selected)
	req := receive(3, "session/prompt")
	prompt := req["prompt"].([]any)
	block := prompt[0].(map[string]any)
	if req["sessionId"] != "s" || len(prompt) != 1 || block["type"] != "text" ||
		!strings.Contains(block["text"].(string), `{"files":{"a.txt":"before"},"instruction":"fix a.txt"}`) {
		os.Exit(8)
	}
	mark(marker, "prompt")
	send := func(text string) {
		b, _ := json.Marshal(text)
		fmt.Printf(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":%s}}}}`+"\n", b)
	}
	body := proposal
	switch scenario {
	case "stuck", "deadline":
		signal.Ignore(syscall.SIGTERM)
		if scenario == "stuck" {
			child := fake("child", marker)
			cmd := exec.Command(child.Path, child.Args...)
			if cmd.Start() != nil {
				os.Exit(9)
			}
			go cmd.Wait()
			for {
				if _, err := os.Stat(marker + ".child"); err == nil {
					break
				}
				time.Sleep(time.Millisecond)
			}
		}
		mark(marker+".pid", strconv.Itoa(os.Getpid()))
		var notification struct {
			JSONRPC string
			ID      json.RawMessage
			Method  string
			Params  struct{ SessionID string }
		}
		if dec.Decode(&notification) == nil && notification.JSONRPC == "2.0" && notification.ID == nil &&
			notification.Method == "session/cancel" && notification.Params.SessionID == "s" {
			mark(marker+".cancel", "received")
		}
		time.Sleep(10 * time.Second)
		os.Exit(10)
	case "fs/write_text_file", "fs/read_text_file", "terminal/create", "session/request_permission":
		fmt.Printf(`{"jsonrpc":"2.0","id":"r","method":%q,"params":{"sessionId":"s"}}`+"\n", scenario)
	case "tool_call", "tool_call_update":
		fmt.Printf(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":%q}}}`+"\n", scenario)
	case "non-text":
		fmt.Println(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"image"}}}}`)
	case "changed-mode":
		fmt.Println(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":"current_mode_update","currentModeId":"agent"}}}`)
	case "wrong-session":
		fmt.Println(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"other","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":" "}}}}`)
	case "invalid":
		fmt.Println("{")
	case "wrong-id":
		fmt.Println(`{"jsonrpc":"2.0","id":5,"result":{}}`)
	case "error":
		fmt.Println(`{"jsonrpc":"2.0","id":3,"error":{"code":-32603,"message":"test-only-key"}}`)
	case "log-overflow":
		fmt.Fprintln(os.Stderr, "partial-value"+strings.Repeat(" ", 64<<10))
	case "huge":
		fmt.Print(strings.Repeat(" ", 600<<10))
	case "huge-answer":
		send(strings.Repeat(" ", 140<<10))
		send(strings.Repeat(" ", 140<<10))
	case "unknown-member":
		body = `{"extra":true,` + proposal[1:]
	case "duplicate":
		body = `{"files":[],` + proposal[1:]
	case "outside":
		body = strings.Replace(proposal, "a.txt", "../a.txt", 1)
	case "invalid-answer":
		body = proposal + "{}"
	}
	fmt.Println(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"ignored"}}}}`)
	send(body[:5])
	send(body[5:])
	reason := "end_turn"
	if scenario == "incomplete" {
		reason = "max_tokens"
	}
	end := fmt.Sprintf(`{"jsonrpc":"2.0","id":3,"result":{"stopReason":%q}}`, reason)
	switch scenario {
	case "trailing":
		end += "\n{"
	case "invalid-utf8":
		end = strings.Replace(end, `"stopReason"`, "\"note\":\"\xff\",\"stopReason\"", 1)
	case "duplicate-id":
		end = strings.Replace(end, `"id":3`, `"id":3,"id":3`, 1)
	}
	fmt.Println(end)
	os.Exit(0)
}

func mark(path, value string) {
	if os.WriteFile(path, []byte(value), 0o600) != nil {
		os.Exit(11)
	}
}
