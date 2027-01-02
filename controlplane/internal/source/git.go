package source

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
)

// CommitAll は日時の固定ができず、git add が除外設定やフィルターを適用する。
func commit(ctx context.Context, dir string, files []file, want TreeSHA) (InternalSHA, error) {
	// Push でも作業領域内のフックを起動しない。
	if _, err := runGit(ctx, dir, "", "config", "--local", "core.hooksPath", "/dev/null"); err != nil {
		return "", err
	}
	var paths strings.Builder
	for _, f := range files {
		paths.WriteString("./" + f.name + "\n")
	}
	out, err := runGit(ctx, dir, paths.String(), "hash-object", "-w", "--no-filters", "--stdin-paths")
	if err != nil {
		return "", err
	}
	ids := strings.Fields(out)
	if len(ids) != len(files) {
		return "", errors.New("missing source blobs")
	}
	var index strings.Builder
	for n, f := range files {
		fmt.Fprintf(&index, "%s %s\t%s%c", f.mode, ids[n], f.name, 0)
	}
	if _, err := runGit(ctx, dir, index.String(), "update-index", "-z", "--index-info"); err != nil {
		return "", err
	}
	tree, err := runGit(ctx, dir, "", "write-tree")
	if err != nil {
		return "", err
	}
	if tree != string(want) {
		return "", ErrTreeMismatch
	}
	id, err := runGit(ctx, dir, "", "commit-tree", tree, "-m", "Import source snapshot")
	if err != nil {
		return "", err
	}
	if !validSHA(id) {
		return "", errors.New("invalid source commit")
	}
	if _, err := runGit(ctx, dir, "", "update-ref", "HEAD", id); err != nil {
		return "", err
	}
	return InternalSHA(id), nil
}

func runGit(ctx context.Context, dir, input string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, "git", append([]string{"-C", dir, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"}, args...)...)
	cmd.Env = []string{
		"PATH=" + os.Getenv("PATH"), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1", "GIT_ATTR_NOSYSTEM=1",
		"GIT_AUTHOR_NAME=iris", "GIT_AUTHOR_EMAIL=iris@localhost.invalid", "GIT_AUTHOR_DATE=946684800 +0000",
		"GIT_COMMITTER_NAME=iris", "GIT_COMMITTER_EMAIL=iris@localhost.invalid", "GIT_COMMITTER_DATE=946684800 +0000",
	}
	cmd.Stdin = strings.NewReader(input)
	out, err := cmd.Output()
	if err != nil {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		return "", fmt.Errorf("git %s failed", args[0])
	}
	return strings.TrimSpace(string(out)), nil
}
