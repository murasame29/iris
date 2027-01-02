package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/utils/ptr"
	"sigs.k8s.io/controller-runtime/pkg/client"

	irisv1 "github.com/murasame29/iris/controlplane/api/v1alpha1"
)

var (
	idPattern   = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$`)
	repoPattern = regexp.MustCompile(`^[A-Za-z0-9._-]{1,100}/[A-Za-z0-9._-]{1,100}$`)
	shaPattern  = regexp.MustCompile(`^[a-f0-9]{40}$`)
)

const (
	maxBody        = 16 << 10
	maxInstruction = 8 << 10
)

// Server は単一ユーザー向けの API。OwnerID 以外の呼び出しは拒否する。
type Server struct {
	Client    client.Client
	Namespace string
	OwnerID   Actor
	Auth      Authenticator
	Authz     Authorizer
	Audit     Auditor
	RunTTL    time.Duration

	Now             func() time.Time
	PollInterval    time.Duration
	RecheckInterval time.Duration
	Log             *slog.Logger
}

func (s *Server) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

func (s *Server) log() *slog.Logger {
	if s.Log != nil {
		return s.Log
	}
	return slog.Default()
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /tasks", s.guard(s.createTask))
	mux.HandleFunc("GET /tasks/{taskId}", s.guard(s.getTask))
	mux.HandleFunc("POST /tasks/{taskId}/runs", s.guard(s.createRun))
	mux.HandleFunc("GET /tasks/{taskId}/runs/{runId}", s.guard(s.getRun))
	mux.HandleFunc("POST /tasks/{taskId}/runs/{runId}/cancel", s.guard(s.cancelRun))
	mux.HandleFunc("GET /tasks/{taskId}/runs/{runId}/events", s.guard(s.events))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.URL.RawQuery != "" {
			writeError(w, http.StatusBadRequest, "invalid")
			return
		}
		mux.ServeHTTP(w, r)
	})
}

type handler func(w http.ResponseWriter, r *http.Request, id Identity)

// guard は認証と所有者の確認を行う。
func (s *Server) guard(h handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id, ok, err := s.Auth.Authenticate(r)
		switch {
		case err != nil:
			s.log().Error("authenticate", "error", err)
			writeError(w, http.StatusServiceUnavailable, "unavailable")
		case !ok:
			writeError(w, http.StatusUnauthorized, "unauthenticated")
		case id.Actor != s.OwnerID:
			writeError(w, http.StatusForbidden, "forbidden")
		default:
			h(w, r, id)
		}
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, map[string]string{"error": code})
}

func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	if ct := strings.ToLower(strings.ReplaceAll(r.Header.Get("Content-Type"), " ", "")); ct != "application/json" && ct != "application/json;charset=utf-8" {
		return false
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBody))
	dec.DisallowUnknownFields()
	if dec.Decode(v) != nil {
		return false
	}
	// 末尾に余分なデータや読み取りエラーがあれば拒否する。
	var extra json.RawMessage
	return dec.Decode(&extra) == io.EOF
}

// authorize は認可を確認し、結果を監査に残す。照会の失敗は拒否として扱う。
// 状態を変える操作では、監査に書けないときも拒否する。
func (s *Server) authorize(r *http.Request, id Identity, check Check, mutating bool) (allowed bool, unavailable bool) {
	check.Identity = id
	ok, err := s.Authz.Authorize(r.Context(), check)
	reason := ""
	switch {
	case err != nil:
		s.log().Error("authorize", "operation", check.Operation, "error", err)
		ok, reason = false, "lookup_failed"
	case !ok:
		reason = "denied"
	}
	auditErr := s.Audit.Record(r.Context(), AuditEvent{
		Actor: id.Actor, Operation: check.Operation, Repository: check.Repository,
		TaskID: check.TaskID, RunID: check.RunID, Allowed: ok, Reason: reason,
	})
	if auditErr != nil {
		s.log().Error("audit", "operation", check.Operation, "error", auditErr)
		if mutating {
			return false, true
		}
	}
	return ok, err != nil
}

func (s *Server) deny(w http.ResponseWriter, unavailable bool) {
	if unavailable {
		writeError(w, http.StatusServiceUnavailable, "unavailable")
		return
	}
	writeError(w, http.StatusForbidden, "forbidden")
}

func (s *Server) createTask(w http.ResponseWriter, r *http.Request, id Identity) {
	var in struct {
		TaskID     string `json:"taskId"`
		Repository string `json:"repository"`
	}
	if !decode(w, r, &in) || !idPattern.MatchString(in.TaskID) || !repoPattern.MatchString(in.Repository) {
		writeError(w, http.StatusBadRequest, "invalid")
		return
	}
	if ok, unavailable := s.authorize(r, id, Check{Operation: OpCreateTask, TaskID: in.TaskID, Repository: in.Repository}, true); !ok {
		s.deny(w, unavailable)
		return
	}
	task := &irisv1.Task{
		ObjectMeta: metav1.ObjectMeta{Name: in.TaskID, Namespace: s.Namespace},
		Spec:       irisv1.TaskSpec{OwnerID: string(id.Actor), Repository: in.Repository},
	}
	if err := s.Client.Create(r.Context(), task); err != nil {
		s.createFailed(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]string{"taskId": in.TaskID, "repository": in.Repository})
}

func (s *Server) createFailed(w http.ResponseWriter, err error) {
	if apierrors.IsAlreadyExists(err) {
		writeError(w, http.StatusConflict, "conflict")
		return
	}
	s.log().Error("create", "error", err)
	writeError(w, http.StatusServiceUnavailable, "unavailable")
}

func (s *Server) loadTask(ctx context.Context, taskID string, id Identity) (*irisv1.Task, error) {
	var task irisv1.Task
	if err := s.Client.Get(ctx, types.NamespacedName{Namespace: s.Namespace, Name: taskID}, &task); err != nil {
		return nil, err
	}
	if task.Spec.OwnerID != string(id.Actor) {
		return nil, apierrors.NewNotFound(irisv1.GroupVersion.WithResource("tasks").GroupResource(), taskID)
	}
	return &task, nil
}

func (s *Server) loadRun(ctx context.Context, taskID, runID string, id Identity) (*irisv1.Task, *irisv1.Run, error) {
	task, err := s.loadTask(ctx, taskID, id)
	if err != nil {
		return nil, nil, err
	}
	var run irisv1.Run
	if err := s.Client.Get(ctx, types.NamespacedName{Namespace: s.Namespace, Name: runID}, &run); err != nil {
		return nil, nil, err
	}
	if run.Spec.TaskName != taskID {
		return nil, nil, apierrors.NewNotFound(irisv1.GroupVersion.WithResource("runs").GroupResource(), runID)
	}
	return task, &run, nil
}

// lookupFailed は取得の失敗を 404 か 503 に対応させる。
func (s *Server) lookupFailed(w http.ResponseWriter, err error) {
	if apierrors.IsNotFound(err) {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	s.log().Error("lookup", "error", err)
	writeError(w, http.StatusServiceUnavailable, "unavailable")
}

func (s *Server) getTask(w http.ResponseWriter, r *http.Request, id Identity) {
	taskID := r.PathValue("taskId")
	if !idPattern.MatchString(taskID) {
		writeError(w, http.StatusBadRequest, "invalid")
		return
	}
	task, err := s.loadTask(r.Context(), taskID, id)
	if err != nil {
		s.lookupFailed(w, err)
		return
	}
	if ok, unavailable := s.authorize(r, id, Check{Operation: OpGetTask, TaskID: taskID, Repository: task.Spec.Repository}, false); !ok {
		s.deny(w, unavailable)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"taskId": taskID, "repository": task.Spec.Repository})
}

func (s *Server) createRun(w http.ResponseWriter, r *http.Request, id Identity) {
	taskID := r.PathValue("taskId")
	var in struct {
		RunID       string `json:"runId"`
		BaseSHA     string `json:"baseSha"`
		Instruction string `json:"instruction"`
	}
	if !idPattern.MatchString(taskID) || !decode(w, r, &in) || !idPattern.MatchString(in.RunID) ||
		!shaPattern.MatchString(in.BaseSHA) || in.Instruction == "" || len(in.Instruction) > maxInstruction {
		writeError(w, http.StatusBadRequest, "invalid")
		return
	}
	task, err := s.loadTask(r.Context(), taskID, id)
	if err != nil {
		s.lookupFailed(w, err)
		return
	}
	check := Check{Operation: OpCreateRun, TaskID: taskID, RunID: in.RunID, BaseSHA: in.BaseSHA, Repository: task.Spec.Repository}
	if ok, unavailable := s.authorize(r, id, check, true); !ok {
		s.deny(w, unavailable)
		return
	}
	run := &irisv1.Run{
		ObjectMeta: metav1.ObjectMeta{
			Name: in.RunID, Namespace: s.Namespace,
			Labels: map[string]string{"iris.murasame29.dev/task": taskID},
		},
		Spec: irisv1.RunSpec{
			TaskName:    taskID,
			BaseSHA:     in.BaseSHA,
			Instruction: in.Instruction,
			Deadline:    metav1.NewTime(s.now().Add(s.RunTTL)),
			MaxRepairs:  ptr.To(int32(1)),
			CI:          task.Spec.CI.DeepCopy(),
		},
	}
	if err := s.Client.Create(r.Context(), run); err != nil {
		s.createFailed(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, snapshot(run))
}

type runSnapshot struct {
	TaskID  string `json:"taskId"`
	RunID   string `json:"runId"`
	BaseSHA string `json:"baseSha"`
	State   string `json:"state"`
	Attempt *int32 `json:"attempt"`
	Reason  string `json:"reason,omitempty"`
}

func snapshot(run *irisv1.Run) runSnapshot {
	state := strings.ToLower(string(run.Status.Phase))
	if state == "" {
		state = "queued"
	}
	reason := ""
	// 修正ループの結果（Result）を、Sandbox の状態（SandboxReady）より優先する。
	for _, typ := range []string{"SandboxReady", "Result"} {
		for _, c := range run.Status.Conditions {
			if c.Type == typ && c.Status == metav1.ConditionFalse {
				reason = c.Reason
			}
		}
	}
	return runSnapshot{
		TaskID: run.Spec.TaskName, RunID: run.Name, BaseSHA: run.Spec.BaseSHA,
		State: state, Attempt: run.Status.Attempt, Reason: reason,
	}
}

func terminal(run *irisv1.Run) bool {
	switch run.Status.Phase {
	case irisv1.RunSucceeded, irisv1.RunFailed, irisv1.RunCancelled:
		return true
	}
	return false
}

func (s *Server) getRun(w http.ResponseWriter, r *http.Request, id Identity) {
	taskID, runID := r.PathValue("taskId"), r.PathValue("runId")
	if !idPattern.MatchString(taskID) || !idPattern.MatchString(runID) {
		writeError(w, http.StatusBadRequest, "invalid")
		return
	}
	task, run, err := s.loadRun(r.Context(), taskID, runID, id)
	if err != nil {
		s.lookupFailed(w, err)
		return
	}
	if ok, unavailable := s.authorize(r, id, Check{Operation: OpGetRun, TaskID: taskID, RunID: runID, Repository: task.Spec.Repository}, false); !ok {
		s.deny(w, unavailable)
		return
	}
	writeJSON(w, http.StatusOK, snapshot(run))
}

func (s *Server) cancelRun(w http.ResponseWriter, r *http.Request, id Identity) {
	taskID, runID := r.PathValue("taskId"), r.PathValue("runId")
	if !idPattern.MatchString(taskID) || !idPattern.MatchString(runID) {
		writeError(w, http.StatusBadRequest, "invalid")
		return
	}
	task, run, err := s.loadRun(r.Context(), taskID, runID, id)
	if err != nil {
		s.lookupFailed(w, err)
		return
	}
	if ok, unavailable := s.authorize(r, id, Check{Operation: OpCancel, TaskID: taskID, RunID: runID, Repository: task.Spec.Repository}, true); !ok {
		s.deny(w, unavailable)
		return
	}
	// 取得後に Controller が状態を変えた場合に備え、resourceVersion を条件にして更新する。
	for attempt := 0; ; attempt++ {
		if terminal(run) {
			writeError(w, http.StatusConflict, "conflict")
			return
		}
		patch := client.MergeFromWithOptions(run.DeepCopy(), client.MergeFromWithOptimisticLock{})
		run.Spec.Cancel = true
		err := s.Client.Patch(r.Context(), run, patch)
		if err == nil {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if !apierrors.IsConflict(err) || attempt >= 3 {
			s.lookupFailed(w, err)
			return
		}
		pinned := run.UID
		if _, run, err = s.loadRun(r.Context(), taskID, runID, id); err != nil || run.UID != pinned {
			s.lookupFailed(w, apierrors.NewNotFound(irisv1.GroupVersion.WithResource("runs").GroupResource(), runID))
			return
		}
	}
}

// events は状態の変化を SSE で配信する。配信のたびと一定間隔で認可を再確認し、
// 拒否または照会の失敗で接続を閉じる。
func (s *Server) events(w http.ResponseWriter, r *http.Request, id Identity) {
	taskID, runID := r.PathValue("taskId"), r.PathValue("runId")
	if !idPattern.MatchString(taskID) || !idPattern.MatchString(runID) {
		writeError(w, http.StatusBadRequest, "invalid")
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "unavailable")
		return
	}
	task, run, err := s.loadRun(r.Context(), taskID, runID, id)
	if err != nil {
		s.lookupFailed(w, err)
		return
	}
	check := Check{Operation: OpGetRun, TaskID: taskID, RunID: runID, Repository: task.Spec.Repository}
	if allowed, unavailable := s.authorize(r, id, check, false); !allowed {
		s.deny(w, unavailable)
		return
	}
	// 接続した時点の Task と Run を固定し、削除・再作成や付け替えがあれば配信を止める。
	pinnedTask, pinnedRun := task.UID, run.UID
	sameTarget := func(t *irisv1.Task, cur *irisv1.Run) bool {
		return t.UID == pinnedTask && t.Spec.OwnerID == string(id.Actor) && t.Spec.Repository == task.Spec.Repository &&
			cur.UID == pinnedRun && cur.Spec.TaskName == taskID
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Connection", "keep-alive")
	w.WriteHeader(http.StatusOK)

	poll, recheck := s.PollInterval, s.RecheckInterval
	if poll <= 0 {
		poll = time.Second
	}
	if recheck <= 0 {
		recheck = 5 * time.Second
	}
	mayRead := func() bool {
		ok, err := s.Authz.Authorize(r.Context(), Check{
			Identity: id, Operation: OpGetRun, TaskID: taskID, RunID: runID, Repository: task.Spec.Repository,
		})
		if err != nil || !ok {
			reason := "denied"
			if err != nil {
				reason = "lookup_failed"
			}
			_ = s.Audit.Record(context.WithoutCancel(r.Context()), AuditEvent{
				Actor: id.Actor, Operation: OpGetRun, Repository: task.Spec.Repository,
				TaskID: taskID, RunID: runID, Allowed: false, Reason: reason,
			})
			return false
		}
		return true
	}

	last := ""
	send := func(run *irisv1.Run) bool {
		data, _ := json.Marshal(snapshot(run))
		if string(data) == last {
			return true
		}
		if !mayRead() {
			return false
		}
		last = string(data)
		_, err := fmt.Fprintf(w, "event: state\ndata: %s\n\n", data)
		flusher.Flush()
		return err == nil
	}
	if !send(run) || terminal(run) {
		return
	}

	pollTick := time.NewTicker(poll)
	defer pollTick.Stop()
	recheckTick := time.NewTicker(recheck)
	defer recheckTick.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-recheckTick.C:
			curTask, curRun, err := s.loadRun(r.Context(), taskID, runID, id)
			if err != nil || !sameTarget(curTask, curRun) || !mayRead() {
				return
			}
			_, _ = fmt.Fprint(w, ": keepalive\n\n")
			flusher.Flush()
		case <-pollTick.C:
			var cur irisv1.Run
			if err := s.Client.Get(r.Context(), types.NamespacedName{Namespace: s.Namespace, Name: runID}, &cur); err != nil {
				if !errors.Is(err, context.Canceled) {
					s.log().Error("events lookup", "error", err)
				}
				return
			}
			if cur.UID != pinnedRun || cur.Spec.TaskName != taskID {
				return
			}
			if !send(&cur) || terminal(&cur) {
				return
			}
		}
	}
}
