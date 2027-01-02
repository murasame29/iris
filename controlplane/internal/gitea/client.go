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

var (
	ErrNotFound = errors.New("not found")
	// ErrJobCount は実行のジョブがちょうど 1 件でないことを表す。一時的な障害とは区別する。
	ErrJobCount = errors.New("the run does not have exactly one job")
)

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
	_, err := c.git(ctx, dir, "push", c.remote(repo), "HEAD:refs/heads/"+branch)
	return err
}

type Run struct {
	ID         int64  `json:"id"`
	HeadSHA    string `json:"head_sha"`
	Status     string `json:"status"`
	Conclusion string `json:"conclusion"`
}

const (
	runsPageSize = 50
	runsMaxPages = 5
)

// RunFor は SHA に対応する最新の実行を返す。無ければ ErrNotFound。
func (c *Client) RunFor(ctx context.Context, repo, sha string) (*Run, error) {
	var found *Run
	for page := 1; page <= runsMaxPages; page++ {
		var out struct {
			Runs []Run `json:"workflow_runs"`
		}
		path := fmt.Sprintf("%s/actions/runs?limit=%d&page=%d", c.repoPath(repo), runsPageSize, page)
		status, _, err := c.do(ctx, http.MethodGet, path, nil, &out)
		if err != nil {
			return nil, err
		}
		if status != http.StatusOK {
			return nil, fmt.Errorf("list runs returned %d", status)
		}
		for i := range out.Runs {
			if out.Runs[i].HeadSHA == sha && (found == nil || out.Runs[i].ID > found.ID) {
				found = &out.Runs[i]
			}
		}
		if len(out.Runs) < runsPageSize {
			break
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
		return nil, fmt.Errorf("%w: found %d", ErrJobCount, len(out.Jobs))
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

func (c *Client) remote(repo string) string {
	return strings.TrimRight(c.BaseURL, "/") + "/" + url.PathEscape(c.Org) + "/" + url.PathEscape(repo) + ".git"
}

// git はトークンを環境変数で渡して git を実行する。出力からトークンは取り除く。
func (c *Client) git(ctx context.Context, dir string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, "git", append([]string{"-C", dir}, args...)...)
	basic := base64Basic("x-access-token", c.Token)
	cmd.Env = append(os.Environ(),
		"GIT_TERMINAL_PROMPT=0",
		"GIT_CONFIG_COUNT=1",
		"GIT_CONFIG_KEY_0=http.extraHeader",
		"GIT_CONFIG_VALUE_0=Authorization: Basic "+basic,
		"GIT_AUTHOR_NAME=iris", "GIT_AUTHOR_EMAIL=iris@localhost.invalid",
		"GIT_COMMITTER_NAME=iris", "GIT_COMMITTER_EMAIL=iris@localhost.invalid",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("git %s failed: %s", args[0], redact(string(out), c.Token, basic))
	}
	return strings.TrimSpace(string(out)), nil
}

// Checkout は dir を空の作業領域にして、指定 SHA をそのまま取り出す。
func (c *Client) Checkout(ctx context.Context, repo, sha, dir string) error {
	if _, err := c.git(ctx, dir, "init", "-q"); err != nil {
		return err
	}
	if _, err := c.git(ctx, dir, "fetch", "-q", "--depth", "1", c.remote(repo), sha); err != nil {
		return err
	}
	if _, err := c.git(ctx, dir, "checkout", "-q", "--detach", "FETCH_HEAD"); err != nil {
		return err
	}
	head, err := c.git(ctx, dir, "rev-parse", "HEAD")
	if err != nil {
		return err
	}
	if head != sha {
		return fmt.Errorf("checked out %s, expected %s", head, sha)
	}
	return nil
}

// CommitAll は dir の変更をすべてコミットして、その SHA を返す。
func (c *Client) CommitAll(ctx context.Context, dir, message string) (string, error) {
	if _, err := c.git(ctx, dir, "add", "-A"); err != nil {
		return "", err
	}
	if _, err := c.git(ctx, dir, "commit", "-q", "-m", message); err != nil {
		return "", err
	}
	return c.git(ctx, dir, "rev-parse", "HEAD")
}

// Init は dir を main ブランチの空のリポジトリにする。
func (c *Client) Init(ctx context.Context, dir string) error {
	_, err := c.git(ctx, dir, "init", "-q", "-b", "main")
	return err
}
