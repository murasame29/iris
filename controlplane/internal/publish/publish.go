package publish

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/murasame29/iris/controlplane/internal/approval"
)

type Approvals interface {
	Get(context.Context, string) (approval.Approval, error)
	Consume(context.Context, approval.Approval) error
	Revoke(context.Context, string, string) error
}

type Deps struct {
	Approvals Approvals
	GitHub    GitHub
	Current   func(context.Context, approval.Approval) (Review, error)
}

// TypeScript 版と同じく、同じ試行・修正の再承認ではブランチ名を変えない。
func branchName(a approval.Approval) string {
	key, _ := json.Marshal([]any{a.OwnerID, a.RepositoryID, a.RunID, a.Attempt, a.HeadSHA})
	return fmt.Sprintf("iris/%x", sha256.Sum256(key))
}

func (d Deps) confirm(ctx context.Context, token string, a approval.Approval, actor user, head string) error {
	if head != "" {
		current, err := d.GitHub.actor(ctx, token, a.OwnerID)
		if err != nil {
			return err
		}
		if current != actor {
			return WrongActor
		}
	}
	t, err := d.GitHub.target(ctx, token, a, actor)
	if err != nil {
		return err
	}
	if t.BaseSHA != a.BaseSHA {
		return BaseChanged
	}
	if head != "" {
		// 修正コミットの転送は未実装。ベースのままのブランチでは提出できない。
		sha, err := d.GitHub.readRef(ctx, token, a.Repository, head)
		if err != nil {
			return err
		}
		if sha != a.HeadSHA {
			return PublishedHeadChanged
		}
	}
	review, err := d.Current(ctx, a)
	if err != nil {
		return err
	}
	if reason := Eligible(a, Latest{Target: t, Review: review}); reason != Allowed {
		return reason
	}
	return ctx.Err()
}

// Publish は提出直前に承認を消費する。送信結果が不明でも承認を戻さない。
func Publish(ctx context.Context, deps Deps, approvalID, token string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	if deps.Approvals == nil || deps.Current == nil || token == "" || strings.ContainsAny(token, " \r\n\t") {
		return "", errors.New("missing publish dependencies or invalid token")
	}
	a, err := deps.Approvals.Get(ctx, approvalID)
	if err != nil {
		return "", err
	}
	head := branchName(a)
	if a.ID != approvalID || !a.Valid() || head == a.Branch {
		return "", InvalidApproval
	}
	actor, err := deps.GitHub.actor(ctx, token, a.OwnerID)
	if err != nil {
		return "", err
	}
	if err := deps.confirm(ctx, token, a, actor, ""); err != nil {
		// 本人確認後に提出条件が崩れたら、権限が戻っても再承認を求める。
		return "", errors.Join(err, deps.Approvals.Revoke(ctx, a.ID, a.OwnerID))
	}
	if err := deps.Approvals.Consume(ctx, a); err != nil {
		return "", err
	}
	if err := deps.GitHub.createBranch(ctx, token, a, head); err != nil {
		return "", fmt.Errorf("create branch: %w", err)
	}
	if err := deps.confirm(ctx, token, a, actor, head); err != nil {
		return "", fmt.Errorf("branch created, draft withheld: %w", err)
	}
	url, err := deps.GitHub.createDraft(ctx, token, a, head, actor)
	if err != nil {
		return "", fmt.Errorf("create draft: %w", err)
	}
	return url, nil
}
