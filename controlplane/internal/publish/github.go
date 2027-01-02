package publish

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"strconv"
	"time"
	"unicode/utf8"

	"github.com/murasame29/iris/controlplane/internal/approval"
)

// GitHub のゼロ値は固定の API に接続する。トークンは呼び出しごとに渡す。
type GitHub struct {
	baseURL string // httptest 用
}

var errResponse = errors.New("unconfirmed GitHub response")

func (g GitHub) request(ctx context.Context, token, path string, body, result any) error {
	base := g.baseURL
	if base == "" {
		base = "https://api.github.com"
	}
	method, status := http.MethodGet, http.StatusOK
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(data)
		method, status = http.MethodPost, http.StatusCreated
	}
	req, err := http.NewRequestWithContext(ctx, method, base+path, reader)
	if err != nil {
		return errResponse
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", "2026-03-10")
	req.Header.Set("Cache-Control", "no-store")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	client := http.Client{
		Timeout:       12 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	resp, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return errResponse
	}
	defer resp.Body.Close()
	if resp.StatusCode != status {
		return fmt.Errorf("GitHub %s returned %d", method, resp.StatusCode)
	}
	media, _, err := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	if err != nil || media != "application/json" {
		return errResponse
	}
	const limit = 512 << 10
	data, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil || len(data) > limit || !utf8.Valid(data) || json.Unmarshal(data, result) != nil {
		return errResponse
	}
	return nil
}

type user struct {
	ID    int64
	Login string
	Type  string
}

type repository struct {
	ID       int64
	FullName string `json:"full_name"`
}

type ref struct {
	Ref    string
	Object struct{ Type, SHA string }
}

func (r ref) valid(branch string) bool {
	return r.Ref == "refs/heads/"+branch && r.Object.Type == "commit" && r.Object.SHA != ""
}

func (g GitHub) readRef(ctx context.Context, token, repo, branch string) (string, error) {
	var r ref
	if err := g.request(ctx, token, "/repos/"+repo+"/git/ref/heads/"+branch, nil, &r); err != nil {
		return "", err
	}
	if !r.valid(branch) {
		return "", errResponse
	}
	return r.Object.SHA, nil
}

func (g GitHub) actor(ctx context.Context, token, ownerID string) (user, error) {
	var actor user
	if err := g.request(ctx, token, "/user", nil, &actor); err != nil {
		return user{}, err
	}
	if actor.Type != "User" || actor.Login == "" || strconv.FormatInt(actor.ID, 10) != ownerID {
		return user{}, WrongActor
	}
	return actor, nil
}

func (g GitHub) target(ctx context.Context, token string, a approval.Approval, actor user) (Target, error) {
	var repo struct {
		repository
		Name                              string
		Owner                             struct{ Login string }
		DefaultBranch                     string `json:"default_branch"`
		Visibility                        string
		Private, Archived, Disabled, Fork *bool
		Permissions                       struct{ Pull, Push bool }
	}
	if err := g.request(ctx, token, "/repos/"+a.Repository, nil, &repo); err != nil {
		return Target{}, err
	}
	if repo.Owner.Login+"/"+repo.Name != repo.FullName {
		return Target{}, errResponse
	}
	writable := repo.Visibility == "public" && repo.Permissions.Pull && repo.Permissions.Push &&
		repo.Private != nil && !*repo.Private && repo.Archived != nil && !*repo.Archived &&
		repo.Disabled != nil && !*repo.Disabled && repo.Fork != nil && !*repo.Fork
	target := Target{
		ActorID: strconv.FormatInt(actor.ID, 10), CanWrite: writable, RepositoryID: repo.ID,
		Repository: repo.FullName, Branch: repo.DefaultBranch,
	}
	if reason := target.check(a); reason != Allowed {
		return Target{}, reason
	}
	sha, err := g.readRef(ctx, token, a.Repository, a.Branch)
	target.BaseSHA = sha
	return target, err
}

// refs の作成だけを行う。既存時も更新、削除、再送はしない。
func (g GitHub) createBranch(ctx context.Context, token string, a approval.Approval, head string) error {
	body := map[string]string{"ref": "refs/heads/" + head, "sha": a.BaseSHA}
	var r ref
	if err := g.request(ctx, token, "/repos/"+a.Repository+"/git/refs", body, &r); err != nil {
		return err
	}
	if !r.valid(head) || r.Object.SHA != a.BaseSHA {
		return errResponse
	}
	return nil
}

type tip struct {
	Ref, SHA string
	Repo     repository
}

func (g GitHub) createDraft(ctx context.Context, token string, a approval.Approval, head string, actor user) (string, error) {
	body := map[string]any{
		"base": a.Branch, "head": head, "draft": true, "maintainer_can_modify": false,
		"title": "Iris review " + a.HeadSHA[:12],
		"body":  fmt.Sprintf("修正 %s をベース %s に対して確認しました。テスト %d 件が成功しました。", a.HeadSHA, a.BaseSHA, a.Tests),
	}
	var pr struct {
		Number     int64
		URL        string `json:"html_url"`
		State      string
		Draft      bool
		User       user
		Base, Head tip
	}
	if err := g.request(ctx, token, "/repos/"+a.Repository+"/pulls", body, &pr); err != nil {
		return "", err
	}
	repo := repository{ID: a.RepositoryID, FullName: a.Repository}
	if !pr.Draft || pr.State != "open" || pr.Number <= 0 ||
		pr.URL != fmt.Sprintf("https://github.com/%s/pull/%d", a.Repository, pr.Number) ||
		pr.User != actor ||
		pr.Base != (tip{a.Branch, a.BaseSHA, repo}) || pr.Head != (tip{head, a.HeadSHA, repo}) {
		return "", errResponse
	}
	return pr.URL, nil
}
