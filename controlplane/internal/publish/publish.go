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

const approvalTimeout = 5 * time.Second

type Approvals interface {
	Get(context.Context, string) (approval.Approval, error)
	Reserve(context.Context, approval.Approval) (func(context.Context) error, error)
	Revoke(context.Context, string, string) error
}

// Transfer は新規作成した head が BaseSHA の場合だけ、本人の権限で HeadSHA に進める。
type Transfer func(ctx context.Context, token string, a approval.Approval, head string) error

type Deps struct {
	Transfer  Transfer
	Approvals Approvals
	GitHub    GitHub
	Current   func(context.Context, approval.Approval) (Review, error)
}

// ID の連続したドットは Git の ref に使えない。置換前の ID もハッシュに含める。
func branchName(a approval.Approval) string {
	key, _ := json.Marshal([]any{a.ID, a.OwnerID, a.RepositoryID, a.RunID, a.Attempt, a.HeadSHA})
	return fmt.Sprintf("iris/%s-%x", strings.ReplaceAll(a.ID, ".", "-"), sha256.Sum256(key))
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
	if deps.Approvals == nil || deps.Current == nil || deps.Transfer == nil || token == "" || strings.ContainsAny(token, " \r\n\t") {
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
	// 本人確認直後の切断でも、再利用の禁止と取消はリクエストから独立して行う。
	detached := context.WithoutCancel(ctx)
	reserveCtx, stopReserve := context.WithTimeout(detached, approvalTimeout)
	consume, err := deps.Approvals.Reserve(reserveCtx, a)
	stopReserve()
	if err != nil {
		return "", err
	}
	if err = deps.confirm(ctx, token, a, actor, ""); err == nil {
		err = consume(ctx)
	}
	if err != nil {
		revokeCtx, stop := context.WithTimeout(detached, approvalTimeout)
		defer stop()
		if revokeErr := deps.Approvals.Revoke(revokeCtx, a.ID, a.OwnerID); revokeErr != nil {
			return "", errors.Join(err, fmt.Errorf("revoke approval: %w", revokeErr))
		}
		return "", err
	}
	if err := deps.GitHub.createBranch(ctx, token, a, head); err != nil {
		return "", fmt.Errorf("create branch: %w", err)
	}
	if err := deps.Transfer(ctx, token, a, head); err != nil {
		// 転送ツールのエラーには認証情報が含まれ得る。
		return "", errors.New("branch created, commit transfer failed")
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
