package ci

import "testing"

const sha = "0123456789abcdef0123456789abcdef01234567"

func tap(tests, pass, fail int) string {
	return "TAP version 13\n# tests " + itoa(tests) + "\n# pass " + itoa(pass) + "\n# fail " + itoa(fail) + "\n"
}

func itoa(n int) string {
	return string(rune('0'+n/10)) + string(rune('0'+n%10))
}

func TestJudge(t *testing.T) {
	expect := Expect{SHA: sha, Tests: 2}
	cases := []struct {
		name   string
		report Report
		want   Verdict
	}{
		{"all pass", Report{SHA: sha, Conclusion: "success", Log: tap(2, 2, 0)}, Passed},
		{"real failure", Report{SHA: sha, Conclusion: "failure", Log: tap(2, 0, 2)}, Failed},
		{"partial failure", Report{SHA: sha, Conclusion: "failure", Log: tap(2, 1, 1)}, Failed},
		{"zero tests is not a pass", Report{SHA: sha, Conclusion: "success", Log: tap(0, 0, 0)}, Invalid},
		{"fewer tests than expected", Report{SHA: sha, Conclusion: "success", Log: tap(1, 1, 0)}, Invalid},
		{"more tests than expected", Report{SHA: sha, Conclusion: "success", Log: tap(3, 3, 0)}, Invalid},
		{"other revision", Report{SHA: "f" + sha[1:], Conclusion: "success", Log: tap(2, 2, 0)}, Invalid},
		{"success claimed but a test failed", Report{SHA: sha, Conclusion: "success", Log: tap(2, 1, 1)}, Invalid},
		{"failure without a failing test", Report{SHA: sha, Conclusion: "failure", Log: tap(2, 2, 0)}, Invalid},
		{"summary missing", Report{SHA: sha, Conclusion: "success", Log: "all good\n"}, Invalid},
		{"inconsistent summary", Report{SHA: sha, Conclusion: "success", Log: tap(2, 1, 0)}, Invalid},
		{"skipped run", Report{SHA: sha, Conclusion: "skipped", Log: tap(2, 2, 0)}, Invalid},
		{"forged success line in the middle of the log", Report{SHA: sha, Conclusion: "success", Log: "# tests 2 # pass 2 # fail 0\n"}, Invalid},
	}
	for _, tc := range cases {
		if got, reason := Judge(expect, tc.report); got != tc.want {
			t.Errorf("%s: got %s (%s), want %s", tc.name, got, reason, tc.want)
		}
	}
}

func TestJudgeRequiresExpectation(t *testing.T) {
	if v, _ := Judge(Expect{}, Report{SHA: sha, Conclusion: "success", Log: tap(2, 2, 0)}); v != Invalid {
		t.Fatalf("期待値がなければ Invalid: %s", v)
	}
}

func TestJudgeAcceptsTimestampedGiteaLog(t *testing.T) {
	log := "2027-01-02T05:23:12.8362418Z 1..2\n" +
		"2027-01-02T05:23:12.8362590Z # tests 2\n" +
		"2027-01-02T05:23:12.8362688Z # suites 0\n" +
		"2027-01-02T05:23:12.8363072Z # pass 0\n" +
		"2027-01-02T05:23:12.8363610Z # fail 2\n"
	v, reason := Judge(Expect{SHA: sha, Tests: 2}, Report{SHA: sha, Conclusion: "failure", Log: log})
	if v != Failed {
		t.Fatalf("got %s (%s)", v, reason)
	}
}
