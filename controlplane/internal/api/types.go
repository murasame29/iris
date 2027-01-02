// Package api は Task と Run を操作する HTTP API。認証と認可は注入された実装に委ねる。
package api

import (
	"context"
	"net/http"
)

type Actor string

// Identity は認証済みの呼び出し元。Token は認可の照会にだけ使い、保存もログ出力もしない。
type Identity struct {
	Actor Actor
	Token string
}

type Authenticator interface {
	// 未認証なら ok=false を返す。照会の失敗は err で返す。
	Authenticate(r *http.Request) (id Identity, ok bool, err error)
}

type Operation string

const (
	OpCreateTask Operation = "createTask"
	OpGetTask    Operation = "getTask"
	OpCreateRun  Operation = "createRun"
	OpGetRun     Operation = "getRun"
	OpCancel     Operation = "cancel"
)

type Check struct {
	Identity   Identity
	Operation  Operation
	Repository string
	TaskID     string
	RunID      string
	BaseSHA    string
}

type Authorizer interface {
	// 許可されないときは false を返す。照会の失敗は err で返し、呼び出し側は拒否として扱う。
	Authorize(ctx context.Context, check Check) (bool, error)
}

type AuditEvent struct {
	Actor      Actor
	Operation  Operation
	Repository string
	TaskID     string
	RunID      string
	Allowed    bool
	Reason     string
}

type Auditor interface {
	Record(ctx context.Context, event AuditEvent) error
}
