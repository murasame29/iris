package approval

import (
	"crypto/rand"
	"errors"
	"os"
	"strings"
	"testing"
	"time"
)

func example() Approval {
	return Approval{
		ID: rand.Text(), OwnerID: "23", TaskID: "test-task", RunID: "test-run", Attempt: 1,
		RepositoryID: 42, Repository: "test-org/example", Branch: "release/1.x",
		BaseSHA: strings.Repeat("a", 40), HeadSHA: strings.Repeat("b", 40),
		CIRunID: 101, CIJobID: 102, WorkflowSHA: strings.Repeat("c", 40), Tests: 2,
		ExpiresAt: time.Now().Add(time.Hour).UTC().Truncate(time.Microsecond),
	}
}

func storeForTest(t *testing.T) *Store {
	t.Helper()
	url := os.Getenv("IRIS_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("IRIS_TEST_DATABASE_URL is not set")
	}
	s, err := Open(t.Context(), url)
	if err != nil {
		t.Fatal("open test database failed")
	}
	t.Cleanup(s.Close)
	return s
}

func TestConcurrentConsume(t *testing.T) {
	ctx, s, a := t.Context(), storeForTest(t), example()
	if err := s.Create(ctx, a); err != nil {
		t.Fatal(err)
	}
	// 別の接続プールからも同じ承認を読み、スキーマの再適用とプロセス間の排他を確認する。
	other := storeForTest(t)
	got, err := other.Get(ctx, a.ID)
	if err != nil || got != a {
		t.Fatalf("Get = %+v, %v", got, err)
	}
	start := make(chan struct{})
	results := make(chan error, 8)
	for i := range cap(results) {
		store := []*Store{s, other}[i%2]
		go func() {
			<-start
			results <- store.Consume(ctx, got)
		}()
	}
	close(start)
	successes := 0
	for range cap(results) {
		switch err := <-results; {
		case err == nil:
			successes++
		case !errors.Is(err, ErrUnavailable):
			t.Errorf("Consume: %v", err)
		}
	}
	if successes != 1 {
		t.Fatalf("successful consumes = %d, want 1", successes)
	}
	unavailable(t, s.Consume(ctx, a))
	unavailable(t, s.Revoke(ctx, a.ID, a.OwnerID))
	unavailable(t, s.Create(ctx, a))
	_, err = s.Get(ctx, a.ID)
	unavailable(t, err)
}

func unavailable(t *testing.T, err error) {
	t.Helper()
	if !errors.Is(err, ErrUnavailable) {
		t.Fatalf("got %v, want ErrUnavailable", err)
	}
}

func TestRevokeAndExpire(t *testing.T) {
	ctx, s, a := t.Context(), storeForTest(t), example()
	if err := s.Create(ctx, a); err != nil {
		t.Fatal(err)
	}
	unavailable(t, s.Revoke(ctx, a.ID, "24"))
	changed := a
	changed.CIRunID++
	unavailable(t, s.Consume(ctx, changed))
	if err := s.Revoke(ctx, a.ID, a.OwnerID); err != nil {
		t.Fatal(err)
	}
	unavailable(t, s.Consume(ctx, a))
	unavailable(t, s.Create(ctx, a))
	_, err := s.Get(ctx, a.ID)
	unavailable(t, err)

	a = example()
	a.ExpiresAt = time.Unix(1, 0)
	if err := s.Create(ctx, a); err != nil {
		t.Fatal(err)
	}
	unavailable(t, s.Consume(ctx, a))
	_, err = s.Get(ctx, a.ID)
	unavailable(t, err)
}

func TestReserveAcrossPools(t *testing.T) {
	ctx, s, other := t.Context(), storeForTest(t), storeForTest(t)
	for _, revoke := range []bool{false, true} {
		a := example()
		if err := s.Create(ctx, a); err != nil {
			t.Fatal(err)
		}
		stale, err := other.Get(ctx, a.ID)
		if err != nil {
			t.Fatal(err)
		}
		consume, err := s.Reserve(ctx, a)
		if err != nil {
			t.Fatal(err)
		}
		_, err = other.Reserve(ctx, stale)
		unavailable(t, err)
		unavailable(t, other.Consume(ctx, stale))
		if revoke {
			if err := other.Revoke(ctx, a.ID, a.OwnerID); err != nil {
				t.Fatal(err)
			}
		} else if err := consume(ctx); err != nil {
			t.Fatal(err)
		}
		unavailable(t, consume(ctx))
	}
}
