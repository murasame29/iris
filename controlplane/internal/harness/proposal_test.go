package harness

import (
	"fmt"
	"strings"
	"testing"
)

func change(path, content string) Proposal {
	return Proposal{Files: []Change{{Path: path, Content: content}}}
}

func TestValidatePaths(t *testing.T) {
	for _, name := range []string{
		"", ".", "..", "/file", "../file", "src/../file", "src/..", "./file", "src/./file", "src//file", "src/",
		"C:/file", "C:file", `dir\file`, `\\remote\file`, "file:stream", "file\n", "file\x00", "\xff",
		".git", ".git/config", ".Git /config", "src/.GIT/index", ".gitea/workflows/ci", "src/.GITEA",
		".github", ".GITHUB/workflows/ci", "sub/.github/actions/a", strings.Repeat("a", 513),
	} {
		// パスの拒否自体を検証するため、あえてスナップショットにも入れる。
		in := Input{files: map[string]string{name: "old"}}
		if Validate(in, change(name, "new")) == nil {
			t.Errorf("拒否しなかったパス %q", name)
		}
	}
	for _, name := range []string{"a", "src/足し算.go", ".gitignore", "foo..bar", "a/b c", strings.Repeat("a", 512)} {
		in := Input{files: map[string]string{name: "old"}}
		if err := Validate(in, change(name, "新\n")); err != nil {
			t.Errorf("有効なパス %q: %v", name, err)
		}
	}
}

func TestValidateChanges(t *testing.T) {
	in := Input{files: map[string]string{"a": "old", "b": ""}}
	for name, p := range map[string]Proposal{
		"empty":        {},
		"unlisted":     change("link/file", "x"),
		"unchanged":    change("a", "old"),
		"truncate":     change("a", ""),
		"invalid utf8": change("a", "\xff"),
		"nul":          change("a", "x\x00"),
		"credential":   change("a", "Bearer "+strings.Repeat("X", 20)),
		"duplicate":    {Files: []Change{{"a", "x"}, {"a", "y"}}},
		"too large":    change("a", strings.Repeat("a", maxBytes+1)),
	} {
		if Validate(in, p) == nil {
			t.Errorf("拒否しなかった変更 %s", name)
		}
	}
	p := Proposal{Files: []Change{{"a", strings.Repeat("a", maxBytes-3)}, {"b", "あ"}}}
	if err := Validate(in, p); err != nil {
		t.Fatal(err)
	}
	p.Files[1].Content += "!"
	if Validate(in, p) == nil {
		t.Fatal("合計バイト数の超過を許可した")
	}
	p = Proposal{}
	for i := 0; i <= maxFiles; i++ {
		name := fmt.Sprintf("file-%d", i)
		in.files[name] = ""
		p.Files = append(p.Files, Change{name, "new"})
		if (Validate(in, p) == nil) != (i < maxFiles) {
			t.Fatalf("変更数 %d の判定が不正", i+1)
		}
	}
}
