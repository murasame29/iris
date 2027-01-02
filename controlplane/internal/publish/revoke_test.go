package publish

import (
	"context"
	"crypto/rand"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/murasame29/iris/controlplane/internal/approval"
)

type revokeProbe struct {
	Approvals
	bounded bool
	failure error
}

func (s *revokeProbe) Revoke(ctx context.Context, id, ownerID string) error {
	deadline, ok := ctx.Deadline()
	s.bounded = ctx.Err() == nil && ok && time.Until(deadline) <= 5*time.Second
	if s.failure != nil {
		return s.failure
	}
	return s.Approvals.Revoke(ctx, id, ownerID)
}

func disconnect(t *testing.T, a approval.Approval, s *revokeProbe) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	g := fakeGitHub(t, a, "success")
	deps := Deps{Approvals: s, GitHub: g.client, Transfer: g.transfer,
		Current: func(ctx context.Context, _ approval.Approval) (Review, error) {
			cancel()
			return Review{}, ctx.Err()
		},
	}
	url, err := Publish(ctx, deps, a.ID, testToken)
	if url != "" || !errors.Is(err, context.Canceled) || s.failure != nil && !errors.Is(err, s.failure) {
		t.Fatalf("disconnect result = %q, %v", url, err)
	}
	if !s.bounded || g.branches.Load() != 0 || g.drafts.Load() != 0 {
		t.Errorf("bounded revoke=%t, branches=%d, drafts=%d", s.bounded, g.branches.Load(), g.drafts.Load())
	}
}

var revokeCases = []struct {
	name string
	err  error
}{
	{"revoke", nil},
	{"revoke failure", errors.New("revoke failed")},
}

func TestDisconnect(t *testing.T) {
	for _, tc := range revokeCases {
		t.Run(tc.name, func(t *testing.T) {
			a := approved()
			s := &fakeApprovals{a: a}
			disconnect(t, a, &revokeProbe{Approvals: s, failure: tc.err})
			if s.revoked != (tc.err == nil) || s.consumed {
				t.Errorf("revoked=%t, consumed=%t", s.revoked, s.consumed)
			}
			if err := s.Consume(t.Context(), a); !errors.Is(err, approval.ErrUnavailable) {
				t.Fatalf("consume after disconnect: %v", err)
			}
		})
	}
}

func TestDisconnectPostgres(t *testing.T) {
	db := os.Getenv("IRIS_TEST_DATABASE_URL")
	if db == "" {
		t.Skip("IRIS_TEST_DATABASE_URL is not set")
	}
	ctx := t.Context()
	s, err := approval.Open(ctx, db)
	if err != nil {
		t.Fatal("open test database failed")
	}
	defer s.Close()
	for _, tc := range revokeCases {
		t.Run(tc.name, func(t *testing.T) {
			a := approved()
			a.ID = rand.Text()
			if err := s.Create(ctx, a); err != nil {
				t.Fatal(err)
			}
			disconnect(t, a, &revokeProbe{Approvals: s, failure: tc.err})
			conn, err := pgx.Connect(ctx, db)
			if err != nil {
				t.Fatal("open independent connection failed")
			}
			defer conn.Close(ctx)
			var revoked, consumed bool
			err = conn.QueryRow(ctx, "SELECT revoked_at IS NOT NULL, consumed_at IS NOT NULL FROM iris_approvals WHERE id=$1", a.ID).Scan(&revoked, &consumed)
			if err != nil || revoked != (tc.err == nil) || consumed {
				t.Errorf("revoked=%t, consumed=%t, err=%v", revoked, consumed, err)
			}
			other, err := approval.Open(ctx, db)
			if err != nil {
				t.Fatal("reopen test database failed")
			}
			defer other.Close()
			if _, err := other.Get(ctx, a.ID); !errors.Is(err, approval.ErrUnavailable) {
				t.Errorf("Get after disconnect: %v", err)
			}
			if _, err := other.Reserve(ctx, a); !errors.Is(err, approval.ErrUnavailable) {
				t.Errorf("Reserve after disconnect: %v", err)
			}
			if err := other.Consume(ctx, a); !errors.Is(err, approval.ErrUnavailable) {
				t.Errorf("Consume after disconnect: %v", err)
			}
		})
	}
}

type disconnectOnReserve struct {
	Approvals
	cancel context.CancelFunc
}

func (s disconnectOnReserve) Reserve(ctx context.Context, a approval.Approval) (func(context.Context) error, error) {
	s.cancel()
	return s.Approvals.Reserve(ctx, a)
}

func TestDisconnectAfterActor(t *testing.T) {
	a := approved()
	s := &fakeApprovals{a: a}
	g := fakeGitHub(t, a, "success")
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	deps := Deps{Approvals: disconnectOnReserve{s, cancel}, GitHub: g.client, Transfer: g.transfer,
		Current: func(context.Context, approval.Approval) (Review, error) { return latest(a).Review, nil },
	}
	_, err := Publish(ctx, deps, a.ID, testToken)
	if !errors.Is(err, context.Canceled) || !s.revoked || s.consumed || g.branches.Load() != 0 {
		t.Fatalf("err=%v, revoked=%t, consumed=%t, branches=%d", err, s.revoked, s.consumed, g.branches.Load())
	}
}
