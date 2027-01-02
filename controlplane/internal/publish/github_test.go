package publish

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/murasame29/iris/controlplane/internal/approval"
)

const (
	testToken = "TEST-ONLY-NOT-A-CREDENTIAL"
	testURL   = "https://github.com/test-org/example/pull/17"
)

type githubStub struct {
	client                          GitHub
	requests, branches, drafts      atomic.Int32
	consumed, transferred, verified atomic.Bool
	transfer                        func(context.Context, string, approval.Approval, string) error
}

func fakeGitHub(t *testing.T, a approval.Approval, fault string) *githubStub {
	t.Helper()
	g := &githubStub{}
	testHead := branchName(a)
	g.transfer = func(ctx context.Context, token string, in approval.Approval, head string) error {
		if !g.consumed.Load() || g.branches.Load() != 1 || g.drafts.Load() != 0 || g.transferred.Swap(true) {
			t.Error("unexpected transfer order or count")
		}
		if token != testToken || in.ID != a.ID || in.Repository != a.Repository || in.BaseSHA != a.BaseSHA || in.HeadSHA != a.HeadSHA || head != testHead {
			t.Error("transfer does not match approval")
		}
		if fault == "transfer failure" {
			return errors.New("transfer failed: " + testToken)
		}
		return ctx.Err()
	}
	root := "/repos/" + a.Repository
	refs := root + "/git/ref/heads/"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		g.requests.Add(1)
		if r.Header.Get("Authorization") != "Bearer "+testToken || r.URL.RawQuery != "" {
			t.Error("unexpected authorization or query")
		}
		if r.Method == http.MethodPost && !g.consumed.Load() {
			t.Error("write before consumption")
		}
		w.Header().Set("Content-Type", "application/json")
		reply := func(status int, data any) {
			w.WriteHeader(status)
			json.NewEncoder(w).Encode(data)
		}
		reference := func(branch, sha string) any {
			return map[string]any{"ref": "refs/heads/" + branch, "object": map[string]string{"type": "commit", "sha": sha}}
		}
		created := g.branches.Load() != 0
		actor := map[string]any{"id": 23, "type": "User", "login": "test-user"}
		switch r.Method + " " + r.URL.Path {
		case "GET /user":
			if fault == "redirect" {
				http.Redirect(w, r, "/unexpected", http.StatusTemporaryRedirect)
				return
			}
			if fault == "other user" || created && fault == "user changed" {
				actor["id"] = 24
			}
			if created && fault == "login changed" {
				actor["login"] = "other"
			}
			reply(200, actor)
		case "GET " + root:
			if fault == "repo unavailable" {
				http.Error(w, testToken, 403)
				return
			}
			reply(200, map[string]any{
				"id": a.RepositoryID, "full_name": a.Repository, "name": "example", "owner": map[string]string{"login": "test-org"},
				"private": false, "visibility": "public", "archived": false, "disabled": false, "fork": fault == "fork",
				"default_branch": a.Branch, "permissions": map[string]bool{"pull": true, "push": !(created && fault == "write revoked")},
			})
		case "GET " + refs + a.Branch:
			sha := a.BaseSHA
			if fault == "stale" || created && fault == "base moved" {
				sha = a.HeadSHA
			}
			reply(200, reference(a.Branch, sha))
		case "POST " + root + "/git/refs":
			g.branches.Add(1)
			var body map[string]string
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil || !reflect.DeepEqual(body, map[string]string{"ref": "refs/heads/" + testHead, "sha": a.BaseSHA}) {
				t.Error("expected a create-only ref at the approved base")
			}
			switch fault {
			case "exists":
				reply(422, map[string]string{"message": "Reference already exists"})
			case "refs failure":
				http.Error(w, testToken, 503)
			case "wrong ref":
				reply(201, reference(testHead, a.HeadSHA))
			default:
				reply(201, reference(testHead, a.BaseSHA))
			}
		case "GET " + refs + testHead:
			sha := a.BaseSHA
			if g.transferred.Load() && fault != "no transfer" {
				sha = a.HeadSHA
				g.verified.Store(true)
			}
			reply(200, reference(testHead, sha))
		case "POST " + root + "/pulls":
			g.drafts.Add(1)
			if !created || !g.verified.Load() {
				t.Error("draft attempted before checking the transferred head")
			}
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil ||
				body["draft"] != true || body["maintainer_can_modify"] != false || body["head"] != testHead || body["base"] != a.Branch {
				t.Error("unexpected draft request")
			}
			text, _ := body["body"].(string)
			if !strings.Contains(text, a.HeadSHA) || !strings.Contains(text, a.BaseSHA) || strings.Contains(text, testToken) {
				t.Error("invalid draft description")
			}
			if fault == "draft failure" {
				http.Error(w, testToken, 503)
				return
			}
			repo := map[string]any{"id": a.RepositoryID, "full_name": a.Repository}
			head := map[string]any{"repo": repo, "ref": testHead, "sha": a.HeadSHA}
			if fault == "wrong author" {
				actor["id"] = 24
			}
			if fault == "wrong head" {
				head["sha"] = a.BaseSHA
			}
			reply(201, map[string]any{
				"draft": fault != "not draft", "state": "open", "number": 17, "html_url": testURL, "user": actor,
				"base": map[string]any{"repo": repo, "ref": a.Branch, "sha": a.BaseSHA}, "head": head,
			})
		default:
			t.Errorf("unexpected GitHub operation: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(server.Close)
	g.client = GitHub{baseURL: server.URL}
	return g
}
