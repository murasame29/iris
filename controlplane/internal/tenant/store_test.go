package tenant

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"reflect"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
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
	must(t, s.RemoveRepository(ctx, bob, "t2", "acme/repo-a"))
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
	must(t, s.RemoveMembership(ctx, alice, "t1", alice))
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
	must(t, s.DeleteUser(ctx, alice, alice))
	if err := s.Authorize(ctx, alice, "t1", "acme/repo-a"); !errors.Is(err, ErrDenied) {
		t.Fatalf("deleted user: %v", err)
	}
	must(t, s.DeleteTenant(ctx, bob, "t2"))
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

type auditRow struct {
	actor                        int64
	action, tenant, target, from string
}

func auditRows2(t *testing.T, s *Store) []auditRow {
	t.Helper()
	rows, err := s.Pool.Query(context.Background(),
		`SELECT actor, action, coalesce(tenant_id,''), target, coalesce(cascaded_from,'') FROM iris_audit ORDER BY id`)
	must(t, err)
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (auditRow, error) {
		var a auditRow
		err := r.Scan(&a.actor, &a.action, &a.tenant, &a.target, &a.from)
		return a, err
	})
	must(t, err)
	return out
}

func TestRevocationIsAudited(t *testing.T) {
	s := newStore(t)
	seed(t, s)
	ctx := context.Background()
	must(t, s.RemoveMembership(ctx, bob, "t1", alice))
	must(t, s.RemoveRepository(ctx, bob, "t1", "ACME/repo-a"))
	got := auditRows2(t, s)
	want := []auditRow{
		{bob, "membership.remove", "t1", "1001", ""},
		{bob, "repository.remove", "t1", "acme/repo-a", ""},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("audit = %+v", got)
	}
	var at time.Time
	must(t, s.Pool.QueryRow(ctx, `SELECT occurred_at FROM iris_audit LIMIT 1`).Scan(&at))
	if at.IsZero() {
		t.Fatal("occurred_at is empty")
	}
	must(t, s.RemoveMembership(ctx, bob, "t1", alice))
	if n := len(auditRows2(t, s)); n != 2 {
		t.Fatalf("no-op revocation was audited: %d", n)
	}
}

func TestRevocationRollsBackWhenAuditFails(t *testing.T) {
	s := newStore(t)
	seed(t, s)
	ctx := context.Background()
	_, err := s.Pool.Exec(ctx, `ALTER TABLE iris_audit ADD CONSTRAINT no_audit CHECK (false) NOT VALID`)
	must(t, err)
	if err := s.RemoveMembership(ctx, bob, "t1", alice); err == nil {
		t.Fatal("RemoveMembership succeeded without audit")
	}
	if err := s.RemoveRepository(ctx, bob, "t1", "acme/repo-a"); err == nil {
		t.Fatal("RemoveRepository succeeded without audit")
	}
	if err := s.DeleteTenant(ctx, bob, "t1"); err == nil {
		t.Fatal("DeleteTenant succeeded without audit")
	}
	if err := s.DeleteUser(ctx, bob, alice); err == nil {
		t.Fatal("DeleteUser succeeded without audit")
	}
	must(t, s.Authorize(ctx, alice, "t1", "acme/repo-a"))
}

func TestDeleteTenantAuditsCascadeAndOutlivesTenant(t *testing.T) {
	s := newStore(t)
	seed(t, s)
	ctx := context.Background()
	must(t, s.DeleteTenant(ctx, bob, "t1"))
	got := auditRows2(t, s)
	want := []auditRow{
		{bob, "membership.remove", "t1", "1001", "tenant:t1"},
		{bob, "repository.remove", "t1", "acme/repo-a", "tenant:t1"},
		{bob, "tenant.delete", "t1", "t1", ""},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("audit = %+v", got)
	}
	var n int
	must(t, s.Pool.QueryRow(ctx, `SELECT count(*) FROM iris_tenants WHERE id='t1'`).Scan(&n))
	if n != 0 {
		t.Fatal("tenant remains")
	}
}

func TestDeleteUserAuditsMemberships(t *testing.T) {
	s := newStore(t)
	seed(t, s)
	must(t, s.AddMembership(context.Background(), "t2", alice, RoleMember))
	must(t, s.DeleteUser(context.Background(), bob, alice))
	got := auditRows2(t, s)
	if len(got) != 3 || got[2].action != "user.delete" || got[0].action != "membership.remove" || got[0].from != "user:1001" {
		t.Fatalf("audit = %+v", got)
	}
}
