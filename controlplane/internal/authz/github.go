// Package authz は GitHub App の User Access Token で本人とリポジトリ権限を照会する。
package authz

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/murasame29/iris/controlplane/internal/api"
)

const maxResponse = 1 << 20

// GitHub は本人のトークンで GitHub に照会する。結果は保持せず、呼び出しごとに確認する。
type GitHub struct {
	BaseURL string
	HTTP    *http.Client
}

func (g *GitHub) client() *http.Client {
	if g.HTTP != nil {
		return g.HTTP
	}
	return &http.Client{Timeout: 10 * time.Second}
}

func (g *GitHub) get(ctx context.Context, token, path string) (int, []byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(g.BaseURL, "/")+path, nil)
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	resp, err := g.client().Do(req)
	if err != nil {
		return 0, nil, fmt.Errorf("github request failed: %w", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxResponse))
	return resp.StatusCode, body, err
}

func bearer(r *http.Request) string {
	h := r.Header.Get("Authorization")
	if len(h) < 8 || !strings.EqualFold(h[:7], "bearer ") {
		return ""
	}
	return strings.TrimSpace(h[7:])
}

// Authenticate はトークンの持ち主を GitHub のユーザー ID で返す。
func (g *GitHub) Authenticate(r *http.Request) (api.Identity, bool, error) {
	token := bearer(r)
	if token == "" {
		return api.Identity{}, false, nil
	}
	status, body, err := g.get(r.Context(), token, "/user")
	if err != nil {
		return api.Identity{}, false, err
	}
	switch status {
	case http.StatusOK:
	case http.StatusUnauthorized, http.StatusForbidden:
		return api.Identity{}, false, nil
	default:
		return api.Identity{}, false, fmt.Errorf("github /user returned %d", status)
	}
	var user struct {
		ID int64 `json:"id"`
	}
	if err := json.Unmarshal(body, &user); err != nil || user.ID <= 0 {
		return api.Identity{}, false, fmt.Errorf("github /user returned an invalid body")
	}
	return api.Identity{Actor: api.Actor(strconv.FormatInt(user.ID, 10)), Token: token}, true, nil
}

// Authorize は本人がリポジトリを読めることを確認する。Run の作成ではベース SHA の存在も確認する。
func (g *GitHub) Authorize(ctx context.Context, check api.Check) (bool, error) {
	if check.Identity.Token == "" || check.Repository == "" {
		return false, nil
	}
	ok, err := g.canRead(ctx, check.Identity.Token, check.Repository)
	if err != nil || !ok {
		return false, err
	}
	if check.Operation != api.OpCreateRun {
		return true, nil
	}
	status, body, err := g.get(ctx, check.Identity.Token, "/repos/"+check.Repository+"/commits/"+url.PathEscape(check.BaseSHA))
	if err != nil {
		return false, err
	}
	switch status {
	case http.StatusOK:
		var commit struct {
			SHA string `json:"sha"`
		}
		if json.Unmarshal(body, &commit) != nil {
			return false, fmt.Errorf("github commit returned an invalid body")
		}
		return commit.SHA == check.BaseSHA, nil
	case http.StatusNotFound, http.StatusUnprocessableEntity, http.StatusForbidden, http.StatusUnauthorized:
		return false, nil
	default:
		return false, fmt.Errorf("github commit returned %d", status)
	}
}

func (g *GitHub) canRead(ctx context.Context, token, repository string) (bool, error) {
	status, body, err := g.get(ctx, token, "/repos/"+repository)
	if err != nil {
		return false, err
	}
	switch status {
	case http.StatusOK:
		var repo struct {
			Permissions struct {
				Pull bool `json:"pull"`
			} `json:"permissions"`
		}
		if json.Unmarshal(body, &repo) != nil {
			return false, fmt.Errorf("github repository returned an invalid body")
		}
		return repo.Permissions.Pull, nil
	case http.StatusNotFound, http.StatusForbidden, http.StatusUnauthorized:
		return false, nil
	default:
		return false, fmt.Errorf("github repository returned %d", status)
	}
}
