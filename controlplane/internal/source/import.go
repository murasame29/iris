// Package source は GitHub の固定 SHA をタスク専用の内部 Git に取り込む。
package source

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/murasame29/iris/controlplane/internal/gitea"
	"github.com/murasame29/iris/controlplane/internal/harness"
)

type GitHubSHA string
type InternalSHA string
type TreeSHA string

// Snapshot は異なる履歴のコミットを共通のツリーで対応付ける。
type Snapshot struct {
	GitHubSHA   GitHubSHA
	InternalSHA InternalSHA
	TreeSHA     TreeSHA
}

type Importer struct {
	Git     *gitea.Client
	Current harness.Guard // 呼び出し元が本人、対象の UID、停止と期限を再確認する。
	baseURL string        // httptest 用
}

var (
	ErrTreeMismatch = errors.New("GitHub and internal trees differ")
	repository      = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}/[a-zA-Z0-9_][a-zA-Z0-9._-]{0,99}$")
	internalName    = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$")
	sha             = regexp.MustCompile("^[0-9a-f]{40}$")
)

func validSHA(id string) bool {
	return sha.MatchString(id) && id != strings.Repeat("0", 40)
}

// Import は事前に用意した非公開の内部リポジトリの main にだけ送る。
func (i Importer) Import(ctx context.Context, token, repo string, base GitHubSHA, internalRepo string) (Snapshot, error) {
	if i.Git == nil || token == "" || strings.ContainsAny(token, " \t\r\n") ||
		!repository.MatchString(repo) || strings.Contains(repo, "..") || !internalName.MatchString(internalRepo) || !validSHA(string(base)) {
		return Snapshot{}, errors.New("invalid source parameters")
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	if err := i.Current.Check(ctx); err != nil {
		return Snapshot{}, err
	}
	url := i.baseURL
	if url == "" {
		url = "https://api.github.com"
	}
	url += "/repos/" + repo
	tree, err := commitTree(ctx, token, url, base)
	if err != nil {
		return Snapshot{}, err
	}

	dir, err := os.MkdirTemp("", "iris-source-")
	if err != nil {
		return Snapshot{}, err
	}
	defer os.RemoveAll(dir)
	body, err := get(ctx, token, url+"/tarball/"+string(base), true)
	if err != nil {
		return Snapshot{}, err
	}
	files, err := extract(ctx, dir, body, limits{files: 10000, file: 8 << 20, total: 64 << 20, expanded: 96 << 20})
	body.Close()
	if err != nil {
		return Snapshot{}, err
	}
	if err := i.Git.Init(ctx, dir); err != nil {
		return Snapshot{}, errors.New("source git init failed")
	}
	id, err := commit(ctx, dir, files, tree)
	if err != nil {
		return Snapshot{}, err
	}

	// 展開中の失効も push 前に検出する。
	current, err := commitTree(ctx, token, url, base)
	if err != nil {
		return Snapshot{}, err
	}
	if current != tree {
		return Snapshot{}, ErrTreeMismatch
	}
	if err := i.Current.Check(ctx); err != nil {
		return Snapshot{}, err
	}
	if err := i.Git.Push(ctx, dir, internalRepo, "main"); err != nil {
		if ctx.Err() != nil {
			return Snapshot{}, ctx.Err()
		}
		return Snapshot{}, errors.New("source git push failed")
	}
	return Snapshot{GitHubSHA: base, InternalSHA: id, TreeSHA: tree}, nil
}

func get(ctx context.Context, token, url string, archive bool) (io.ReadCloser, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, errors.New("invalid GitHub request")
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", "2026-03-10")
	req.Header.Set("Cache-Control", "no-store")
	req.Header.Set("Accept-Encoding", "identity")
	client := http.Client{CheckRedirect: func(next *http.Request, via []*http.Request) error {
		if !archive || len(via) != 1 || next.URL.Scheme != "https" || next.URL.Host != "codeload.github.com" || next.URL.User != nil {
			return http.ErrUseLastResponse
		}
		next.Header.Del("Authorization")
		next.Header.Del("Referer")
		return nil
	}}
	resp, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, errors.New("GitHub source request failed")
	}
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		return nil, fmt.Errorf("GitHub source request returned %d", resp.StatusCode)
	}
	return resp.Body, nil
}

func commitTree(ctx context.Context, token, url string, base GitHubSHA) (TreeSHA, error) {
	body, err := get(ctx, token, url+"/git/commits/"+string(base), false)
	if err != nil {
		return "", err
	}
	defer body.Close()
	const limit = 512 << 10
	data, err := io.ReadAll(io.LimitReader(body, limit+1))
	var result struct {
		SHA  GitHubSHA
		Tree struct{ SHA TreeSHA }
	}
	if err != nil || len(data) > limit || json.Unmarshal(data, &result) != nil || result.SHA != base || !validSHA(string(result.Tree.SHA)) {
		return "", errors.New("unconfirmed GitHub source commit")
	}
	return result.Tree.SHA, nil
}
