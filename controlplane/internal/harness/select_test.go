package harness

import (
	"context"
	"errors"
	"maps"
	"slices"
	"strings"
	"testing"
)

func TestSelectFilesPriority(t *testing.T) {
	text := strings.Repeat("x", 6000)
	sources := []sourceFile{
		{path: "note.md", tooLarge: true},
		{path: "note.md.bak", tooLarge: true},
		{path: "src/note.md", content: text},
		{path: "src/z.md", content: text},
		{path: "src/a.txt", content: text},
		{path: "other/a.md", content: text},
		{path: "src/b.md", content: text},
		{path: "other/a.txt", content: "unrelated"},
	}
	for range 2 {
		before := slices.Clone(sources)
		got, err := selectFiles("src/note.mdを直す", sources)
		if err != nil || !maps.Equal(got, map[string]string{"src/note.md": text, "src/b.md": text}) {
			t.Fatalf("同じディレクトリ・拡張子のファイルをパス順に選べなかった: %v", err)
		}
		if !slices.Equal(before, sources) {
			t.Fatal("選択時に入力を変更した")
		}
		slices.Reverse(sources)
	}
}

func TestMentionedFileName(t *testing.T) {
	for text, want := range map[string]bool{
		"note.mdを変更": true, "Fix ./note.md.": true, "docs/note.md と note.md": true,
		"docs/note.md": false, "other-note.md": false, "note.md.bak": false, "note.mdnote.md": false,
	} {
		if mentioned(text, "note.md") != want {
			t.Errorf("ファイル名の判定が不正: %q", text)
		}
	}
}

func TestSelectFilesExactBudget(t *testing.T) {
	const instruction = "note.md と 次.md を修正\n"
	files := map[string]string{"docs/note.md": "\"\n", "次.md": "あ"}
	data, err := userPrompt(instruction, files)
	if err != nil {
		t.Fatal(err)
	}
	files["次.md"] += strings.Repeat("x", maxPrompt-len(systemPrompt)-len(data))
	sources := []sourceFile{
		{path: "docs/note.md", content: files["docs/note.md"]},
		{path: "次.md", content: files["次.md"]},
	}
	got, err := selectFiles(instruction, sources)
	if err != nil || !maps.Equal(got, files) {
		t.Fatalf("上限ちょうどで全文を送れない: %v", err)
	}
	if _, err := chatRequest(Input{Instruction: instruction, files: got}); err != nil {
		t.Fatal(err)
	}
	sources[1].content += "!"
	if got, err := selectFiles(instruction, sources); !errors.Is(err, errPromptTooLarge) || got != nil {
		t.Fatal("必須のファイルが合計で 1 バイト超過したのに選択した")
	}
}

func TestRunRefusesOversizedTargetBeforeProposing(t *testing.T) {
	for reason, content := range map[string]string{
		"raw":                   strings.Repeat("x", 15221),
		"escaped":               strings.Repeat("\n", maxPrompt/2),
		"beyond snapshot limit": strings.Repeat("x", maxBytes+1),
	} {
		t.Run(reason, func(t *testing.T) {
			dir := workspace(t, map[string]string{"docs/README.md": content, "note.md": "old"})
			d := driverFunc(func(context.Context, Input) (Proposal, error) {
				t.Error("全文を送れないのにドライバを起動した")
				return Proposal{}, nil
			})
			if err := Run(deadline(t), dir, d, "README.md を翻訳", allow); !errors.Is(err, errPromptTooLarge) {
				t.Fatalf("入力上限のエラーにならなかった: %v", err)
			}
			checkFile(t, dir, "docs/README.md", content)
		})
	}
}

func TestRunRejectsChangesOutsideSelection(t *testing.T) {
	dir := workspace(t, map[string]string{"note.md": "old", "src/other.go": "old"})
	d := driverFunc(func(_ context.Context, in Input) (Proposal, error) {
		if !slices.Equal(in.Paths(), []string{"note.md"}) {
			t.Error("無関係なファイルが含まれる")
		}
		return change("src/other.go", "new"), nil
	})
	if err := Run(deadline(t), dir, d, "note.md を変更", allow); !errors.Is(err, errProposal) {
		t.Fatalf("選択外のファイルを変更できた: %v", err)
	}
	checkFile(t, dir, "src/other.go", "old")
}
