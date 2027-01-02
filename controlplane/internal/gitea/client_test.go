package gitea

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/murasame29/iris/controlplane/internal/ci"
)

const sha = "0123456789abcdef0123456789abcdef01234567"

type fakeGitea struct {
	mu       sync.Mutex
	runs     string
	jobs     string
	log      string
	created  int
	jobsCode int
}

func (f *fakeGitea) handler(t *testing.T) http.Handler {
	mux := http.NewServeMux()
	auth := func(h http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != "token secret" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			h(w, r)
		}
	}
	mux.HandleFunc("POST /api/v1/orgs/iris/repos", auth(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.created++
		if f.created > 1 {
			w.WriteHeader(http.StatusConflict)
			return
		}
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{}`))
	}))
	mux.HandleFunc("DELETE /api/v1/repos/iris/task-1", auth(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	mux.HandleFunc("GET /api/v1/repos/iris/task-1/actions/runs", auth(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(f.runs))
	}))
	mux.HandleFunc("GET /api/v1/repos/iris/task-1/actions/runs/{id}/jobs", auth(func(w http.ResponseWriter, r *http.Request) {
		if f.jobsCode != 0 {
			w.WriteHeader(f.jobsCode)
			return
		}
		_, _ = w.Write([]byte(f.jobs))
	}))
	mux.HandleFunc("GET /api/v1/repos/iris/task-1/actions/jobs/{id}/logs", auth(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(f.log))
	}))
	return mux
}

func newClient(t *testing.T, f *fakeGitea) *Client {
	srv := httptest.NewServer(f.handler(t))
	t.Cleanup(srv.Close)
	return &Client{BaseURL: srv.URL, Token: "secret", Org: "iris"}
}

func TestEnsureRepoIsIdempotent(t *testing.T) {
	c := newClient(t, &fakeGitea{})
	for i := 0; i < 2; i++ {
		if err := c.EnsureRepo(context.Background(), "task-1"); err != nil {
			t.Fatalf("呼び出し %d: %v", i, err)
		}
	}
	if err := c.DeleteRepo(context.Background(), "task-1"); err != nil {
		t.Fatal(err)
	}
	bad := &Client{BaseURL: c.BaseURL, Token: "wrong", Org: "iris"}
	if err := bad.EnsureRepo(context.Background(), "task-1"); err == nil {
		t.Fatal("不正なトークンで成功した")
	}
}

func TestCheckPendingUntilCompleted(t *testing.T) {
	f := &fakeGitea{runs: `{"workflow_runs":[]}`}
	c := newClient(t, f)
	expect := ci.Expect{SHA: sha, Tests: 2}
	out, err := c.Check(context.Background(), "task-1", expect)
	if err != nil || !out.Pending {
		t.Fatalf("実行がなければ Pending: %+v %v", out, err)
	}
	f.runs = fmt.Sprintf(`{"workflow_runs":[{"id":3,"head_sha":%q,"status":"in_progress","conclusion":""}]}`, sha)
	if out, _ := c.Check(context.Background(), "task-1", expect); !out.Pending {
		t.Fatal("実行中は Pending")
	}
}

func TestCheckJudgesCompletedRun(t *testing.T) {
	f := &fakeGitea{
		runs: fmt.Sprintf(`{"workflow_runs":[{"id":7,"head_sha":"f%s","status":"completed","conclusion":"success"},{"id":9,"head_sha":%q,"status":"completed","conclusion":"failure"}]}`, sha[1:], sha),
		jobs: `{"jobs":[{"id":11,"status":"completed","conclusion":"failure"}]}`,
		log:  "TAP version 13\n# tests 2\n# pass 0\n# fail 2\n",
	}
	c := newClient(t, f)
	out, err := c.Check(context.Background(), "task-1", ci.Expect{SHA: sha, Tests: 2})
	if err != nil {
		t.Fatal(err)
	}
	if out.Verdict != ci.Failed || out.Report.RunID != 9 || out.Report.JobID != 11 {
		t.Fatalf("別 SHA の実行を混同している、または判定が違う: %+v", out)
	}

	f.runs = fmt.Sprintf(`{"workflow_runs":[{"id":12,"head_sha":%q,"status":"completed","conclusion":"success"}]}`, sha)
	f.jobs = `{"jobs":[{"id":13,"status":"completed","conclusion":"success"}]}`
	f.log = "TAP version 13\n# tests 2\n# pass 2\n# fail 0\n"
	out, err = c.Check(context.Background(), "task-1", ci.Expect{SHA: sha, Tests: 2})
	if err != nil || out.Verdict != ci.Passed {
		t.Fatalf("成功: %+v %v", out, err)
	}
}

func TestCheckRejectsMultipleJobs(t *testing.T) {
	f := &fakeGitea{
		runs: fmt.Sprintf(`{"workflow_runs":[{"id":9,"head_sha":%q,"status":"completed","conclusion":"success"}]}`, sha),
		jobs: `{"jobs":[{"id":1},{"id":2}]}`,
	}
	out, err := newClient(t, f).Check(context.Background(), "task-1", ci.Expect{SHA: sha, Tests: 2})
	if err != nil || out.Verdict != ci.Invalid {
		t.Fatalf("ジョブが複数なら Invalid: %+v %v", out, err)
	}
}

func git(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@example.invalid", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@example.invalid")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func TestPushSendsHeadToBranchWithoutLeakingToken(t *testing.T) {
	root := t.TempDir()
	bare := filepath.Join(root, "iris", "task-1.git")
	if err := os.MkdirAll(bare, 0o755); err != nil {
		t.Fatal(err)
	}
	git(t, bare, "init", "--bare", "-b", "main")

	work := filepath.Join(root, "work")
	if err := os.MkdirAll(work, 0o755); err != nil {
		t.Fatal(err)
	}
	git(t, work, "init", "-b", "main")
	if err := os.WriteFile(filepath.Join(work, "a.txt"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	git(t, work, "add", ".")
	git(t, work, "commit", "-m", "init")
	head := git(t, work, "rev-parse", "HEAD")

	c := &Client{BaseURL: "file://" + root, Token: "secret", Org: "iris"}
	if err := c.Push(context.Background(), work, "task-1", "attempt-0"); err != nil {
		t.Fatal(err)
	}
	if got := git(t, bare, "rev-parse", "refs/heads/attempt-0"); got != head {
		t.Fatalf("push 先の SHA = %s, want %s", got, head)
	}

	missing := &Client{BaseURL: "file://" + root, Token: "secret", Org: "nope"}
	err := missing.Push(context.Background(), work, "task-1", "x")
	if err == nil {
		t.Fatal("存在しない宛先への push が成功した")
	}
	if strings.Contains(err.Error(), "secret") {
		t.Fatalf("エラーにトークンが含まれる: %v", err)
	}
}

func completedRun(status, conclusion string) string {
	return fmt.Sprintf(`{"workflow_runs":[{"id":9,"head_sha":%q,"status":%q,"conclusion":%q}]}`, sha, status, conclusion)
}

func TestCheckWaitsUntilBothRunAndJobAreCompleted(t *testing.T) {
	f := &fakeGitea{runs: completedRun("in_progress", "success"), log: "x"}
	c := newClient(t, f)
	expect := ci.Expect{SHA: sha, Tests: 2}
	if out, _ := c.Check(context.Background(), "task-1", expect); !out.Pending {
		t.Fatal("実行が完了前なら、結論があっても Pending")
	}
	f.runs = completedRun("completed", "success")
	f.jobs = `{"jobs":[{"id":11,"status":"in_progress","conclusion":""}]}`
	if out, _ := c.Check(context.Background(), "task-1", expect); !out.Pending {
		t.Fatal("ジョブが完了前なら Pending")
	}
}

func TestCheckRejectsARunAndJobThatDisagree(t *testing.T) {
	f := &fakeGitea{
		runs: completedRun("completed", "success"),
		jobs: `{"jobs":[{"id":11,"status":"completed","conclusion":"failure"}]}`,
		log:  "TAP version 13\n# tests 2\n# pass 2\n# fail 0\n",
	}
	out, err := newClient(t, f).Check(context.Background(), "task-1", ci.Expect{SHA: sha, Tests: 2})
	if err != nil || out.Verdict != ci.Invalid {
		t.Fatalf("実行が成功でジョブが失敗なら Invalid: %+v %v", out, err)
	}
}

func TestCheckReturnsTransientJobErrorsInsteadOfInvalid(t *testing.T) {
	f := &fakeGitea{runs: completedRun("completed", "success"), jobsCode: http.StatusBadGateway}
	out, err := newClient(t, f).Check(context.Background(), "task-1", ci.Expect{SHA: sha, Tests: 2})
	if err == nil || out.Verdict == ci.Invalid {
		t.Fatalf("一時的な障害は再試行できるエラーにする: %+v %v", out, err)
	}
}
