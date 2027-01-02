// Package diffpolicy は修正コミットの差分を、CI に渡す前に管理側で検査する。
// 背景は docs/adr/0002-execution.md を参照。
package diffpolicy

import (
	"fmt"
	"path"
	"strings"
)

// Kind は変更の種類。
type Kind string

const (
	Added    Kind = "added"
	Modified Kind = "modified"
	Deleted  Kind = "deleted"
	Renamed  Kind = "renamed"
)

const (
	modeSymlink   = "120000"
	modeSubmodule = "160000"
)

// Change は 1 ファイルの変更。名前変更のときは OldPath に移動元が入る。
type Change struct {
	Path      string
	OldPath   string
	Kind      Kind
	OldMode   string
	Mode      string
	Symlink   bool
	Submodule bool
	Binary    bool
	Size      int64
}

// Policy は許可する変更の範囲。許可パスは完全一致か接頭辞（末尾 /）で指定し、glob は使わない。
type Policy struct {
	AllowPaths    []string
	AllowPrefixes []string
	MaxFiles      int
	MaxFileSize   int64
}

// Violation は 1 件の違反。
type Violation struct {
	Path   string
	Reason string
}

func (v Violation) String() string { return fmt.Sprintf("%s: %s", v.Path, v.Reason) }

// Check は変更一覧を検査して、違反をすべて返す。空なら許可。
func Check(p Policy, changes []Change) []Violation {
	var vs []Violation
	add := func(path, reason string) { vs = append(vs, Violation{Path: path, Reason: reason}) }

	if len(changes) > p.MaxFiles {
		add("", fmt.Sprintf("changed files %d exceed the limit %d", len(changes), p.MaxFiles))
	}
	for _, c := range changes {
		paths := []string{c.Path}
		if c.OldPath != "" || c.Kind == Renamed {
			paths = append(paths, c.OldPath)
		}
		for _, pth := range paths {
			if reason := pathProblem(pth); reason != "" {
				add(pth, reason)
				continue
			}
			if protectedPath(pth) {
				add(pth, "protected path (.git, .gitea, .github)")
				continue
			}
			if !p.allowed(clean(pth)) {
				add(pth, "path is not allowed")
			}
		}
		if c.Symlink || c.Mode == modeSymlink || c.OldMode == modeSymlink {
			add(c.Path, "symbolic link")
		}
		if c.Submodule || c.Mode == modeSubmodule || c.OldMode == modeSubmodule {
			add(c.Path, "submodule")
		}
		if execBit(c.Mode) != execBit(c.OldMode) && c.Kind != Deleted {
			add(c.Path, "executable bit change")
		}
		if c.Binary {
			add(c.Path, "binary file")
		}
		if c.Size > p.MaxFileSize {
			add(c.Path, fmt.Sprintf("size %d exceeds the limit %d", c.Size, p.MaxFileSize))
		}
	}
	return vs
}

// execBit は mode の実行ビットを返す。空（存在しない側）は実行ビットなしとして扱う。
func execBit(mode string) bool { return mode == "100755" }

func (p Policy) allowed(pth string) bool {
	for _, a := range p.AllowPaths {
		if pth == a {
			return true
		}
	}
	for _, pre := range p.AllowPrefixes {
		if strings.HasSuffix(pre, "/") && strings.HasPrefix(pth, pre) {
			return true
		}
	}
	return false
}

func pathProblem(p string) string {
	if p == "" {
		return "empty path"
	}
	for _, r := range p {
		if r < 0x20 || r == 0x7f {
			return "control character in path"
		}
	}
	if strings.HasPrefix(p, "/") || strings.Contains(p, "\\") {
		return "absolute or backslash path"
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == ".." {
			return "path contains .."
		}
		if seg == "" || seg == "." {
			return "path is not normalized"
		}
	}
	return ""
}

func clean(p string) string { return path.Clean(p) }

func protectedPath(p string) bool {
	for _, seg := range strings.Split(p, "/") {
		switch strings.ToLower(seg) {
		case ".git", ".gitea", ".github":
			return true
		}
	}
	return false
}
