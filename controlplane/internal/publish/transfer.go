package publish

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/murasame29/iris/controlplane/internal/approval"
	"github.com/murasame29/iris/controlplane/internal/diffpolicy"
	"github.com/murasame29/iris/controlplane/internal/harness"
	"github.com/murasame29/iris/controlplane/internal/source"
)

const (
	maxChanges  = 100
	maxBlob     = 1 << 20
	maxTransfer = 8 << 20
)

var (
	ErrUnsupportedChange = errors.New("unsupported Git change")
	ErrRefExists         = errors.New("destination ref already exists")
	objectID             = regexp.MustCompile("^[a-f0-9]{40}$")
)

func validObjectID(id string) bool {
	return objectID.MatchString(id) && id != strings.Repeat("0", 40)
}

// NewTransfer は管理側のローカル Git から新規 ref にだけ転送する。
// 先に ref を作る既存の Publish には接続できない。internal/source/README.md を参照。
func (g GitHub) NewTransfer(dir string, base source.Snapshot, current harness.Guard) Transfer {
	return func(ctx context.Context, token string, a approval.Approval, head string) error {
		if !a.Valid() || token == "" || strings.ContainsAny(token, " \t\r\n") || dir == "" ||
			head != branchName(a) || head == a.Branch || string(base.GitHubSHA) != a.BaseSHA ||
			!validObjectID(string(base.InternalSHA)) || !validObjectID(string(base.TreeSHA)) {
			return InvalidApproval
		}
		ctx, cancel := context.WithDeadline(ctx, a.ExpiresAt)
		defer cancel()
		if err := current.Check(ctx); err != nil {
			return err
		}
		changes, tree, err := prepareChanges(ctx, dir, base, a.HeadSHA)
		if err != nil {
			return err
		}
		api := "/repos/" + a.Repository + "/git/"
		var upstream gitCommit
		if err := g.request(ctx, token, api+"commits/"+a.BaseSHA, nil, &upstream); err != nil {
			return err
		}
		if upstream.SHA != a.BaseSHA || upstream.Tree.SHA != string(base.TreeSHA) {
			return source.ErrTreeMismatch
		}
		var refs []ref
		if err := g.request(ctx, token, api+"matching-refs/heads/"+head, nil, &refs); err != nil {
			return err
		}
		if refs == nil {
			return errResponse
		}
		for _, r := range refs {
			if r.Ref == "refs/heads/"+head {
				return ErrRefExists
			}
		}
		if err := g.checkTransferTarget(ctx, token, a); err != nil {
			return err
		}
		post := func(path string, body, result any) error {
			if err := current.Check(ctx); err != nil {
				return err
			}
			return g.request(ctx, token, api+path, body, result)
		}
		id, err := upload(post, upstream, tree, changes)
		if err != nil {
			return err
		}
		if err := g.checkTransferTarget(ctx, token, a); err != nil {
			return err
		}
		body := map[string]string{"ref": "refs/heads/" + head, "sha": id}
		var created ref
		if err := post("refs", body, &created); err != nil {
			return err
		}
		if !created.valid(head) || created.Object.SHA != id {
			return errResponse
		}
		return g.verifyTransfer(ctx, token, a, head, id, tree)
	}
}

func (g GitHub) checkTransferTarget(ctx context.Context, token string, a approval.Approval) error {
	actor, err := g.actor(ctx, token, a.OwnerID)
	if err != nil {
		return err
	}
	target, err := g.target(ctx, token, a, actor)
	if err != nil {
		return err
	}
	if target.BaseSHA != a.BaseSHA {
		return BaseChanged
	}
	return ctx.Err()
}

type gitObject struct{ SHA string }
type gitCommit struct {
	SHA     string
	Tree    gitObject
	Parents []gitObject
}

func (c gitCommit) check(tree, parent string) error {
	if c.Tree.SHA != tree {
		return source.ErrTreeMismatch
	}
	if !validObjectID(c.SHA) || c.SHA == parent || len(c.Parents) != 1 || c.Parents[0].SHA != parent {
		return errResponse
	}
	return nil
}

type treeEntry struct {
	Path string  `json:"path"`
	Mode string  `json:"mode"`
	Type string  `json:"type"`
	SHA  *string `json:"sha"` // 削除は null
	data []byte
}

func upload(post func(string, any, any) error, base gitCommit, tree string, entries []treeEntry) (string, error) {
	for i, e := range entries {
		if e.data == nil {
			continue
		}
		var blob gitObject
		body := map[string]string{"encoding": "base64", "content": base64.StdEncoding.EncodeToString(e.data)}
		if err := post("blobs", body, &blob); err != nil {
			return "", err
		}
		if !validObjectID(blob.SHA) {
			return "", errResponse
		}
		entries[i].SHA = &blob.SHA
	}
	var result gitObject
	body := map[string]any{"base_tree": base.Tree.SHA, "tree": entries}
	if err := post("trees", body, &result); err != nil {
		return "", err
	}
	if result.SHA != tree {
		return "", source.ErrTreeMismatch
	}
	var created gitCommit
	body = map[string]any{"message": "Apply approved Iris repair", "tree": tree, "parents": []string{base.SHA}}
	if err := post("commits", body, &created); err != nil {
		return "", err
	}
	if err := created.check(tree, base.SHA); err != nil {
		return "", err
	}
	return created.SHA, nil
}

// 作成後の競合や照合失敗でも他者の更新を削除しない。
func (g GitHub) verifyTransfer(ctx context.Context, token string, a approval.Approval, head, id, tree string) error {
	api := "/repos/" + a.Repository + "/git/"
	got, err := g.readRef(ctx, token, a.Repository, head)
	if err != nil {
		return err
	}
	if got != id {
		return PublishedHeadChanged
	}
	var commit gitCommit
	if err := g.request(ctx, token, api+"commits/"+got, nil, &commit); err != nil {
		return err
	}
	if commit.SHA != id {
		return PublishedHeadChanged
	}
	return commit.check(tree, a.BaseSHA)
}

func prepareChanges(ctx context.Context, dir string, base source.Snapshot, head string) ([]treeEntry, string, error) {
	from := string(base.InternalSHA)
	before, err := localTree(ctx, dir, from)
	if err != nil {
		return nil, "", err
	}
	if before != string(base.TreeSHA) {
		return nil, "", source.ErrTreeMismatch
	}
	tree, err := localTree(ctx, dir, head)
	if err != nil {
		return nil, "", err
	}
	raw, err := readGit(ctx, dir, maxBlob, "diff-tree", "-r", "--raw", "-z", "--no-renames", "--no-abbrev", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", from, head, "--")
	if err != nil {
		return nil, "", err
	}
	changes, err := diffpolicy.ParseRaw(string(raw))
	if err != nil || len(changes) == 0 || len(changes) > maxChanges {
		return nil, "", ErrUnsupportedChange
	}
	entries := make([]treeEntry, 0, len(changes))
	total := 0
	for _, c := range changes {
		// 許可範囲は承認時に検査済み。保護パスとモードの制約はここでも適用する。
		policy := diffpolicy.Policy{AllowPaths: []string{c.Path}, MaxFiles: 1, MaxFileSize: maxBlob}
		if !utf8.ValidString(c.Path) || len(diffpolicy.Check(policy, []diffpolicy.Change{c})) != 0 ||
			(c.OldMode == "100755" && c.Mode != c.OldMode) {
			return nil, "", ErrUnsupportedChange
		}
		for part := range strings.SplitSeq(c.Path, "/") {
			if strings.EqualFold(part, ".gitmodules") {
				return nil, "", ErrUnsupportedChange
			}
		}
		e := treeEntry{Path: c.Path, Mode: c.OldMode, Type: "blob"}
		if c.Kind != diffpolicy.Added {
			if _, err := readText(ctx, dir, from, c.Path); err != nil {
				return nil, "", err
			}
		}
		if c.Kind != diffpolicy.Deleted {
			e.Mode = c.Mode
			e.data, err = readText(ctx, dir, head, c.Path)
			if err != nil {
				return nil, "", err
			}
			total += len(e.data)
			if total > maxTransfer {
				return nil, "", ErrUnsupportedChange
			}
		}
		entries = append(entries, e)
	}
	return entries, tree, nil
}

func localTree(ctx context.Context, dir, id string) (string, error) {
	data, err := readGit(ctx, dir, 128, "rev-parse", id+"^{commit}", id+"^{tree}")
	if err != nil {
		return "", err
	}
	fields := strings.Fields(string(data))
	if len(fields) != 2 || fields[0] != id || !validObjectID(fields[1]) {
		return "", ErrUnsupportedChange
	}
	return fields[1], nil
}

func readText(ctx context.Context, dir, id, name string) ([]byte, error) {
	data, err := readGit(ctx, dir, maxBlob, "cat-file", "blob", id+":"+name)
	if err != nil {
		return nil, err
	}
	if !utf8.Valid(data) || bytes.IndexFunc(data, func(r rune) bool {
		return r < 0x20 && r != '\t' && r != '\r' && r != '\n' && r != '\f'
	}) >= 0 {
		return nil, ErrUnsupportedChange
	}
	return data, nil
}

// コミットのオブジェクトを直接読み、作業領域、置換 ref、外部フィルターを使わない。
func readGit(ctx context.Context, dir string, limit int64, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "git", append([]string{"-C", dir, "--no-replace-objects", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"}, args...)...)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_ALLOW_PROTOCOL=", "GIT_TERMINAL_PROMPT=0"}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	data, readErr := io.ReadAll(io.LimitReader(stdout, limit+1))
	stdout.Close()
	err = cmd.Wait()
	switch {
	case ctx.Err() != nil:
		return nil, ctx.Err()
	case int64(len(data)) > limit:
		return nil, ErrUnsupportedChange
	case err != nil || readErr != nil:
		return nil, fmt.Errorf("git %s failed", args[0])
	}
	return data, nil
}
