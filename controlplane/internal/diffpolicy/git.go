package diffpolicy

import (
	"fmt"
	"strconv"
	"strings"
)

// ParseRaw は `git diff --raw -z --no-renames` の出力を変更一覧にする。
func ParseRaw(out string) ([]Change, error) {
	fields := strings.Split(out, "\x00")
	var changes []Change
	for i := 0; i < len(fields); i++ {
		head := fields[i]
		if head == "" {
			continue
		}
		parts := strings.Fields(strings.TrimPrefix(head, ":"))
		if !strings.HasPrefix(head, ":") || len(parts) != 5 || i+1 >= len(fields) {
			return nil, fmt.Errorf("unexpected raw diff record %q", head)
		}
		i++
		if fields[i] == "" {
			return nil, fmt.Errorf("empty path in raw diff record %q", head)
		}
		c := Change{Path: fields[i], OldMode: parts[0], Mode: parts[1]}
		switch parts[4] {
		case "A":
			c.Kind, c.OldMode = Added, ""
		case "D":
			c.Kind, c.Mode = Deleted, ""
		case "M", "T":
			c.Kind = Modified
		default:
			return nil, fmt.Errorf("unsupported diff status %q", parts[4])
		}
		c.Symlink = c.Mode == modeSymlink || c.OldMode == modeSymlink
		c.Submodule = c.Mode == modeSubmodule || c.OldMode == modeSubmodule
		changes = append(changes, c)
	}
	return changes, nil
}

// MarkBinary は `git diff --numstat -z --no-renames` の出力から Binary を設定する。
func MarkBinary(changes []Change, numstat string) error {
	binary := map[string]bool{}
	for _, rec := range strings.Split(numstat, "\x00") {
		if rec == "" {
			continue
		}
		parts := strings.SplitN(rec, "\t", 3)
		if len(parts) != 3 {
			return fmt.Errorf("unexpected numstat record %q", rec)
		}
		if parts[0] == "-" && parts[1] == "-" {
			binary[parts[2]] = true
		}
	}
	for i := range changes {
		changes[i].Binary = binary[changes[i].Path]
	}
	return nil
}

// ParseSize は `git cat-file -s` の出力を読む。
func ParseSize(s string) (int64, error) {
	return strconv.ParseInt(strings.TrimSpace(s), 10, 64)
}
