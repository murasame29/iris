package harness

import (
	"context"
	"encoding/json/v2"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const (
	modelTag = `{"name":"` + ollamaModel + `","digest":"` + ollamaDigest + `"}`
	tagsJSON = `{"models":[` + modelTag + `]}`
	answer   = `{"files":[{"path":"a","content":"new"}]}`
)

func chatJSON(content string) string {
	encoded, _ := json.Marshal(content)
	return `{"model":"` + ollamaModel + `","done":true,"done_reason":"stop","message":{"role":"assistant","content":` + string(encoded) + `}}`
}

func server(t *testing.T, handler http.HandlerFunc) Ollama {
	t.Helper()
	s := httptest.NewServer(handler)
	t.Cleanup(s.Close)
	return Ollama{BaseURL: s.URL}
}

func testInput() Input {
	return Input{Instruction: "fix", files: map[string]string{"a": "old"}, Current: allow}
}

func TestOllamaChat(t *testing.T) {
	const instruction = "note.mdを修正"
	readme := strings.Repeat("x", 15221)
	dir := workspace(t, map[string]string{
		"note.md": "old", "README.md": readme, ".git/config": "hidden", ".env": "hidden",
	})
	var calls atomic.Int32
	o := server(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" {
			t.Error("認証情報を送った")
		}
		switch calls.Add(1) {
		case 1:
			if r.Method != "GET" || r.URL.RequestURI() != "/api/tags" {
				t.Error("モデル照会が不正")
			}
			io.WriteString(w, tagsJSON)
		case 2:
			var body struct {
				Model    string              `json:"model"`
				Stream   *bool               `json:"stream"`
				Format   string              `json:"format"`
				Messages []map[string]string `json:"messages"`
			}
			data, err := io.ReadAll(r.Body)
			if r.Method != "POST" || r.URL.RequestURI() != "/api/chat" || r.Header.Get("Content-Type") != "application/json" ||
				err != nil || json.Unmarshal(data, &body) != nil || body.Model != ollamaModel ||
				body.Stream == nil || *body.Stream || body.Format != "json" || len(body.Messages) != 2 ||
				body.Messages[0]["role"] != "system" || body.Messages[1]["role"] != "user" {
				t.Error("非ストリームの chat 要求が不正")
				return
			}
			var dataIn struct {
				Instruction string            `json:"instruction"`
				Files       map[string]string `json:"files"`
			}
			if json.Unmarshal([]byte(body.Messages[1]["content"]), &dataIn) != nil || dataIn.Instruction != instruction ||
				len(dataIn.Files) != 1 || dataIn.Files["note.md"] != "old" {
				t.Error("モデルに渡す本文が不正")
			}
			reply := chatJSON(`{"files":[{"path":"note.md","content":"new"}]}`)
			io.WriteString(w, reply+strings.Repeat(" ", maxResponse-len(reply)))
		default:
			t.Error("余分なリクエスト")
		}
	})
	if err := Run(deadline(t), dir, o, instruction, allow); err != nil {
		t.Fatal(err)
	}
	checkFile(t, dir, "note.md", "new")
	checkFile(t, dir, "README.md", readme)
}

func TestOllamaRejectsInvalidResponses(t *testing.T) {
	reply := chatJSON(answer)
	for name, body := range map[string]string{
		"malformed":        "{",
		"trailing":         reply + "{}",
		"non utf8":         strings.Replace(reply, "new", "\xff", 1),
		"duplicate key":    strings.Replace(reply, `"done":true`, `"done":false,"done":true`, 1),
		"wrong model":      strings.Replace(reply, ollamaModel, "other", 1),
		"incomplete":       strings.Replace(reply, "true", "false", 1),
		"truncated":        strings.Replace(reply, "stop", "length", 1),
		"wrong role":       strings.Replace(reply, "assistant", "user", 1),
		"error":            strings.Replace(reply, `"done"`, `"error":"hidden","done"`, 1),
		"tools":            strings.Replace(reply, `"role"`, `"tool_calls":[],"role"`, 1),
		"oversize":         reply + strings.Repeat(" ", maxResponse-len(reply)+1),
		"no JSON":          chatJSON("Here is a fix: " + answer),
		"extra JSON":       chatJSON(answer + answer),
		"unknown field":    chatJSON(strings.Replace(answer, `"path"`, `"command":"x","path"`, 1)),
		"nested duplicate": chatJSON(strings.Replace(answer, `"path"`, `"path":"b","path"`, 1)),
		"wrong case":       chatJSON(strings.Replace(answer, "files", "Files", 1)),
		"surrogate":        chatJSON(strings.Replace(answer, "new", `\ud800`, 1)),
		"missing content":  chatJSON(`{"files":[{"path":"a"}]}`),
		"null":             chatJSON(`{"files":[{"path":"a","content":null}]}`),
		"wrong type":       chatJSON(`{"files":[{"path":"a","content":2}]}`),
		"not listed":       chatJSON(`{"files":[{"path":"b","content":"text"}]}`),
	} {
		t.Run(name, func(t *testing.T) {
			o := server(t, func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/api/tags" {
					io.WriteString(w, tagsJSON)
					return
				}
				io.WriteString(w, body)
			})
			if p, err := o.Propose(deadline(t), testInput()); !errors.Is(err, errOllama) || len(p.Files) != 0 {
				t.Fatalf("不正な応答を拒否できなかった: %v", err)
			}
		})
	}
}

func TestOllamaStopsBeforeChat(t *testing.T) {
	for name, tags := range map[string]string{
		"missing":   `{"models":[]}`,
		"duplicate": `{"models":[` + modelTag + "," + modelTag + `]}`,
		"mismatch":  strings.Replace(tagsJSON, ollamaDigest, "test-digest", 1),
		"oversize":  tagsJSON + strings.Repeat(" ", maxResponse),
		"redirect":  "", "bad status": "", "revoked": tagsJSON,
	} {
		t.Run(name, func(t *testing.T) {
			var calls atomic.Int32
			o := server(t, func(w http.ResponseWriter, r *http.Request) {
				if calls.Add(1) != 1 || r.URL.Path != "/api/tags" {
					t.Error("予期しない再送または推論")
					return
				}
				switch name {
				case "redirect":
					http.Redirect(w, r, "/other", http.StatusTemporaryRedirect)
				case "bad status":
					w.WriteHeader(http.StatusServiceUnavailable)
					io.WriteString(w, tagsJSON)
				default:
					io.WriteString(w, tags)
				}
			})
			in := testInput()
			in.Current = func(context.Context) bool { return name != "revoked" }
			if _, err := o.Propose(deadline(t), in); err == nil || calls.Load() != 1 {
				t.Fatal("事前条件を確認しなかった")
			}
		})
	}
}

func TestOllamaRefusesUnsafeRequest(t *testing.T) {
	for _, endpoint := range []string{"https://127.0.0.1", "http://example.invalid", "http://user@127.0.0.1", "http://127.0.0.1/x", "http://127.0.0.1?x"} {
		if _, err := (Ollama{BaseURL: endpoint}).Propose(deadline(t), testInput()); !errors.Is(err, errInput) {
			t.Fatal("接続先が不正")
		}
	}
	o := server(t, func(http.ResponseWriter, *http.Request) { t.Error("プロンプトの検査前に接続した") })
	in := testInput()
	in.files["a"] = strings.Repeat("\n", maxPrompt/2)
	if _, err := o.Propose(deadline(t), in); !errors.Is(err, errPromptTooLarge) {
		t.Fatal("エスケープ後に上限を超えたプロンプトを送信した")
	}
}

func TestOllamaStopsHTTP(t *testing.T) {
	for _, tc := range []struct {
		path string
		want error
	}{
		{"/api/tags", context.Canceled},
		{"/api/chat", context.Canceled},
		{"/api/chat", context.DeadlineExceeded},
	} {
		t.Run(tc.path+"/"+tc.want.Error(), func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
			defer cancel()
			stopped := make(chan struct{})
			o := server(t, func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != tc.path {
					io.WriteString(w, tagsJSON)
					return
				}
				io.Copy(io.Discard, r.Body)
				if tc.want == context.Canceled {
					cancel()
				}
				select {
				case <-r.Context().Done():
					close(stopped)
				case <-time.After(5 * time.Second):
					t.Error("HTTP 接続が止まらない")
				}
			})
			if _, err := o.Propose(ctx, testInput()); !errors.Is(err, tc.want) {
				t.Fatalf("中断時のエラー: %v", err)
			}
			select {
			case <-stopped:
			case <-time.After(4 * time.Second):
				t.Fatal("停止確認に失敗した")
			}
		})
	}
}
