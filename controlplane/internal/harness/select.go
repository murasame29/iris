package harness

import (
	"cmp"
	"encoding/json/v2"
	"fmt"
	"path"
	"slices"
	"strings"
)

var errPromptTooLarge = fmt.Errorf("%w: instruction and complete target files do not fit in the %d-byte prompt", errInput, maxPrompt)

// 「note.mdを」のような表記を拾い、別のパスやファイル名の一部分は除く。
func mentioned(text, name string) bool {
	if name == "" {
		return false
	}
	isPath := func(b byte) bool {
		return 'a' <= b && b <= 'z' || '0' <= b && b <= '9' || strings.ContainsRune("/_.-", rune(b))
	}
	for offset := 0; offset < len(text); {
		i := strings.Index(text[offset:], name)
		if i < 0 {
			break
		}
		start := offset + i
		offset = start + len(name)
		before, after := strings.TrimSuffix(text[:start], "./"), text[offset:]
		if (before == "" || !isPath(before[len(before)-1])) &&
			(after == "" || !isPath(after[0]) || after[0] == '.' && (len(after) == 1 || !isPath(after[1]))) {
			return true
		}
	}
	return false
}

type rankedFile struct {
	sourceFile
	priority int
}

const requiredPriority = 4

func rankFiles(instruction string, sources []sourceFile) []rankedFile {
	text := strings.ToLower(instruction)
	dirs, exts := map[string]bool{}, map[string]bool{}
	files := make([]rankedFile, 0, len(sources))
	for _, f := range sources {
		name := strings.ToLower(f.path)
		r := rankedFile{sourceFile: f}
		if mentioned(text, name) || mentioned(text, path.Base(name)) {
			r.priority = requiredPriority
			dirs[path.Dir(f.path)] = true
			if ext := path.Ext(name); ext != "" {
				exts[ext] = true
			}
		}
		files = append(files, r)
	}
	for i, f := range files {
		if f.priority == requiredPriority {
			continue
		}
		if dirs[path.Dir(f.path)] {
			files[i].priority += 2
		}
		if exts[strings.ToLower(path.Ext(f.path))] {
			files[i].priority++
		}
	}
	if len(dirs) != 0 {
		files = slices.DeleteFunc(files, func(f rankedFile) bool { return f.priority == 0 })
	}
	slices.SortFunc(files, func(a, b rankedFile) int {
		return cmp.Or(cmp.Compare(b.priority, a.priority), cmp.Compare(a.path, b.path))
	})
	return files
}

// 指示で名指ししたファイルは必須。関連ファイルは全文が入るものだけを追加する。
func selectFiles(instruction string, sources []sourceFile) (map[string]string, error) {
	selected := make(map[string]string)
	empty, err := userPrompt(instruction, selected)
	if err != nil {
		return nil, errInput
	}
	remaining := maxPrompt - len(systemPrompt) - len(empty)
	for _, f := range rankFiles(instruction, sources) {
		// 空の files の括弧は計上済み。2 件目以降は区切りのカンマも数える。
		entry, err := json.Marshal(map[string]string{f.path: f.content})
		if err != nil {
			return nil, errInput
		}
		size := len(entry) - 2
		if len(selected) > 0 {
			size++
		}
		if f.tooLarge || size > remaining {
			if f.priority == requiredPriority {
				return nil, errPromptTooLarge
			}
			continue
		}
		selected[f.path] = f.content
		remaining -= size
	}
	if len(selected) == 0 {
		return nil, errPromptTooLarge
	}
	return selected, nil
}
