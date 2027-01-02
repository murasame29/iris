// Package gitea はタスク専用の内部 Git と Gitea Actions を操作する。
package gitea

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"time"
)

const maxResponse = 8 << 20

var ErrNotFound = errors.New("not found")

type Client struct {
	BaseURL string // 例: http://gitea.iris.svc:3000
	Token   string
	Org     string
	HTTP    *http.Client
}

func (c *Client) http() *http.Client {
	if c.HTTP != nil {
		return c.HTTP
	}
	return &http.Client{Timeout: 15 * time.Second}
}

func (c *Client) do(ctx context.Context, method, path string, in, out any) (int, []byte, error) {
	var body io.Reader
	if in != nil {
		data, err := json.Marshal(in)
		if err != nil {
			return 0, nil, err
		}
		body = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(c.BaseURL, "/")+"/api/v1"+path, body)
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Authorization", "token "+c.Token)
	req.Header.Set("Accept", "application/json")
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.http().Do(req)
	if err != nil {
		return 0, nil, fmt.Errorf("gitea request failed: %w", err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxResponse))
	if err != nil {
		return resp.StatusCode, nil, err
	}
	if out != nil && resp.StatusCode/100 == 2 {
		if err := json.Unmarshal(data, out); err != nil {
			return resp.StatusCode, data, fmt.Errorf("gitea returned an invalid body: %w", err)
		}
	}
	return resp.StatusCode, data, nil
}

// EnsureRepo は組織配下の非公開リポジトリを作成する。既にあればそのまま使う。
func (c *Client) EnsureRepo(ctx context.Context, name string) error {
	status, _, err := c.do(ctx, http.MethodPost, "/orgs/"+url.PathEscape(c.Org)+"/repos",
		map[string]any{"name": name, "private": true, "default_branch": "main"}, nil)
	if err != nil {
		return err
	}
	switch status {
	case http.StatusCreated, http.StatusConflict:
		return nil
	}
	return fmt.Errorf("create repository returned %d", status)
}

// DeleteRepo はリポジトリを削除する。既に無ければ成功として扱う。
func (c *Client) DeleteRepo(ctx context.Context, name string) error {
	status, _, err := c.do(ctx, http.MethodDelete, "/repos/"+url.PathEscape(c.Org)+"/"+url.PathEscape(name), nil, nil)
	if err != nil {
		return err
	}
	if status == http.StatusNoContent || status == http.StatusNotFound {
		return nil
	}
	return fmt.Errorf("delete repository returned %d", status)
}

// Push は dir の HEAD を remote の branch へ送る。トークンは引数ではなく環境変数で渡す。
func (c *Client) Push(ctx context.Context, dir, repo, branch string) error {
	remote := strings.TrimRight(c.BaseURL, "/") + "/" + url.PathEscape(c.Org) + "/" + url.PathEscape(repo) + ".git"
	cmd := exec.CommandContext(ctx, "git", "-C", dir, "push", remote, "HEAD:refs/heads/"+branch)
	basic := base64Basic("x-access-token", c.Token)
	cmd.Env = append(os.Environ(),
		"GIT_TERMINAL_PROMPT=0",
		"GIT_CONFIG_COUNT=1",
		"GIT_CONFIG_KEY_0=http.extraHeader",
		"GIT_CONFIG_VALUE_0=Authorization: Basic "+basic,
	)
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("git push failed: %s", redact(string(out), c.Token, basic))
	}
	return nil
}

type Run struct {
	ID         int64  `json:"id"`
	HeadSHA    string `json:"head_sha"`
	Status     string `json:"status"`
	Conclusion string `json:"conclusion"`
}

// RunFor は SHA に対応する最新の実行を返す。無ければ ErrNotFound。
func (c *Client) RunFor(ctx context.Context, repo, sha string) (*Run, error) {
	var out struct {
		Runs []Run `json:"workflow_runs"`
	}
	status, _, err := c.do(ctx, http.MethodGet, c.repoPath(repo)+"/actions/runs", nil, &out)
	if err != nil {
		return nil, err
	}
	if status != http.StatusOK {
		return nil, fmt.Errorf("list runs returned %d", status)
	}
	var found *Run
	for i := range out.Runs {
		if out.Runs[i].HeadSHA == sha && (found == nil || out.Runs[i].ID > found.ID) {
			found = &out.Runs[i]
		}
	}
	if found == nil {
		return nil, ErrNotFound
	}
	return found, nil
}

type Job struct {
	ID         int64  `json:"id"`
	Status     string `json:"status"`
	Conclusion string `json:"conclusion"`
}

// SingleJob は実行にジョブがちょうど 1 件あることを確認して返す。
func (c *Client) SingleJob(ctx context.Context, repo string, runID int64) (*Job, error) {
	var out struct {
		Jobs []Job `json:"jobs"`
	}
	status, _, err := c.do(ctx, http.MethodGet, fmt.Sprintf("%s/actions/runs/%d/jobs", c.repoPath(repo), runID), nil, &out)
	if err != nil {
		return nil, err
	}
	if status != http.StatusOK {
		return nil, fmt.Errorf("list jobs returned %d", status)
	}
	if len(out.Jobs) != 1 {
		return nil, fmt.Errorf("expected exactly one job, found %d", len(out.Jobs))
	}
	return &out.Jobs[0], nil
}

func (c *Client) JobLog(ctx context.Context, repo string, jobID int64) (string, error) {
	status, data, err := c.do(ctx, http.MethodGet, fmt.Sprintf("%s/actions/jobs/%d/logs", c.repoPath(repo), jobID), nil, nil)
	if err != nil {
		return "", err
	}
	if status != http.StatusOK {
		return "", fmt.Errorf("job log returned %d", status)
	}
	return string(data), nil
}

func (c *Client) repoPath(repo string) string {
	return "/repos/" + url.PathEscape(c.Org) + "/" + url.PathEscape(repo)
}
