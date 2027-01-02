package approval

import (
	"context"
	_ "embed"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed 001_approvals.sql
var schema string

var ErrUnavailable = errors.New("approval unavailable")

type Store struct {
	pool *pgxpool.Pool
}

func Open(ctx context.Context, url string) (*Store, error) {
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		return nil, err
	}
	// 初回起動が重なっても、同じ表の作成が競合しないようにする。
	err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtext('iris_approvals'))"); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, schema)
		return err
	})
	if err != nil {
		pool.Close()
		return nil, fmt.Errorf("apply approval schema: %w", err)
	}
	return &Store{pool: pool}, nil
}

func (s *Store) Close() { s.pool.Close() }

const columns = `id, owner_id, task_id, run_id, attempt, repository_id, repository, branch,
    base_sha, head_sha, ci_run_id, ci_job_id, workflow_sha, tests, expires_at`

func (s *Store) Create(ctx context.Context, a Approval) error {
	if !a.Valid() {
		return errors.New("invalid approval")
	}
	return requireOne(s.pool.Exec(ctx, `INSERT INTO iris_approvals (`+columns+`)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT (id) DO NOTHING`,
		a.ID, a.OwnerID, a.TaskID, a.RunID, a.Attempt, a.RepositoryID, a.Repository, a.Branch,
		a.BaseSHA, a.HeadSHA, a.CIRunID, a.CIJobID, a.WorkflowSHA, a.Tests, a.ExpiresAt))
}

func requireOne(tag pgconn.CommandTag, err error) error {
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return ErrUnavailable
	}
	return nil
}

const active = `id = $1 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > clock_timestamp()`
const readActive = `SELECT ` + columns + ` FROM iris_approvals WHERE ` + active

func scan(row pgx.Row) (Approval, error) {
	var a Approval
	err := row.Scan(&a.ID, &a.OwnerID, &a.TaskID, &a.RunID, &a.Attempt, &a.RepositoryID, &a.Repository, &a.Branch,
		&a.BaseSHA, &a.HeadSHA, &a.CIRunID, &a.CIJobID, &a.WorkflowSHA, &a.Tests, &a.ExpiresAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return Approval{}, ErrUnavailable
	}
	if err != nil {
		return Approval{}, err
	}
	a.ExpiresAt = a.ExpiresAt.UTC()
	return a, nil
}

func (s *Store) Get(ctx context.Context, id string) (Approval, error) {
	return scan(s.pool.QueryRow(ctx, readActive+" AND reserved_at IS NULL", id))
}

// Reserve は再照会の前に承認を確保する。取消に失敗しても、返した関数以外からは消費できない。
func (s *Store) Reserve(ctx context.Context, expected Approval) (func(context.Context) error, error) {
	err := requireOne(s.pool.Exec(ctx, `UPDATE iris_approvals SET reserved_at = clock_timestamp()
        WHERE `+active+` AND owner_id = $2 AND reserved_at IS NULL`, expected.ID, expected.OwnerID))
	if err != nil {
		return nil, err
	}
	return func(ctx context.Context) error { return s.consume(ctx, expected, true) }, nil
}

// Consume は確保されていない承認だけを消費する。
func (s *Store) Consume(ctx context.Context, expected Approval) error {
	return s.consume(ctx, expected, false)
}

func (s *Store) consume(ctx context.Context, expected Approval, reserved bool) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		current, err := scan(tx.QueryRow(ctx, readActive+" AND (reserved_at IS NOT NULL) = $2 FOR UPDATE", expected.ID, reserved))
		if err != nil {
			return err
		}
		expected.ExpiresAt = expected.ExpiresAt.UTC().Truncate(time.Microsecond)
		if current != expected || !current.Valid() {
			return ErrUnavailable
		}
		// ロック待ちの間に期限を過ぎた場合も拒否する。
		return requireOne(tx.Exec(ctx, `UPDATE iris_approvals SET consumed_at = clock_timestamp() WHERE `+active, current.ID))
	})
}

func (s *Store) Revoke(ctx context.Context, id, ownerID string) error {
	return requireOne(s.pool.Exec(ctx, `UPDATE iris_approvals SET revoked_at = clock_timestamp() WHERE `+active+` AND owner_id = $2`, id, ownerID))
}
