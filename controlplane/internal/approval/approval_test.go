package approval

import (
	"strings"
	"testing"
	"time"
)

func TestValid(t *testing.T) {
	if !example().Valid() {
		t.Fatal("valid approval rejected")
	}
	for _, repo := range []string{"", "owner", "x/.", "x/../y", "x/name.git", "x/repo?query", "x/repo#fragment", "x--y/repo", "x/foo%2fbar", "a/repo\n", "x/" + strings.Repeat("a", 101)} {
		a := example()
		a.Repository = repo
		if a.Valid() {
			t.Errorf("accepted repository %q", repo)
		}
	}
	for _, branch := range []string{"", "HEAD", "a..b", "a.lock", "a.lock/b", "/a", "x/", "x//y", "-a", ".a", "a.", "a\n", "a:b", "a@{b", "a%2fb", "a b", strings.Repeat("a", 128) + "/" + strings.Repeat("b", 33)} {
		a := example()
		a.Branch = branch
		if a.Valid() {
			t.Errorf("accepted branch %q", branch)
		}
	}
	for _, change := range []func(*Approval){
		func(a *Approval) { a.OwnerID = "0" },
		func(a *Approval) { a.Attempt = 0 },
		func(a *Approval) { a.Attempt = 3 },
		func(a *Approval) { a.RepositoryID = 0 },
		func(a *Approval) { a.BaseSHA = "abc" },
		func(a *Approval) { a.HeadSHA = a.BaseSHA },
		func(a *Approval) { a.HeadSHA = strings.Repeat("0", 40) },
		func(a *Approval) { a.CIRunID = 0 },
		func(a *Approval) { a.CIJobID = 0 },
		func(a *Approval) { a.WorkflowSHA = "" },
		func(a *Approval) { a.Tests = 0 },
		func(a *Approval) { a.ExpiresAt = time.Time{} },
	} {
		a := example()
		change(&a)
		if a.Valid() {
			t.Errorf("accepted incomplete approval %+v", a)
		}
	}
}
