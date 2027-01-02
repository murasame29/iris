package codexacp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"io"
	"strconv"
	"strings"

	"github.com/murasame29/iris/controlplane/internal/harness"
)

const (
	maxOutput = 512 << 10
	maxAnswer = 256 << 10
)

type client struct {
	stdin   io.Writer
	stdout  *bufio.Reader
	session string
	answer  bytes.Buffer
}

// ACP v1 の stdio は改行区切り。セッション内では同時に 1 件しか要求しない。
func (c *client) exchange(ctx context.Context, current harness.Guard, work, model, prompt string) ([]byte, error) {
	var init struct {
		Version      int                       `json:"protocolVersion"`
		Capabilities map[string]jsontext.Value `json:"agentCapabilities"`
	}
	if err := c.call(1, "initialize", map[string]any{"protocolVersion": 1, "clientCapabilities": struct{}{}}, &init); err != nil {
		return nil, err
	}
	if init.Version != 1 || init.Capabilities == nil {
		return nil, errResponse
	}

	var session struct {
		ID    string `json:"sessionId"`
		Modes struct {
			Current string `json:"currentModeId"`
		} `json:"modes"`
		Models struct {
			Current string `json:"currentModelId"`
		} `json:"models"`
	}
	if err := c.call(2, "session/new", map[string]any{"cwd": work, "mcpServers": []any{}}, &session); err != nil {
		return nil, err
	}
	selected, _, _ := strings.Cut(session.Models.Current, "[")
	if strings.TrimSpace(session.ID) == "" || session.Modes.Current != "read-only" || selected != model {
		return nil, errResponse
	}
	c.session = session.ID
	if err := current.Check(ctx); err != nil {
		return nil, err
	}
	params := map[string]any{"sessionId": session.ID, "prompt": []map[string]string{{"type": "text", "text": prompt}}}
	if err := c.send(map[string]any{"jsonrpc": "2.0", "id": 3, "method": "session/prompt", "params": params}); err != nil {
		return nil, err
	}
	// 応答待ちの間だけキャンセルを通知する。相手が読まなくてもプロセス停止は独立に進む。
	stop := context.AfterFunc(ctx, func() {
		_ = c.send(map[string]any{"jsonrpc": "2.0", "method": "session/cancel", "params": map[string]string{"sessionId": session.ID}})
	})
	defer stop()
	var result struct {
		Reason string `json:"stopReason"`
	}
	if err := c.receive(3, &result); err != nil {
		return nil, err
	}
	if result.Reason != "end_turn" {
		return nil, errResponse
	}
	return c.answer.Bytes(), nil
}

func (c *client) send(message any) error {
	b, err := json.Marshal(message)
	if err != nil {
		return err
	}
	_, err = c.stdin.Write(append(b, '\n'))
	return err
}

func (c *client) call(id int, method string, params, result any) error {
	if err := c.send(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params}); err != nil {
		return err
	}
	return c.receive(id, result)
}

type message struct {
	Version string         `json:"jsonrpc"`
	ID      jsontext.Value `json:"id"`
	Method  jsontext.Value `json:"method"`
	Params  jsontext.Value `json:"params"`
	Result  jsontext.Value `json:"result"`
	Error   jsontext.Value `json:"error"`
}

func (c *client) receive(id int, result any) error {
	for {
		line, err := c.stdout.ReadBytes('\n')
		if err != nil {
			return errResponse
		}
		var m message
		if json.Unmarshal(line, &m) != nil || m.Version != "2.0" || m.Error != nil {
			return errResponse
		}
		if m.Method == nil {
			if string(m.ID) != strconv.Itoa(id) || m.Params != nil || m.Result.Kind() != '{' || json.Unmarshal(m.Result, result) != nil {
				return errResponse
			}
			return nil
		}
		var method string
		if json.Unmarshal(m.Method, &method) != nil || method == "" || m.Result != nil {
			return errResponse
		}
		if m.ID != nil {
			c.reject(method, m.ID)
			return errResponse
		}
		if method == "auth/status_update" {
			continue
		}
		if method != "session/update" || c.session == "" || !c.update(m.Params) {
			return errResponse
		}
	}
}

// fs・terminal を含む全要求を拒否し、同じターンの提案も採用しない。
func (c *client) reject(method string, id jsontext.Value) {
	if id.Kind() != '"' && id.Kind() != '0' {
		return
	}
	reply := map[string]any{"jsonrpc": "2.0", "id": id}
	if method == "session/request_permission" {
		reply["result"] = map[string]any{"outcome": map[string]string{"outcome": "cancelled"}}
	} else {
		reply["error"] = map[string]any{"code": -32601, "message": "Method not found"}
	}
	_ = c.send(reply)
}

func (c *client) update(params jsontext.Value) bool {
	var p struct {
		ID     string `json:"sessionId"`
		Update struct {
			Kind    string `json:"sessionUpdate"`
			Mode    string `json:"currentModeId"`
			Content struct {
				Type string  `json:"type"`
				Text *string `json:"text"`
			} `json:"content"`
		} `json:"update"`
	}
	if json.Unmarshal(params, &p) != nil || p.ID != c.session {
		return false
	}
	u := p.Update
	switch u.Kind {
	case "agent_message_chunk":
		if u.Content.Type != "text" || u.Content.Text == nil || len(*u.Content.Text) > maxAnswer-c.answer.Len() {
			return false
		}
		c.answer.WriteString(*u.Content.Text)
		return true
	case "current_mode_update":
		return u.Mode == "read-only"
	case "agent_thought_chunk", "user_message_chunk", "available_commands_update", "session_info_update", "usage_update", "plan":
		return true
	default:
		return false
	}
}
