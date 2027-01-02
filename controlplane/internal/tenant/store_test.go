package tenant

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	alice int64 = 1001
	bob   int64 = 1002
)

// 試験ごとに専用 schema を作り、他の試験と DB を共有しても干渉しないようにする。
func newStore(t *testing.T) *Store {
	t.Helper()
	url := os.Getenv("IRIS_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("IRIS_TEST_DATABASE_URL is not set")
	}
	ctx := context.Background()
	b := make([]byte, 6)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	schemaName := "tenant_test_" + hex.EncodeToString(b)
	admin, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, "CREATE SCHEMA "+schemaName); err != nil {
		t.Fatal(err)
	}
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		t.Fatal(err)
	}
	cfg.ConnConfig.RuntimeParams["search_path"] = schemaName
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		pool.Close()
		_, _ = admin.Exec(ctx, "DROP SCHEMA "+schemaName+" CASCADE")
		admin.Close()
	})
	s := &Store{Pool: pool}
	if err := s.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	return s
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// 2 テナント: t1 = alice + repo-a、t2 = bob + repo-b。
func seed(t *testing.T, s *Store) {
	t.Helper()
	ctx := context.Background()
	must(t, s.CreateTenant(ctx, "t1", "Tenant 1"))
	must(t, s.CreateTenant(ctx, "t2", "Tenant 2"))
	must(t, s.UpsertUser(ctx, alice, "alice"))
	must(t, s.UpsertUser(ctx, bob, "bob"))
	must(t, s.AddMembership(ctx, "t1", alice, RoleOwner))
	must(t, s.AddMembership(ctx, "t2", bob, RoleMember))
	must(t, s.AddRepository(ctx, "t1", "Acme/Repo-A", alice))
	must(t, s.AddRepository(ctx, "t2", "acme/repo-b", bob))
}

func TestMigrateIsIdempotent(t *testing.T) {
	s := newStore(t)
	must(t, s.Migrate(context.Background()))
}

func TestAuthorizeAllowsMemberOfOwningTenant(t *testing.T) {
	s := newStore(t)
	seed(t, s)
	ctx := context.Background()
	must(t, s.Authorize(ctx, alice, "t1", "acme/repo-a"))
	must(t, s.Authorize(ctx, alice, "t1", "ACME/Repo-A"))
	role, err := s.Role(ctx, "t1", alice)
	must(t, err)
	if role != RoleOwner {
		t.Fatalf("role = %q", role)
	}
}

func TestCrossTenantIsolation(t *testing.T) {
	s := newStore(t)
	seed(t, s)
	ctx := context.Background()
	cases := []struct {
		name   string
		actor  int64
		tenant string
		repo   string
	}{
		{"別テナントの所属者が自分のテナント名で他テナントのリポジトリを指す", bob, "t2", "acme/repo-a"},
		{"別テナントの所属者が他テナント名を指す", bob, "t1", "acme/repo-a"},
		{"所属者が他テナントのリポジトリを自分のテナント名で指す", alice, "t1", "acme/repo-b"},
		{"所属外のテナント名で自分のリポジトリを指す", alice, "t2", "acme/repo-a"},
		{"存在しないテナント", alice, "t9", "acme/repo-a"},
		{"未登録のユーザー", 424242, "t1", "acme/repo-a"},
	}
	for _, c := range cases {
		if err := s.Authorize(ctx, c.actor, c.tenant, c.repo); !errors.Is(err, ErrDenied) {
			t.Errorf("%s: err = %v, want ErrDenied", c.name, err)
		}
	}
	if _, err := s.Role(ctx, "t1", bob); !errors.Is(err, ErrDenied) {
		t.Errorf("Role(t1, bob) = %v, want ErrDenied", err)
	}
}

func TestSameRepositoryInTwoTenantsStaysSeparate(t *testing.T) {
	s := newStore(t)
	seed(t, s)
	ctx := context.Background()
	must(t, s.AddRepository(ctx, "t2", "acme/repo-a", bob))
	must(t, s.Authorize(ctx, bob, "t2", "acme/repo-a"))
	must(t, s.RemoveRepository(ctx, "t2", "acme/repo-a"))
	if err := s.Authorize(ctx, bob, "t2", "acme/repo-a"); !errors.Is(err, ErrDenied) {
		t.Fatalf("after remove: %v", err)
	}
	must(t, s.Authorize(ctx, alice, "t1", "acme/repo-a"))
}

func TestRemoveMembershipDeniesImmediately(t *testing.T) {
	s := newStore(t)
	seed(t, s)
	ctx := context.Background()
	must(t, s.Authorize(ctx, alice, "t1", "acme/repo-a"))
	must(t, s.RemoveMembership(ctx, "t1", alice))
	if err := s.Authorize(ctx, alice, "t1", "acme/repo-a"); !errors.Is(err, ErrDenied) {
		t.Fatalf("err = %v, want ErrDenied", err)
	}
	var n int
	must(t, s.Pool.QueryRow(ctx, `SELECT count(*) FROM iris_memberships WHERE tenant_id='t1' AND github_id=$1`, alice).Scan(&n))
	if n != 0 {
		t.Fatalf("membership row remains: %d", n)
	}
}

func TestDeleteUserAndTenantRemoveRows(t *testing.T) {
	s := newStore(t)
	seed(t, s)
	ctx := context.Background()
	must(t, s.DeleteUser(ctx, alice))
	if err := s.Authorize(ctx, alice, "t1", "acme/repo-a"); !errors.Is(err, ErrDenied) {
		t.Fatalf("deleted user: %v", err)
	}
	must(t, s.DeleteTenant(ctx, "t2"))
	if err := s.Authorize(ctx, bob, "t2", "acme/repo-b"); !errors.Is(err, ErrDenied) {
		t.Fatalf("deleted tenant: %v", err)
	}
	var n int
	must(t, s.Pool.QueryRow(ctx, `SELECT count(*) FROM iris_tenant_repositories WHERE tenant_id='t2'`).Scan(&n))
	if n != 0 {
		t.Fatalf("repository rows remain: %d", n)
	}
}

func TestInvalidInputIsRejected(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()
	if err := s.CreateTenant(ctx, "Bad_ID", "x"); !errors.Is(err, ErrInvalid) {
		t.Errorf("tenant id: %v", err)
	}
	must(t, s.CreateTenant(ctx, "t1", "Tenant 1"))
	if err := s.UpsertUser(ctx, 0, "x"); !errors.Is(err, ErrInvalid) {
		t.Errorf("user id: %v", err)
	}
	if err := s.AddMembership(ctx, "t1", alice, Role("admin")); !errors.Is(err, ErrInvalid) {
		t.Errorf("role: %v", err)
	}
	if err := s.AddRepository(ctx, "t1", "no-slash", alice); !errors.Is(err, ErrInvalid) {
		t.Errorf("repository: %v", err)
	}
}
