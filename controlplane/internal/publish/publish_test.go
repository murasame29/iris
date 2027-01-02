package publish

import (
	"context"
	"crypto/rand"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/murasame29/iris/controlplane/internal/approval"
)

type fakeApprovals struct {
	a                           approval.Approval
	reserved, revoked, consumed bool
}

func (s *fakeApprovals) Get(ctx context.Context, id string) (approval.Approval, error) {
	if err := ctx.Err(); err != nil {
		return approval.Approval{}, err
	}
	if s.reserved || s.revoked || s.consumed || s.a.ID != id {
		return approval.Approval{}, approval.ErrUnavailable
	}
	return s.a, nil
}

func (s *fakeApprovals) Reserve(ctx context.Context, a approval.Approval) (func(context.Context) error, error) {
	if got, err := s.Get(ctx, a.ID); err != nil || got != a {
		return nil, approval.ErrUnavailable
	}
	s.reserved = true
	return func(ctx context.Context) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if s.revoked || s.consumed || s.a != a {
			return approval.ErrUnavailable
		}
		s.consumed = true
		return nil
	}, nil
}

func (s *fakeApprovals) Consume(ctx context.Context, a approval.Approval) error {
	if got, err := s.Get(ctx, a.ID); err != nil || got != a {
		return approval.ErrUnavailable
	}
	s.consumed = true
	return nil
}

func (s *fakeApprovals) Revoke(ctx context.Context, id, ownerID string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if id != s.a.ID || ownerID != s.a.OwnerID || s.consumed {
		return approval.ErrUnavailable
	}
	s.revoked = true
	return nil
}

type observedStore struct {
	Approvals
	github *githubStub
}

func (s observedStore) Reserve(ctx context.Context, a approval.Approval) (func(context.Context) error, error) {
	consume, err := s.Approvals.Reserve(ctx, a)
	if err != nil {
		return nil, err
	}
	return func(ctx context.Context) error {
		if err := consume(ctx); err != nil {
			return err
		}
		s.github.consumed.Store(true)
		return nil
	}, nil
}

func TestMissingTransfer(t *testing.T) {
	a := approved()
	g := fakeGitHub(t, a, "success")
	s := &fakeApprovals{a: a}
	deps := Deps{Approvals: observedStore{s, g}, GitHub: g.client,
		Current: func(context.Context, approval.Approval) (Review, error) { return latest(a).Review, nil },
	}
	url, err := Publish(t.Context(), deps, a.ID, testToken)
	if err == nil || url != "" || s.reserved || s.consumed || s.revoked || g.requests.Load() != 0 {
		t.Fatalf("missing transfer: err=%v, consumed=%t, revoked=%t, requests=%d", err, s.consumed, s.revoked, g.requests.Load())
	}
}

func TestReapprovalBranch(t *testing.T) {
	a := approved()
	first := branchName(a)
	if !strings.HasPrefix(first, "iris/"+a.ID+"-") || first != branchName(a) {
		t.Fatalf("unstable or missing approval ID in %s", first)
	}
	a.ID = "another-test-approval"
	if branchName(a) == first {
		t.Fatalf("new approval reused %s", first)
	}
	a.ID = "test..approval"
	dotted := branchName(a)
	a.ID = "test--approval"
	if strings.Contains(dotted, "..") || dotted == branchName(a) {
		t.Fatalf("invalid or ambiguous branch %s", dotted)
	}
}

func TestPublish(t *testing.T) {
	for _, tc := range []struct {
		fault            string
		branches, drafts int32
		want             error
	}{
		{"success", 1, 1, nil},
		{"redirect", 0, 0, nil},
		{"other user", 0, 0, WrongActor},
		{"fork", 0, 0, NoWriteAccess},
		{"repo unavailable", 0, 0, nil},
		{"CI unavailable", 0, 0, nil},
		{"stale", 0, 0, BaseChanged},
		{"CI changed", 0, 0, CIRunChanged},
		{"cancelled", 0, 0, approval.ErrUnavailable},
		{"exists", 1, 0, nil},
		{"refs failure", 1, 0, nil},
		{"wrong ref", 1, 0, errResponse},
		{"user changed", 1, 0, WrongActor},
		{"login changed", 1, 0, WrongActor},
		{"write revoked", 1, 0, NoWriteAccess},
		{"base moved", 1, 0, BaseChanged},
		{"transfer failure", 1, 0, nil},
		{"no transfer", 1, 0, PublishedHeadChanged},
		{"CI rerun", 1, 0, CIRunChanged},
		{"draft failure", 1, 1, nil},
		{"not draft", 1, 1, errResponse},
		{"wrong head", 1, 1, errResponse},
		{"wrong author", 1, 1, errResponse},
	} {
		t.Run(tc.fault, func(t *testing.T) {
			ctx, a := t.Context(), approved()
			g := fakeGitHub(t, a, tc.fault)
			s := &fakeApprovals{a: a}
			deps := Deps{
				Approvals: observedStore{s, g}, GitHub: g.client, Transfer: g.transfer,
				Current: func(ctx context.Context, in approval.Approval) (Review, error) {
					if in != a {
						t.Fatal("unexpected approval")
					}
					if tc.fault == "CI unavailable" {
						return Review{}, errors.New("CI unavailable")
					}
					r := latest(a).Review
					if tc.fault == "CI changed" || tc.fault == "CI rerun" && g.branches.Load() > 0 {
						r.CIRunID++
					}
					if tc.fault == "cancelled" {
						return r, s.Revoke(ctx, a.ID, a.OwnerID)
					}
					return r, nil
				},
			}
			url, err := Publish(ctx, deps, a.ID, testToken)
			if tc.fault == "success" {
				if err != nil || url != testURL {
					t.Fatalf("unexpected result: %s, %v", url, err)
				}
			} else if err == nil || url != "" || strings.Contains(err.Error(), testToken) || tc.want != nil && !errors.Is(err, tc.want) {
				t.Error("unexpected publication result")
			}
			if g.branches.Load() != tc.branches || g.drafts.Load() != tc.drafts || s.consumed != (tc.branches == 1) {
				t.Fatalf("consumed=%t, branches=%d, drafts=%d", s.consumed, g.branches.Load(), g.drafts.Load())
			}
			wantTransfer := tc.branches == 1 && tc.fault != "exists" && tc.fault != "refs failure" && tc.fault != "wrong ref"
			if g.transferred.Load() != wantTransfer {
				t.Errorf("transfer = %t, want %t", g.transferred.Load(), wantTransfer)
			}
			if tc.fault == "other user" || tc.fault == "redirect" {
				if s.reserved || s.revoked || g.requests.Load() != 1 {
					t.Error("unverified actor affected approval or continued")
				}
				return
			}
			if tc.branches == 0 && !s.revoked {
				t.Error("approval was not revoked after confirmation failed")
			}
			before := g.requests.Load()
			if _, err := Publish(ctx, deps, a.ID, testToken); !errors.Is(err, approval.ErrUnavailable) || g.requests.Load() != before {
				t.Error("a retry reused the approval")
			}
		})
	}
}

func TestPublishPostgres(t *testing.T) {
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
	for _, fault := range []string{"refs failure", "transfer failure", "no transfer", "draft failure", "success"} {
		t.Run(fault, func(t *testing.T) {
			a := approved()
			a.ID = rand.Text()
			if err := s.Create(ctx, a); err != nil {
				t.Fatal(err)
			}
			g := fakeGitHub(t, a, fault)
			deps := Deps{Approvals: observedStore{s, g}, GitHub: g.client, Transfer: g.transfer,
				Current: func(context.Context, approval.Approval) (Review, error) { return latest(a).Review, nil },
			}
			url, err := Publish(ctx, deps, a.ID, testToken)
			if (err == nil) != (fault == "success") || (url == testURL) != (fault == "success") || g.branches.Load() != 1 {
				t.Error("unexpected submission outcome")
			}
			if _, err := Publish(ctx, deps, a.ID, testToken); !errors.Is(err, approval.ErrUnavailable) || g.branches.Load() != 1 {
				t.Error("PostgreSQL allowed a retry")
			}
		})
	}
}
