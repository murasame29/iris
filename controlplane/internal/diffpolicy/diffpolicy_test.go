package diffpolicy

import (
	"strings"
	"testing"
)

var base = Policy{AllowPaths: []string{"add.js"}, AllowPrefixes: []string{"src/"}, MaxFiles: 3, MaxFileSize: 100}

func mod(p string) Change {
	return Change{Path: p, Kind: Modified, OldMode: "100644", Mode: "100644", Size: 10}
}

func TestCheck(t *testing.T) {
	tests := []struct {
		name    string
		policy  Policy
		changes []Change
		want    string // 空なら許可。違反理由の部分一致
	}{
		{"exact path allowed", base, []Change{mod("add.js")}, ""},
		{"prefix allowed", base, []Change{mod("src/a/b.js")}, ""},
		{"no changes allowed", base, nil, ""},
		{"outside allowlist", base, []Change{mod("other.js")}, "not allowed"},
		{"prefix without slash is not a prefix", Policy{AllowPrefixes: []string{"src"}, MaxFiles: 1, MaxFileSize: 1}, []Change{mod("src/x")}, "not allowed"},
		{"glob is not expanded", Policy{AllowPaths: []string{"*.js"}, MaxFiles: 1, MaxFileSize: 100}, []Change{mod("add.js")}, "not allowed"},
		{"gitea added", base, []Change{{Path: ".gitea/workflows/ci.yml", Kind: Added, Mode: "100644"}}, "protected"},
		{"gitea modified", base, []Change{mod(".gitea/workflows/ci.yml")}, "protected"},
		{"gitea deleted", base, []Change{{Path: ".gitea/workflows/ci.yml", Kind: Deleted, OldMode: "100644"}}, "protected"},
		{"github modified", base, []Change{mod(".github/workflows/ci.yml")}, "protected"},
		{"github case", base, []Change{mod(".GitHub/x")}, "protected"},
		{"rename from protected", Policy{AllowPrefixes: []string{"src/"}, MaxFiles: 1, MaxFileSize: 100}, []Change{{Path: "src/ci.yml", OldPath: ".gitea/ci.yml", Kind: Renamed, OldMode: "100644", Mode: "100644"}}, "protected"},
		{"rename to protected", Policy{AllowPrefixes: []string{"src/"}, MaxFiles: 1, MaxFileSize: 100}, []Change{{Path: ".gitea/ci.yml", OldPath: "src/ci.yml", Kind: Renamed, OldMode: "100644", Mode: "100644"}}, "protected"},
		{"nested git dir", base, []Change{mod("src/.git/config")}, "protected"},
		{"symlink flag", base, []Change{{Path: "add.js", Kind: Modified, Symlink: true}}, "symbolic link"},
		{"symlink mode", base, []Change{{Path: "add.js", Kind: Added, Mode: "120000"}}, "symbolic link"},
		{"submodule flag", base, []Change{{Path: "src/m", Kind: Added, Submodule: true}}, "submodule"},
		{"submodule mode", base, []Change{{Path: "src/m", Kind: Added, Mode: "160000"}}, "submodule"},
		{"exec bit added", base, []Change{{Path: "add.js", Kind: Modified, OldMode: "100644", Mode: "100755"}}, "executable"},
		{"exec bit removed", base, []Change{{Path: "add.js", Kind: Modified, OldMode: "100755", Mode: "100644"}}, "executable"},
		{"new executable file", base, []Change{{Path: "add.js", Kind: Added, Mode: "100755"}}, "executable"},
		{"binary", base, []Change{{Path: "add.js", Kind: Modified, OldMode: "100644", Mode: "100644", Binary: true}}, "binary"},
		{"size over limit", base, []Change{{Path: "add.js", Kind: Modified, OldMode: "100644", Mode: "100644", Size: 101}}, "size"},
		{"size at limit", base, []Change{{Path: "add.js", Kind: Modified, OldMode: "100644", Mode: "100644", Size: 100}}, ""},
		{"too many files", base, []Change{mod("src/1"), mod("src/2"), mod("src/3"), mod("src/4")}, "exceed"},
		{"dotdot", base, []Change{mod("src/../.gitea/x")}, ".."},
		{"leading dotdot", base, []Change{mod("../x")}, ".."},
		{"absolute", base, []Change{mod("/src/x")}, "absolute"},
		{"dot segment", base, []Change{mod("src/./x")}, "not normalized"},
		{"double slash", base, []Change{mod("src//x")}, "not normalized"},
		{"NUL in path", base, []Change{mod("src/a\x00b")}, "control"},
		{"newline in path", base, []Change{mod("src/a\nb")}, "control"},
		{"DEL in path", base, []Change{mod("src/a\x7fb")}, "control"},
		{"empty path", base, []Change{mod("")}, "empty"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			vs := Check(tt.policy, tt.changes)
			if tt.want == "" {
				if len(vs) != 0 {
					t.Fatalf("unexpected violations: %v", vs)
				}
				return
			}
			for _, v := range vs {
				if strings.Contains(v.Reason, tt.want) {
					return
				}
			}
			t.Fatalf("want a violation containing %q, got %v", tt.want, vs)
		})
	}
}

func TestParseRaw(t *testing.T) {
	sha := strings.Repeat("a", 40)
	out := ":100644 100644 " + sha + " " + sha + " M\x00add.js\x00" +
		":000000 120000 " + strings.Repeat("0", 40) + " " + sha + " A\x00ln\x00" +
		":100644 000000 " + sha + " " + strings.Repeat("0", 40) + " D\x00gone\x00" +
		":100644 160000 " + sha + " " + sha + " T\x00sub\x00"
	cs, err := ParseRaw(out)
	if err != nil {
		t.Fatal(err)
	}
	if len(cs) != 4 || cs[0].Kind != Modified || !cs[1].Symlink || cs[1].OldMode != "" || cs[2].Kind != Deleted || cs[2].Mode != "" || !cs[3].Submodule {
		t.Fatalf("unexpected: %+v", cs)
	}
	for _, bad := range []string{"junk\x00x\x00", ":1 2 3 4 R\x00p\x00", ":100644 100644 a b M\x00"} {
		if _, err := ParseRaw(bad); err == nil {
			t.Errorf("ParseRaw(%q) should fail", bad)
		}
	}
}

func TestMarkBinary(t *testing.T) {
	cs := []Change{{Path: "a"}, {Path: "b c"}}
	if err := MarkBinary(cs, "1\t1\ta\x00-\t-\tb c\x00"); err != nil {
		t.Fatal(err)
	}
	if cs[0].Binary || !cs[1].Binary {
		t.Fatalf("unexpected: %+v", cs)
	}
}
