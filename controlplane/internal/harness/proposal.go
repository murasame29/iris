// Package harness は管理側が選んだドライバの修正案を検査し、専用の作業領域に適用する。
package harness

import (
	"errors"
	"io/fs"
	"maps"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

const (
	maxFiles = 16
	maxBytes = 256 << 10
)

var (
	errInput    = errors.New("invalid harness input")
	errProposal = errors.New("invalid harness proposal")
)

// Input のファイルは読み取り専用のスナップショット。作業ディレクトリの場所は渡さない。
type Input struct {
	Instruction string
	Current     Guard
	files       map[string]string
}

func (in Input) Paths() []string {
	return slices.Sorted(maps.Keys(in.files))
}

func (in Input) ReadFile(path string) (string, error) {
	text, ok := in.files[path]
	if !ok {
		return "", fs.ErrNotExist
	}
	return text, nil
}

type Proposal struct {
	Files []Change `json:"files"`
}

type Change struct {
	Path    string `json:"path"`
	Content string `json:"content"`
}

// Validate はスナップショットに含めた通常ファイルへの変更だけを許す。I/O は行わない。
func Validate(in Input, p Proposal) error {
	if len(p.Files) == 0 || len(p.Files) > maxFiles {
		return errProposal
	}
	remaining := maxBytes
	seen := make(map[string]bool, len(p.Files))
	for _, f := range p.Files {
		if !validPath(f.Path) || seen[f.Path] || len(f.Content) == 0 || len(f.Content) > remaining {
			return errProposal
		}
		before, ok := in.files[f.Path]
		if !ok || before == f.Content || !validText(f.Content) {
			return errProposal
		}
		seen[f.Path] = true
		remaining -= len(f.Content)
	}
	return nil
}

func validPath(path string) bool {
	if len(path) > 512 || path == "." || !fs.ValidPath(path) || strings.ContainsAny(path, "\\:") ||
		strings.IndexFunc(path, func(r rune) bool { return r < 32 || r == 127 }) >= 0 || credential.MatchString(path) {
		return false
	}
	for part := range strings.SplitSeq(strings.ToLower(path), "/") {
		switch strings.TrimRight(part, ". ") {
		case "", ".git", ".gitea", ".github":
			return false
		}
	}
	return true
}

// poc/harness/kiro-edit.ts と同じ既知の形式を検出する。検出した値や場所は返さない。
var credential = regexp.MustCompile(strings.Join([]string{
	`-----BEGIN (?:[A-Z0-9]+ ){0,4}PRIVATE KEY(?: BLOCK)?-----`,
	`(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{30,}`,
	`(?:AKIA|ASIA)[A-Z0-9]{16}`,
	`(?:^|[^A-Za-z0-9])(?:sk-|[sr]k_live_|glpat-|xox[abprs]-|npm_)[A-Za-z0-9_-]{20,}`,
	`AIza[A-Za-z0-9_-]{35}`,
	`eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{16,}`,
	`(?i:\bBearer\s+[a-z0-9._~+/-]{12,})`,
	`(?i:(?:^|[^a-z0-9])(?:aws_secret_access_key|api[_-]?key|client[_-]?secret|access[_-]?token|password|passwd)["']?\s*[:=]\s*["']?[a-z0-9_~+/-]{16,})`,
}, "|"))

func validText(s string) bool {
	return utf8.ValidString(s) && !strings.ContainsRune(s, 0) && !credential.MatchString(s)
}

func validInstruction(s string) bool {
	return len(s) <= 8192 && strings.TrimSpace(s) != "" && validText(s)
}
