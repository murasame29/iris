package api

import (
	"bufio"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/utils/ptr"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	irisv1 "github.com/murasame29/iris/controlplane/api/v1alpha1"
)

const (
	owner = "1001"
	sha   = "0123456789abcdef0123456789abcdef01234567"
)

type fakeAuth struct{}

func (fakeAuth) Authenticate(r *http.Request) (Identity, bool, error) {
	switch r.Header.Get("Authorization") {
	case "Bearer owner":
		return Identity{Actor: owner, Token: "owner"}, true, nil
	case "Bearer other":
		return Identity{Actor: "2002", Token: "other"}, true, nil
	case "Bearer broken":
		return Identity{}, false, errors.New("github unavailable")
	}
	return Identity{}, false, nil
}

type fakeAuthz struct {
	mu   sync.Mutex
	deny bool
	fail bool
	seen []Check
}

func (a *fakeAuthz) set(deny, fail bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.deny, a.fail = deny, fail
}

func (a *fakeAuthz) Authorize(_ context.Context, c Check) (bool, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.seen = append(a.seen, c)
	if a.fail {
		return false, errors.New("lookup failed")
	}
	return !a.deny, nil
}

type fakeAudit struct {
	mu     sync.Mutex
	events []AuditEvent
	fail   bool
}

func (a *fakeAudit) Record(_ context.Context, e AuditEvent) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.fail {
		return errors.New("db down")
	}
	a.events = append(a.events, e)
	return nil
}

func (a *fakeAudit) last() AuditEvent {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.events[len(a.events)-1]
}

type env struct {
	srv   *httptest.Server
	k8s   client.Client
	authz *fakeAuthz
	audit *fakeAudit
}

func newEnv(t *testing.T) *env { return newEnvWith(t, nil) }

// raceClient は Patch の直前に 1 度だけ hook を実行して、取得後の競合を再現する。
type raceClient struct {
	client.Client
	hook func()
}

func (c *raceClient) Patch(ctx context.Context, obj client.Object, patch client.Patch, opts ...client.PatchOption) error {
	if h := c.hook; h != nil {
		c.hook = nil
		h()
	}
	return c.Client.Patch(ctx, obj, patch, opts...)
}

func newEnvWith(t *testing.T, wrap func(client.Client) client.Client) *env {
	t.Helper()
	scheme := runtime.NewScheme()
	if err := irisv1.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	k8s := fake.NewClientBuilder().WithScheme(scheme).WithStatusSubresource(&irisv1.Run{}).Build()
	e := &env{k8s: k8s, authz: &fakeAuthz{}, audit: &fakeAudit{}}
	var served client.Client = k8s
	if wrap != nil {
		served = wrap(k8s)
	}
	s := &Server{
		Client: served, Namespace: "iris", OwnerID: owner, Auth: fakeAuth{}, Authz: e.authz, Audit: e.audit,
		RunTTL: time.Hour, PollInterval: 20 * time.Millisecond, RecheckInterval: 50 * time.Millisecond,
	}
	e.srv = httptest.NewServer(s.Handler())
	t.Cleanup(e.srv.Close)
	return e
}

func (e *env) do(t *testing.T, method, path, token, body string) (int, string) {
	t.Helper()
	req, _ := http.NewRequest(method, e.srv.URL+path, strings.NewReader(body))
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var sb strings.Builder
	_, _ = bufio.NewReader(resp.Body).WriteTo(&sb)
	return resp.StatusCode, sb.String()
}

func (e *env) seedTask(t *testing.T) {
	t.Helper()
	if code, body := e.do(t, "POST", "/tasks", "owner", `{"taskId":"t1","repository":"acme/app"}`); code != 201 {
		t.Fatalf("task: %d %s", code, body)
	}
}

func (e *env) seedRun(t *testing.T, id string) {
	t.Helper()
	body := `{"runId":"` + id + `","baseSha":"` + sha + `","instruction":"fix add()"}`
	if code, out := e.do(t, "POST", "/tasks/t1/runs", "owner", body); code != 201 {
		t.Fatalf("run: %d %s", code, out)
	}
}

func TestAuthenticationAndOwner(t *testing.T) {
	e := newEnv(t)
	for _, tc := range []struct {
		token string
		want  int
	}{{"", 401}, {"bad", 401}, {"other", 403}, {"broken", 503}} {
		if code, _ := e.do(t, "GET", "/tasks/t1", tc.token, ""); code != tc.want {
			t.Errorf("token %q: got %d, want %d", tc.token, code, tc.want)
		}
	}
}

func TestTaskAndRunLifecycle(t *testing.T) {
	e := newEnv(t)
	e.seedTask(t)
	if code, _ := e.do(t, "POST", "/tasks", "owner", `{"taskId":"t1","repository":"acme/app"}`); code != 409 {
		t.Fatalf("重複した Task は 409: %d", code)
	}
	e.seedRun(t, "r1")
	if code, _ := e.do(t, "POST", "/tasks/t1/runs", "owner", `{"runId":"r1","baseSha":"`+sha+`","instruction":"x"}`); code != 409 {
		t.Fatalf("重複した Run は 409: %d", code)
	}

	code, body := e.do(t, "GET", "/tasks/t1/runs/r1", "owner", "")
	if code != 200 || !strings.Contains(body, `"state":"queued"`) {
		t.Fatalf("get: %d %s", code, body)
	}
	if strings.Contains(body, "sandbox") || strings.Contains(body, "instruction") {
		t.Fatalf("内部情報を返している: %s", body)
	}

	var run irisv1.Run
	if err := e.k8s.Get(context.Background(), types.NamespacedName{Namespace: "iris", Name: "r1"}, &run); err != nil {
		t.Fatal(err)
	}
	if !run.Spec.Deadline.Time.After(time.Now().Add(50 * time.Minute)) {
		t.Fatalf("期限はサーバーが決める: %v", run.Spec.Deadline)
	}

	if code, _ := e.do(t, "POST", "/tasks/t1/runs/r1/cancel", "owner", `{}`); code != 204 {
		t.Fatalf("cancel: %d", code)
	}
	if err := e.k8s.Get(context.Background(), types.NamespacedName{Namespace: "iris", Name: "r1"}, &run); err != nil || !run.Spec.Cancel {
		t.Fatalf("spec.cancel が立っていない: %v", err)
	}
	run.Status.Phase = irisv1.RunCancelled
	if err := e.k8s.Status().Update(context.Background(), &run); err != nil {
		t.Fatal(err)
	}
	if code, _ := e.do(t, "POST", "/tasks/t1/runs/r1/cancel", "owner", `{}`); code != 409 {
		t.Fatalf("終了済みの cancel は 409: %d", code)
	}
}

func TestRunOfAnotherTaskIsNotFound(t *testing.T) {
	e := newEnv(t)
	e.seedTask(t)
	e.seedRun(t, "r1")
	if code, _ := e.do(t, "POST", "/tasks", "owner", `{"taskId":"t2","repository":"acme/other"}`); code != 201 {
		t.Fatal("t2")
	}
	if code, _ := e.do(t, "GET", "/tasks/t2/runs/r1", "owner", ""); code != 404 {
		t.Fatalf("別 Task 配下としての参照は 404: %d", code)
	}
}

func TestTaskOwnedByAnotherUserIsNotFound(t *testing.T) {
	e := newEnv(t)
	task := &irisv1.Task{Spec: irisv1.TaskSpec{OwnerID: "2002", Repository: "acme/app"}}
	task.Name, task.Namespace = "foreign", "iris"
	if err := e.k8s.Create(context.Background(), task); err != nil {
		t.Fatal(err)
	}
	if code, _ := e.do(t, "GET", "/tasks/foreign", "owner", ""); code != 404 {
		t.Fatalf("他人の Task は 404: %d", code)
	}
}

func TestAuthorizationDeniedAndLookupFailure(t *testing.T) {
	e := newEnv(t)
	e.seedTask(t)
	e.seedRun(t, "r1")

	e.authz.set(true, false)
	if code, _ := e.do(t, "GET", "/tasks/t1/runs/r1", "owner", ""); code != 403 {
		t.Fatalf("拒否: %d", code)
	}
	if ev := e.audit.last(); ev.Allowed || ev.Reason != "denied" {
		t.Fatalf("監査: %+v", ev)
	}
	e.authz.set(false, true)
	if code, _ := e.do(t, "GET", "/tasks/t1/runs/r1", "owner", ""); code != 503 {
		t.Fatalf("照会の失敗は 503: %d", code)
	}
	if ev := e.audit.last(); ev.Allowed || ev.Reason != "lookup_failed" {
		t.Fatalf("監査: %+v", ev)
	}
}

func TestMutationFailsClosedWhenAuditIsDown(t *testing.T) {
	e := newEnv(t)
	e.audit.fail = true
	if code, _ := e.do(t, "POST", "/tasks", "owner", `{"taskId":"t1","repository":"acme/app"}`); code != 503 {
		t.Fatalf("監査に書けない更新は 503: %d", code)
	}
	var task irisv1.Task
	err := e.k8s.Get(context.Background(), types.NamespacedName{Namespace: "iris", Name: "t1"}, &task)
	if err == nil {
		t.Fatal("監査に書けないのに Task を作成した")
	}
}

func TestStrictInput(t *testing.T) {
	e := newEnv(t)
	e.seedTask(t)
	for name, tc := range map[string]struct{ path, body string }{
		"unknown field":  {"/tasks", `{"taskId":"t9","repository":"acme/app","extra":1}`},
		"bad id":         {"/tasks", `{"taskId":"T_9","repository":"acme/app"}`},
		"bad repo":       {"/tasks", `{"taskId":"t9","repository":"acme"}`},
		"bad sha":        {"/tasks/t1/runs", `{"runId":"r9","baseSha":"abc","instruction":"x"}`},
		"no instruction": {"/tasks/t1/runs", `{"runId":"r9","baseSha":"` + sha + `","instruction":""}`},
		"query":          {"/tasks?x=1", `{"taskId":"t9","repository":"acme/app"}`},
	} {
		if code, _ := e.do(t, "POST", tc.path, "owner", tc.body); code != 400 {
			t.Errorf("%s: got %d, want 400", name, code)
		}
	}
}

func TestEventsStreamStopsAfterRevocation(t *testing.T) {
	e := newEnv(t)
	e.seedTask(t)
	e.seedRun(t, "r1")

	req, _ := http.NewRequest("GET", e.srv.URL+"/tasks/t1/runs/r1/events", nil)
	req.Header.Set("Authorization", "Bearer owner")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("status %d", resp.StatusCode)
	}
	r := bufio.NewReader(resp.Body)
	line, _ := r.ReadString('\n')
	if !strings.HasPrefix(line, "event: state") {
		t.Fatalf("最初のイベント: %q", line)
	}

	e.authz.set(true, false)
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			if _, err := r.ReadString('\n'); err != nil {
				return
			}
		}
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("権限を失った後も接続が閉じない")
	}
}

func TestEventsDeliversStateChangeThenClosesWhenTerminal(t *testing.T) {
	e := newEnv(t)
	e.seedTask(t)
	e.seedRun(t, "r1")

	req, _ := http.NewRequest("GET", e.srv.URL+"/tasks/t1/runs/r1/events", nil)
	req.Header.Set("Authorization", "Bearer owner")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()

	var run irisv1.Run
	if err := e.k8s.Get(context.Background(), types.NamespacedName{Namespace: "iris", Name: "r1"}, &run); err != nil {
		t.Fatal(err)
	}
	run.Status.Phase = irisv1.RunSucceeded
	run.Status.Attempt = ptr.To(int32(0))
	if err := e.k8s.Status().Update(context.Background(), &run); err != nil {
		t.Fatal(err)
	}

	var sb strings.Builder
	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _ = bufio.NewReader(resp.Body).WriteTo(&sb)
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("終了状態でも接続が閉じない")
	}
	if !strings.Contains(sb.String(), `"state":"succeeded"`) {
		t.Fatalf("終了状態が配信されていない: %q", sb.String())
	}
}

func TestCancelDoesNotWriteToARunThatFinishedDuringTheRequest(t *testing.T) {
	var race *raceClient
	e := newEnvWith(t, func(c client.Client) client.Client {
		race = &raceClient{Client: c}
		return race
	})
	e.seedTask(t)
	e.seedRun(t, "r1")
	race.hook = func() {
		var run irisv1.Run
		if err := e.k8s.Get(context.Background(), types.NamespacedName{Namespace: "iris", Name: "r1"}, &run); err != nil {
			t.Error(err)
			return
		}
		run.Status.Phase = irisv1.RunSucceeded
		if err := e.k8s.Status().Update(context.Background(), &run); err != nil {
			t.Error(err)
		}
	}
	if code, body := e.do(t, "POST", "/tasks/t1/runs/r1/cancel", "owner", `{}`); code != 409 {
		t.Fatalf("認可の最中に終了した Run への cancel は 409: %d %s", code, body)
	}
	var run irisv1.Run
	if err := e.k8s.Get(context.Background(), types.NamespacedName{Namespace: "iris", Name: "r1"}, &run); err != nil {
		t.Fatal(err)
	}
	if run.Spec.Cancel {
		t.Fatal("終了済みの Run に cancel を書き込んだ")
	}
}

func TestEventsStopWhenTheRunIsReplaced(t *testing.T) {
	e := newEnv(t)
	e.seedTask(t)
	e.seedRun(t, "r1")

	req, _ := http.NewRequest("GET", e.srv.URL+"/tasks/t1/runs/r1/events", nil)
	req.Header.Set("Authorization", "Bearer owner")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	r := bufio.NewReader(resp.Body)
	if line, _ := r.ReadString('\n'); !strings.HasPrefix(line, "event: state") {
		t.Fatalf("最初のイベント: %q", line)
	}

	ctx := context.Background()
	var old irisv1.Run
	if err := e.k8s.Get(ctx, types.NamespacedName{Namespace: "iris", Name: "r1"}, &old); err != nil {
		t.Fatal(err)
	}
	if err := e.k8s.Delete(ctx, &old); err != nil {
		t.Fatal(err)
	}
	replacement := &irisv1.Run{Spec: irisv1.RunSpec{
		TaskName: "t1", BaseSHA: "f" + sha[1:], Instruction: "other", Deadline: old.Spec.Deadline,
	}}
	replacement.Name, replacement.Namespace, replacement.UID = "r1", "iris", "replacement-uid"
	if err := e.k8s.Create(ctx, replacement); err != nil {
		t.Fatal(err)
	}

	var rest strings.Builder
	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _ = r.WriteTo(&rest)
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("Run が置き換わっても接続が閉じない")
	}
	if strings.Contains(rest.String(), "f"+sha[1:]) {
		t.Fatalf("置き換わった Run の状態を配信した: %q", rest.String())
	}
}

func TestTrailingJSONIsRejected(t *testing.T) {
	e := newEnv(t)
	for _, body := range []string{
		`{"taskId":"t9","repository":"acme/app"} {"x":1}`,
		`{"taskId":"t9","repository":"acme/app"}[`,
	} {
		if code, _ := e.do(t, "POST", "/tasks", "owner", body); code != 400 {
			t.Errorf("%q: got %d, want 400", body, code)
		}
	}
	if code, _ := e.do(t, "POST", "/tasks", "owner", `{"taskId":"t9","repository":"acme/app"}`+"\n"); code != 201 {
		t.Errorf("末尾の改行は許可する: %d", code)
	}
}

func TestRunInheritsTheTaskCIConfigurationOnlyWhenTheAdminSetIt(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()

	// API から作った Task は CI 設定を持たず、Run も持たない。
	e.seedTask(t)
	e.seedRun(t, "r1")
	var plain irisv1.Run
	if err := e.k8s.Get(ctx, types.NamespacedName{Namespace: "iris", Name: "r1"}, &plain); err != nil {
		t.Fatal(err)
	}
	if plain.Spec.CI != nil {
		t.Fatalf("API から作った Run が CI 設定を持つ: %+v", plain.Spec.CI)
	}

	// 入力で CI 設定を渡すことはできない。
	if code, _ := e.do(t, "POST", "/tasks", "owner", `{"taskId":"t3","repository":"acme/app","ci":{"repository":"x","tests":2}}`); code != 400 {
		t.Fatalf("Task の作成で CI 設定を受け付けた: %d", code)
	}

	// 管理側が設定した Task からの Run は CI 設定を引き継ぐ。
	task := &irisv1.Task{Spec: irisv1.TaskSpec{OwnerID: owner, Repository: "acme/app", CI: &irisv1.CISpec{Repository: "task-2", Tests: 2}}}
	task.Name, task.Namespace = "t2", "iris"
	if err := e.k8s.Create(ctx, task); err != nil {
		t.Fatal(err)
	}
	body := `{"runId":"r2","baseSha":"` + sha + `","instruction":"fix"}`
	if code, out := e.do(t, "POST", "/tasks/t2/runs", "owner", body); code != 201 {
		t.Fatalf("run: %d %s", code, out)
	}
	var withCI irisv1.Run
	if err := e.k8s.Get(ctx, types.NamespacedName{Namespace: "iris", Name: "r2"}, &withCI); err != nil {
		t.Fatal(err)
	}
	if withCI.Spec.CI == nil || withCI.Spec.CI.Repository != "task-2" || withCI.Spec.CI.Tests != 2 {
		t.Fatalf("CI 設定を引き継いでいない: %+v", withCI.Spec.CI)
	}
}
