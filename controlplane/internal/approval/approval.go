// Package approval は GitHub への Draft PR 提出専用の承認を管理する。
package approval

import (
	"regexp"
	"strings"
	"time"
)

// Approval は本人が確認した提出先と成功した修正試行を固定する。
type Approval struct {
	ID           string
	OwnerID      string
	TaskID       string
	RunID        string
	Attempt      int
	RepositoryID int64
	Repository   string
	Branch       string
	BaseSHA      string
	HeadSHA      string
	CIRunID      int64
	CIJobID      int64
	WorkflowSHA  string
	Tests        int
	ExpiresAt    time.Time
}

var (
	id         = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
	ownerID    = regexp.MustCompile(`^[1-9][0-9]{0,15}$`)
	commit     = regexp.MustCompile(`^[a-f0-9]{40}$`)
	repository = regexp.MustCompile(`^[a-zA-Z0-9]([a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?/[a-zA-Z0-9_][a-zA-Z0-9._-]{0,99}$`)
)

func validSHA(s string) bool {
	return commit.MatchString(s) && s != "0000000000000000000000000000000000000000"
}

func validBranch(branch string) bool {
	if len(branch) > 160 || branch == "HEAD" || strings.Contains(branch, "..") {
		return false
	}
	for part := range strings.SplitSeq(branch, "/") {
		if !id.MatchString(part) || strings.HasSuffix(part, ".") || strings.HasSuffix(part, ".lock") {
			return false
		}
	}
	return true
}

// Valid は値の形式だけを検査する。期限と消費状態は DB の時計で判定する。
func (a Approval) Valid() bool {
	owner, _, _ := strings.Cut(a.Repository, "/")
	return id.MatchString(a.ID) && ownerID.MatchString(a.OwnerID) && id.MatchString(a.TaskID) &&
		id.MatchString(a.RunID) && (a.Attempt == 1 || a.Attempt == 2) &&
		a.RepositoryID > 0 && repository.MatchString(a.Repository) && !strings.Contains(owner, "--") &&
		!strings.Contains(a.Repository, "..") && !strings.HasSuffix(strings.ToLower(a.Repository), ".git") &&
		validBranch(a.Branch) && validSHA(a.BaseSHA) && validSHA(a.HeadSHA) && a.BaseSHA != a.HeadSHA &&
		a.CIRunID > 0 && a.CIJobID > 0 && validSHA(a.WorkflowSHA) && a.Tests > 0 && !a.ExpiresAt.IsZero()
}
