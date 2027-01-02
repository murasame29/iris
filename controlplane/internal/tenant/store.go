// Package tenant はテナント、ユーザー、所属、リポジトリ連携を PostgreSQL に持つ。設計は docs/adr/0004-tenancy.md。
package tenant

import (
	"context"
	_ "embed"
	"errors"
	"fmt"
	"regexp"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed 001_tenant.sql
var schema string

type Role string

const (
	RoleOwner  Role = "owner"
	RoleMember Role = "member"
)

var (
	// ErrDenied は所属もリポジトリ連携もない、または存在しない対象への要求。理由は区別しない。
	ErrDenied  = errors.New("tenant: denied")
	ErrInvalid = errors.New("tenant: invalid argument")

	tenantPattern = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$`)
	repoPattern   = regexp.MustCompile(`^[A-Za-z0-9._-]{1,100}/[A-Za-z0-9._-]{1,100}$`)
)

// Store は GitHub のユーザー ID を本人の識別子とする。トークンは保存しない。
type Store struct {
	Pool *pgxpool.Pool
}

// Open は接続し、スキーマを冪等に適用する。
func Open(ctx context.Context, url string) (*Store, error) {
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		return nil, err
	}
	s := &Store{Pool: pool}
	if err := s.Migrate(ctx); err != nil {
		pool.Close()
		return nil, err
	}
	return s, nil
}

func (s *Store) Close() { s.Pool.Close() }

func (s *Store) Migrate(ctx context.Context) error {
	if _, err := s.Pool.Exec(ctx, schema); err != nil {
		return fmt.Errorf("apply tenant schema: %w", err)
	}
	return nil
}

func (s *Store) CreateTenant(ctx context.Context, id, name string) error {
	if !tenantPattern.MatchString(id) || name == "" {
		return ErrInvalid
	}
	_, err := s.Pool.Exec(ctx, `INSERT INTO iris_tenants (id, name) VALUES ($1, $2)`, id, name)
	return err
}

// DeleteTenant はテナントと、所属・リポジトリ連携を物理削除する。
func (s *Store) DeleteTenant(ctx context.Context, id string) error {
	_, err := s.Pool.Exec(ctx, `DELETE FROM iris_tenants WHERE id = $1`, id)
	return err
}

// UpsertUser は GitHub のユーザー ID で登録し、login だけを更新する。
func (s *Store) UpsertUser(ctx context.Context, githubID int64, login string) error {
	if githubID <= 0 || login == "" {
		return ErrInvalid
	}
	_, err := s.Pool.Exec(ctx,
		`INSERT INTO iris_users (github_id, login) VALUES ($1, $2)
		 ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login`, githubID, login)
	return err
}

// DeleteUser はユーザーと全テナントの所属を物理削除する。
func (s *Store) DeleteUser(ctx context.Context, githubID int64) error {
	_, err := s.Pool.Exec(ctx, `DELETE FROM iris_users WHERE github_id = $1`, githubID)
	return err
}

// AddMembership は所属を追加する。既存の所属は役割を更新する。
func (s *Store) AddMembership(ctx context.Context, tenantID string, githubID int64, role Role) error {
	if role != RoleOwner && role != RoleMember {
		return ErrInvalid
	}
	_, err := s.Pool.Exec(ctx,
		`INSERT INTO iris_memberships (tenant_id, github_id, role) VALUES ($1, $2, $3)
		 ON CONFLICT (tenant_id, github_id) DO UPDATE SET role = EXCLUDED.role`, tenantID, githubID, string(role))
	return err
}

// RemoveMembership は所属を物理削除する。存在しなくてもエラーにしない。
func (s *Store) RemoveMembership(ctx context.Context, tenantID string, githubID int64) error {
	_, err := s.Pool.Exec(ctx,
		`DELETE FROM iris_memberships WHERE tenant_id = $1 AND github_id = $2`, tenantID, githubID)
	return err
}

// AddRepository はテナントが使えるリポジトリを追加する。名前は小文字に正規化する。
func (s *Store) AddRepository(ctx context.Context, tenantID, repository string, addedBy int64) error {
	if !repoPattern.MatchString(repository) {
		return ErrInvalid
	}
	_, err := s.Pool.Exec(ctx,
		`INSERT INTO iris_tenant_repositories (tenant_id, repository, added_by) VALUES ($1, $2, $3)
		 ON CONFLICT (tenant_id, repository) DO NOTHING`, tenantID, strings.ToLower(repository), addedBy)
	return err
}

func (s *Store) RemoveRepository(ctx context.Context, tenantID, repository string) error {
	_, err := s.Pool.Exec(ctx,
		`DELETE FROM iris_tenant_repositories WHERE tenant_id = $1 AND repository = $2`,
		tenantID, strings.ToLower(repository))
	return err
}

// Role は所属の役割を返す。所属がなければ ErrDenied。
func (s *Store) Role(ctx context.Context, tenantID string, githubID int64) (Role, error) {
	var role string
	err := s.Pool.QueryRow(ctx,
		`SELECT role FROM iris_memberships WHERE tenant_id = $1 AND github_id = $2`, tenantID, githubID).Scan(&role)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrDenied
	}
	if err != nil {
		return "", err
	}
	return Role(role), nil
}

// Authorize は actor が tenant の所属者で、repository が同じ tenant に連携されているときだけ nil を返す。
// 毎回 DB を引き、結果を保持しない。DB エラーは拒否として扱うこと。
func (s *Store) Authorize(ctx context.Context, githubID int64, tenantID, repository string) error {
	var ok bool
	err := s.Pool.QueryRow(ctx,
		`SELECT EXISTS (
		   SELECT 1 FROM iris_memberships m
		   JOIN iris_tenant_repositories r ON r.tenant_id = m.tenant_id
		   WHERE m.tenant_id = $1 AND m.github_id = $2 AND r.repository = $3)`,
		tenantID, githubID, strings.ToLower(repository)).Scan(&ok)
	if err != nil {
		return err
	}
	if !ok {
		return ErrDenied
	}
	return nil
}
