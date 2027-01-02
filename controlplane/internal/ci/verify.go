// Package ci は内部 CI の結果を判定する。ログの自己申告だけでは合格にしない。
package ci

import (
	"fmt"
	"regexp"
	"strconv"
)

type Verdict string

const (
	Passed  Verdict = "passed"
	Failed  Verdict = "failed"
	Invalid Verdict = "invalid"
)

// Expect は管理側が固定した期待値。
type Expect struct {
	SHA   string
	Tests int
}

// Report は CI の実行から集めた事実。
type Report struct {
	SHA        string
	RunID      int64
	JobID      int64
	Conclusion string // Gitea の conclusion: success / failure ほか
	Log        string
}

var (
	// Gitea のジョブログは各行の先頭に RFC 3339 の時刻が付く。
	stamp    = `(?:\d{4}-\d{2}-\d{2}T[\d:.]+Z )?`
	tapTests = regexp.MustCompile(`(?m)^` + stamp + `# tests (\d+)\s*$`)
	tapPass  = regexp.MustCompile(`(?m)^` + stamp + `# pass (\d+)\s*$`)
	tapFail  = regexp.MustCompile(`(?m)^` + stamp + `# fail (\d+)\s*$`)
)

// Counts は TAP の集計行から件数を取り出す。集計行が揃わないときは ok=false。
func Counts(log string) (total, passed, failed int, ok bool) {
	t, p, f := tapTests.FindStringSubmatch(log), tapPass.FindStringSubmatch(log), tapFail.FindStringSubmatch(log)
	if t == nil || p == nil || f == nil {
		return 0, 0, 0, false
	}
	total, _ = strconv.Atoi(t[1])
	passed, _ = strconv.Atoi(p[1])
	failed, _ = strconv.Atoi(f[1])
	return total, passed, failed, true
}

// Judge は期待値と一致する結果だけを Passed または Failed にする。
// 0 件、件数の不一致、集計の矛盾、別の SHA は Invalid にする。
// Failed は、期待した件数のテストが実際に走り、1 件以上が失敗したときだけ返す。
func Judge(expect Expect, r Report) (Verdict, string) {
	if expect.Tests <= 0 || expect.SHA == "" {
		return Invalid, "expectation is not set"
	}
	if r.SHA != expect.SHA {
		return Invalid, fmt.Sprintf("run is for %s, not the expected revision", short(r.SHA))
	}
	total, passed, failed, ok := Counts(r.Log)
	if !ok {
		return Invalid, "test summary is missing"
	}
	if total != expect.Tests {
		return Invalid, fmt.Sprintf("ran %d tests, expected %d", total, expect.Tests)
	}
	if passed+failed != total {
		return Invalid, "test summary is inconsistent"
	}
	switch {
	case r.Conclusion == "success" && failed == 0:
		return Passed, ""
	case r.Conclusion == "failure" && failed > 0:
		return Failed, fmt.Sprintf("%d of %d tests failed", failed, total)
	}
	return Invalid, fmt.Sprintf("conclusion %q does not match the test summary", r.Conclusion)
}

func short(sha string) string {
	if len(sha) > 7 {
		return sha[:7]
	}
	return sha
}
