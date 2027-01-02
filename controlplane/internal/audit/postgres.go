// Package audit は認可の結果を PostgreSQL に記録する。
package audit

import (
	"context"
	_ "embed"
	"fmt"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/murasame29/iris/controlplane/internal/api"
)

//go:embed 001_audit.sql
var schema string

type Postgres struct {
	Pool *pgxpool.Pool
}

// Open は接続し、監査表を作成する。
func Open(ctx context.Context, url string) (*Postgres, error) {
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		return nil, err
	}
	if _, err := pool.Exec(ctx, schema); err != nil {
		pool.Close()
		return nil, fmt.Errorf("apply audit schema: %w", err)
	}
	return &Postgres{Pool: pool}, nil
}

func (p *Postgres) Close() { p.Pool.Close() }

func (p *Postgres) Record(ctx context.Context, e api.AuditEvent) error {
	_, err := p.Pool.Exec(ctx,
		`INSERT INTO iris_audit (actor, operation, repository, task_id, run_id, allowed, reason)
		 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
		string(e.Actor), string(e.Operation), e.Repository, e.TaskID, e.RunID, e.Allowed, e.Reason)
	return err
}
