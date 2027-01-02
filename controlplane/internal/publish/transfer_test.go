package publish

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/murasame29/iris/controlplane/internal/approval"
	"github.com/murasame29/iris/controlplane/internal/source"
)

func transferGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1",
		"GIT_AUTHOR_NAME=test", "GIT_AUTHOR_EMAIL=test@example.invalid", "GIT_COMMITTER_NAME=test", "GIT_COMMITTER_EMAIL=test@example.invalid"}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v %s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func prepareTransfer(t *testing.T, old string) (string, source.Snapshot, approval.Approval) {
	t.Helper()
	dir := t.TempDir()
	transferGit(t, dir, "init", "-b", "main")
	for path, data := range map[string]string{"edit": old, "gone": "remove", "same": "unchanged"} {
		if err := os.WriteFile(filepath.Join(dir, path), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	transferGit(t, dir, "add", ".")
	transferGit(t, dir, "commit", "-m", "base")
	a := approved()
	return dir, source.Snapshot{
		GitHubSHA:   source.GitHubSHA(a.BaseSHA),
		InternalSHA: source.InternalSHA(transferGit(t, dir, "rev-parse", "HEAD")),
		TreeSHA:     source.TreeSHA(transferGit(t, dir, "rev-parse", "HEAD^{tree}")),
	}, a
}

func TestGitDataTransfer(t *testing.T) {
	dir, base, a := prepareTransfer(t, "old")
	if err := os.Remove(filepath.Join(dir, "gone")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, "src"), 0700); err != nil {
		t.Fatal(err)
	}
	files := map[string]string{"edit": "new\n", "src/追加": "hello 日本語\n"}
	for name, data := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	transferGit(t, dir, "add", ".")
	transferGit(t, dir, "commit", "-m", "repair")
	a.HeadSHA = transferGit(t, dir, "rev-parse", "HEAD")
	tree := transferGit(t, dir, "rev-parse", "HEAD^{tree}")
	edited := transferGit(t, dir, "rev-parse", "HEAD:edit")
	added := transferGit(t, dir, "rev-parse", "HEAD:src/追加")
	// 作業領域と HEAD が動いても承認したオブジェクトだけを読む。
	transferGit(t, dir, "checkout", "--detach", string(base.InternalSHA))
	remote := strings.Repeat("d", 40)
	head := branchName(a)
	root := "/repos/" + a.Repository
	api := root + "/git/"
	for _, tc := range []struct {
		fault                                 string
		blobs, trees, commits, refs, verified int32
	}{
		{"success", 2, 1, 1, 1, 1},
		{"existing", 0, 0, 0, 0, 0},
		{"wrong base", 0, 0, 0, 0, 0},
		{"repo replaced", 0, 0, 0, 0, 0},
		{"rate limit", 0, 0, 0, 0, 0},
		{"oversize", 0, 0, 0, 0, 0},
		{"blob failure", 2, 0, 0, 0, 0},
		{"stopped", 1, 0, 0, 0, 0},
		{"tree mismatch", 2, 1, 0, 0, 0},
		{"commit failure", 2, 1, 1, 0, 0},
		{"wrong parent", 2, 1, 1, 0, 0},
		{"base moved", 2, 1, 1, 0, 0},
		{"ref race", 2, 1, 1, 1, 0},
		{"ref changed", 2, 1, 1, 1, 0},
		{"readback mismatch", 2, 1, 1, 1, 1},
	} {
		t.Run(tc.fault, func(t *testing.T) {
			var blobs, trees, commits, refs, verified atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "Bearer "+testToken || r.URL.RawQuery != "" {
					t.Error("credential or query mismatch")
				}
				w.Header().Set("Content-Type", "application/json")
				reply := func(code int, v any) { w.WriteHeader(code); json.NewEncoder(w).Encode(v) }
				ref := func(branch, id string) any {
					return map[string]any{"ref": "refs/heads/" + branch, "object": map[string]string{"sha": id, "type": "commit"}}
				}
				commit := func(id, sha, parent string) any {
					return map[string]any{"sha": id, "tree": map[string]string{"sha": sha}, "parents": []map[string]string{{"sha": parent}}}
				}
				switch r.Method + " " + r.URL.Path {
				case "GET /user":
					reply(200, map[string]any{"id": 23, "login": "test-user", "type": "User"})
				case "GET " + root:
					id := a.RepositoryID
					if tc.fault == "repo replaced" {
						id++
					}
					reply(200, map[string]any{"id": id, "name": "example", "full_name": a.Repository, "owner": map[string]string{"login": "test-org"},
						"private": false, "archived": false, "disabled": false, "fork": false, "visibility": "public", "default_branch": a.Branch,
						"permissions": map[string]bool{"pull": true, "push": true}})
				case "GET " + api + "ref/heads/" + a.Branch:
					id := a.BaseSHA
					if tc.fault == "base moved" && commits.Load() > 0 {
						id = remote
					}
					reply(200, ref(a.Branch, id))
				case "GET " + api + "matching-refs/heads/" + head:
					if tc.fault == "existing" {
						reply(200, []any{ref(head, a.BaseSHA)})
						return
					}
					reply(200, []any{})
				case "GET " + api + "commits/" + a.BaseSHA:
					switch tc.fault {
					case "wrong base":
						reply(200, commit(a.BaseSHA, tree, remote))
					case "rate limit":
						http.Error(w, testToken, 429)
					case "oversize":
						reply(200, commit(a.BaseSHA, string(base.TreeSHA), remote))
						w.Write([]byte(strings.Repeat(" ", 512<<10)))
					default:
						reply(200, commit(a.BaseSHA, string(base.TreeSHA), remote))
					}
				case "POST " + api + "blobs":
					n := blobs.Add(1)
					var body map[string]string
					if json.NewDecoder(r.Body).Decode(&body) != nil || body["encoding"] != "base64" {
						t.Error("bad blob")
					}
					data, err := base64.StdEncoding.DecodeString(body["content"])
					if err != nil || n == 1 && string(data) != files["edit"] || n == 2 && string(data) != files["src/追加"] {
						t.Error("unexpected blob bytes")
					}
					if tc.fault == "blob failure" && n == 2 {
						http.Error(w, testToken, 503)
						return
					}
					id := edited
					if n == 2 {
						id = added
					}
					reply(201, map[string]string{"sha": id})
				case "POST " + api + "trees":
					trees.Add(1)
					var body map[string]any
					want := map[string]any{"base_tree": string(base.TreeSHA), "tree": []any{
						map[string]any{"path": "edit", "type": "blob", "mode": "100644", "sha": edited},
						map[string]any{"path": "gone", "type": "blob", "mode": "100644", "sha": nil},
						map[string]any{"path": "src/追加", "type": "blob", "mode": "100644", "sha": added},
					}}
					if json.NewDecoder(r.Body).Decode(&body) != nil || !reflect.DeepEqual(body, want) {
						t.Error("unexpected tree")
					}
					id := tree
					if tc.fault == "tree mismatch" {
						id = string(base.TreeSHA)
					}
					reply(201, map[string]string{"sha": id})
				case "POST " + api + "commits":
					commits.Add(1)
					var body struct {
						Tree, Message string
						Parents       []string
					}
					if json.NewDecoder(r.Body).Decode(&body) != nil || body.Tree != tree || body.Message == "" || !reflect.DeepEqual(body.Parents, []string{a.BaseSHA}) {
						t.Error("unexpected commit")
					}
					if tc.fault == "commit failure" {
						http.Error(w, testToken, 503)
						return
					}
					parent := a.BaseSHA
					if tc.fault == "wrong parent" {
						parent = string(base.InternalSHA)
					}
					reply(201, commit(remote, tree, parent))
				case "POST " + api + "refs":
					refs.Add(1)
					var body map[string]string
					if json.NewDecoder(r.Body).Decode(&body) != nil || !reflect.DeepEqual(body, map[string]string{"ref": "refs/heads/" + head, "sha": remote}) {
						t.Error("unexpected ref request")
					}
					if tc.fault == "ref race" {
						http.Error(w, testToken, 422)
						return
					}
					reply(201, ref(head, remote))
				case "GET " + api + "ref/heads/" + head:
					if refs.Load() != 1 {
						t.Error("readback before ref")
					}
					if tc.fault == "ref changed" {
						reply(200, ref(head, a.BaseSHA))
						return
					}
					reply(200, ref(head, remote))
				case "GET " + api + "commits/" + remote:
					verified.Add(1)
					if refs.Load() != 1 {
						t.Error("commit check before ref")
					}
					id := tree
					if tc.fault == "readback mismatch" {
						id = string(base.TreeSHA)
					}
					reply(200, commit(remote, id, a.BaseSHA))
				default:
					t.Errorf("unexpected operation %s %s", r.Method, r.URL.Path)
					w.WriteHeader(404)
				}
			}))
			defer srv.Close()
			var transfer Transfer = GitHub{baseURL: srv.URL}.NewTransfer(dir, base, func(context.Context) bool { return tc.fault != "stopped" || blobs.Load() == 0 })
			err := transfer(t.Context(), testToken, a, head)
			if (err == nil) != (tc.fault == "success") || err != nil && strings.Contains(err.Error(), testToken) {
				t.Fatalf("transfer: %v", err)
			}
			if tc.fault == "rate limit" && !strings.Contains(err.Error(), "429") {
				t.Fatalf("unexpected error: %v", err)
			}
			if tc.fault == "oversize" && !errors.Is(err, errResponse) {
				t.Fatalf("unexpected error: %v", err)
			}
			if tc.fault == "readback mismatch" && !errors.Is(err, source.ErrTreeMismatch) {
				t.Fatalf("unexpected error: %v", err)
			}
			if got := []int32{blobs.Load(), trees.Load(), commits.Load(), refs.Load(), verified.Load()}; !reflect.DeepEqual(got, []int32{tc.blobs, tc.trees, tc.commits, tc.refs, tc.verified}) {
				t.Fatalf("unexpected API counts %v: %v", got, err)
			}
		})
	}
}

func TestTransferRejectsBeforeUpload(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("unexpected request %s", r.URL.Path)
		w.WriteHeader(403)
	}))
	defer srv.Close()
	for _, fault := range []string{"mode", "symlink", "gitlink", "binary", "old binary", "invalid utf8", "oversize", "too many", "total", "protected", "expired", "canceled", "mapping", "invalid ref"} {
		t.Run(fault, func(t *testing.T) {
			old := "ok"
			if fault == "old binary" {
				old = "old\x00"
			}
			dir, base, a := prepareTransfer(t, old)
			put := func(name, data string) {
				if err := os.WriteFile(filepath.Join(dir, name), []byte(data), 0600); err != nil {
					t.Fatal(err)
				}
			}
			put("a", "would be first blob")
			put("edit", "new")
			switch fault {
			case "binary":
				put("edit", strings.Repeat("x", 9000)+"\x00")
			case "too many":
				for i := range maxChanges {
					put("extra"+strconv.Itoa(i), "x")
				}
			case "total":
				for i := range 8 {
					put("extra"+strconv.Itoa(i), strings.Repeat("x", 1<<20))
				}
			case "invalid utf8":
				put("edit", string([]byte{0xff}))
			case "oversize":
				put("edit", strings.Repeat("a", 1<<20+1))
			case "symlink":
				if err := os.Symlink("edit", filepath.Join(dir, "link")); err != nil {
					t.Fatal(err)
				}
			case "protected":
				put(".gitmodules", "a")
			}
			transferGit(t, dir, "add", ".")
			if fault == "mode" {
				transferGit(t, dir, "update-index", "--chmod=+x", "edit")
			}
			if fault == "gitlink" {
				transferGit(t, dir, "update-index", "--add", "--cacheinfo", "160000,"+string(base.InternalSHA)+",module")
			}
			transferGit(t, dir, "commit", "-m", "repair")
			a.HeadSHA = transferGit(t, dir, "rev-parse", "HEAD")
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			head := branchName(a)
			switch fault {
			case "expired":
				a.ExpiresAt = time.Now().Add(-time.Hour)
			case "canceled":
				cancel()
			case "mapping":
				base.GitHubSHA = source.GitHubSHA(a.HeadSHA)
			case "invalid ref":
				head = a.Branch
			}
			transfer := GitHub{baseURL: srv.URL}.NewTransfer(dir, base, func(context.Context) bool { return true })
			if err := transfer(ctx, testToken, a, head); err == nil {
				t.Fatal("accepted invalid change")
			}
		})
	}
}
