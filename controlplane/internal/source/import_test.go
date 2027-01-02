package source

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/murasame29/iris/controlplane/internal/gitea"
)

const (
	testToken = "TEST-ONLY-NOT-A-CREDENTIAL"
	testRepo  = "test-org/example"
	testSHA   = "1111111111111111111111111111111111111111"
)

func git(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1")
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("git %v: %v", args, err)
	}
	return strings.TrimSpace(string(out))
}

type entry struct {
	name string
	kind byte
	mode int64
	data string
}

func regular(name, data string) entry {
	return entry{name, tar.TypeReg, 0664, data}
}

func archive(t *testing.T, files ...entry) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for _, f := range files {
		h := &tar.Header{Name: f.name, Typeflag: f.kind, Mode: f.mode, Size: int64(len(f.data))}
		if f.kind == tar.TypeLink || f.kind == tar.TypeSymlink {
			h.Linkname = "../outside"
		}
		if err := tw.WriteHeader(h); err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(tw, f.data); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func fixture(t *testing.T, tree string, data []byte) (Importer, string) {
	t.Helper()
	root := t.TempDir()
	bare := filepath.Join(root, "iris", "task-1.git")
	git(t, root, "init", "--bare", "-b", "main", bare)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.Header.Get("Authorization") != "Bearer "+testToken || r.URL.RawQuery != "" {
			t.Error("unexpected request or credentials")
			w.WriteHeader(403)
			return
		}
		switch r.URL.Path {
		case "/repos/" + testRepo + "/git/commits/" + testSHA:
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(map[string]any{"sha": testSHA, "tree": map[string]string{"sha": tree}})
		case "/repos/" + testRepo + "/tarball/" + testSHA:
			w.Write(data)
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(srv.Close)
	return Importer{Current: func(context.Context) bool { return true }, Git: &gitea.Client{BaseURL: "file://" + root, Org: "iris"}, baseURL: srv.URL}, bare
}

func TestImport(t *testing.T) {
	const attrs = "ignored -text\n"
	files := []entry{
		{"root/", tar.TypeDir, 0775, ""},
		regular("root/.gitignore", "ignored\n"), regular("root/ignored", "raw\r\n"),
		regular("root/.gitattributes", attrs), {"root/bin/script", tar.TypeReg, 0775, "exit 1\n"},
		regular("root/space and 日本語", "hello"),
	}
	dir := t.TempDir()
	git(t, dir, "init", "-b", "main")
	for _, f := range files[1:] {
		path := filepath.Join(dir, strings.TrimPrefix(f.name, "root/"))
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(f.data), os.FileMode(f.mode)); err != nil {
			t.Fatal(err)
		}
	}
	git(t, dir, "add", "-f", ".")
	tree := git(t, dir, "write-tree")
	imp, bare := fixture(t, tree, archive(t, files...))
	tmp := t.TempDir()
	t.Setenv("TMPDIR", tmp)
	var first Snapshot
	for i, date := range []string{"2003-03-04T12:00:00Z", "2020-01-02T00:00:00Z"} {
		t.Setenv("GIT_COMMITTER_DATE", date)
		t.Setenv("GIT_AUTHOR_DATE", date)
		s, err := imp.Import(t.Context(), testToken, testRepo, testSHA, "task-1")
		if err != nil {
			t.Fatal(err)
		}
		if s.GitHubSHA != testSHA || string(s.InternalSHA) == testSHA || string(s.TreeSHA) != tree ||
			git(t, bare, "rev-parse", "main") != string(s.InternalSHA) || git(t, bare, "rev-parse", "main^{tree}") != tree {
			t.Fatalf("unexpected mapping: %+v", s)
		}
		if i > 0 && s != first {
			t.Fatalf("non-reproducible: %+v != %+v", s, first)
		}
		first = s
	}
	if git(t, bare, "log", "-1", "--format=%an %cn %at %ct") != "iris iris 946684800 946684800" {
		t.Fatal("unexpected author or timestamp")
	}
	if entries, err := os.ReadDir(tmp); err != nil || len(entries) != 0 {
		t.Fatal("temporary files left behind")
	}
}

func TestRejectArchive(t *testing.T) {
	plain := regular("repo/a", "hello")
	for _, tc := range []struct {
		name  string
		files []entry
	}{
		{"absolute", []entry{regular("/root/a", "")}},
		{"absolute after prefix", []entry{regular("repo//a", "")}},
		{"parent", []entry{regular("repo/a/../../b", "")}},
		{"invalid prefix", []entry{regular("../a", "")}},
		{"backslash", []entry{regular("repo/a\\..\\b", "")}},
		{"drive", []entry{regular("repo/C:/x", "")}},
		{"git", []entry{regular("repo/nested/.Git/config", "")}},
		{"git modules", []entry{regular("repo/.gitmodules", "[submodule \"vendor\"]\npath = vendor\n"), regular("repo/vendor/a", "a")}},
		{"symlink", []entry{{"repo/s", tar.TypeSymlink, 0777, ""}}},
		{"hardlink", []entry{plain, {"repo/h", tar.TypeLink, 0644, ""}}},
		{"char", []entry{{"repo/char", tar.TypeChar, 0644, ""}}},
		{"block", []entry{{"repo/block", tar.TypeBlock, 0644, ""}}},
		{"fifo", []entry{{"repo/fifo", tar.TypeFifo, 0644, ""}}},
		{"partial executable", []entry{{"repo/file", tar.TypeReg, 0645, ""}}},
		{"setuid", []entry{{"repo/file", tar.TypeReg, 04755, ""}}},
		{"duplicate", []entry{plain, plain}},
		{"multiple roots", []entry{plain, regular("second/path", "x")}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			imp, bare := fixture(t, strings.Repeat("a", 40), archive(t, tc.files...))
			tmp := t.TempDir()
			t.Setenv("TMPDIR", tmp)
			_, err := imp.Import(t.Context(), testToken, testRepo, testSHA, "task-1")
			if !errors.Is(err, ErrArchive) || strings.Contains(err.Error(), testToken) {
				t.Fatalf("invalid archive: %v", err)
			}
			if git(t, bare, "for-each-ref") != "" {
				t.Fatal("pushed invalid archive")
			}
			if entries, err := os.ReadDir(tmp); err != nil || len(entries) != 0 {
				t.Fatal("temporary files left behind")
			}
		})
	}
}

func TestImportRejectsTreeMismatch(t *testing.T) {
	dir := t.TempDir()
	git(t, dir, "init")
	if err := os.WriteFile(filepath.Join(dir, "file"), []byte("hello"), 0600); err != nil {
		t.Fatal(err)
	}
	git(t, dir, "add", "file")
	tree := git(t, dir, "write-tree")
	for _, tc := range []struct {
		name string
		file entry
	}{
		{"exec bit", entry{"repo/file", tar.TypeReg, 0755, "hello"}},
		{"content", regular("repo/file", "other")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			imp, bare := fixture(t, tree, archive(t, tc.file))
			_, err := imp.Import(t.Context(), testToken, testRepo, testSHA, "task-1")
			if !errors.Is(err, ErrTreeMismatch) || git(t, bare, "for-each-ref") != "" {
				t.Fatalf("unexpected result: %v", err)
			}
		})
	}
}

func TestGitlinkWithoutManifest(t *testing.T) {
	dir := t.TempDir()
	git(t, dir, "init")
	git(t, dir, "update-index", "--add", "--cacheinfo", "160000,"+testSHA+",vendor")
	imp, bare := fixture(t, git(t, dir, "write-tree"), archive(t, regular("repo/vendor/file", "hello")))
	_, err := imp.Import(t.Context(), testToken, testRepo, testSHA, "task-1")
	if !errors.Is(err, ErrTreeMismatch) || git(t, bare, "for-each-ref") != "" {
		t.Fatalf("accepted expanded gitlink: %v", err)
	}
}

func TestStoppedBeforePush(t *testing.T) {
	dir := t.TempDir()
	git(t, dir, "init")
	imp, bare := fixture(t, git(t, dir, "write-tree"), archive(t, entry{"root/", tar.TypeDir, 0775, ""}))
	checked := 0
	imp.Current = func(context.Context) bool { checked++; return checked == 1 }
	if _, err := imp.Import(t.Context(), testToken, testRepo, testSHA, "task-1"); err == nil || checked != 2 || git(t, bare, "for-each-ref") != "" {
		t.Fatal("stopped task pushed")
	}
}

func TestArchiveLimits(t *testing.T) {
	plain := regular("repo/a", "1234")
	data := archive(t, plain)
	truncated := data[:len(data)-4]
	var bomb bytes.Buffer
	bomb.Write(data)
	gz := gzip.NewWriter(&bomb)
	gz.Write(make([]byte, 1<<20))
	gz.Close()
	for _, tc := range []struct {
		name string
		data []byte
		want error
	}{
		{"at limit", archive(t, plain, regular("repo/b", "56")), nil},
		{"count", archive(t, plain, regular("repo/b", ""), regular("repo/c", "")), ErrLimit},
		{"total", archive(t, plain, regular("repo/b", "567")), ErrLimit},
		{"file", archive(t, regular("repo/a", "12345")), ErrLimit},
		{"compressed bomb", bomb.Bytes(), ErrLimit},
		{"second archive", append(bytes.Clone(data), data...), ErrArchive},
		{"truncated", truncated, ErrArchive},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := extract(t.Context(), t.TempDir(), bytes.NewReader(tc.data), limits{files: 2, file: 4, total: 6, expanded: 4096})
			if !errors.Is(err, tc.want) {
				t.Fatalf("got %v, want %v", err, tc.want)
			}
		})
	}
}

func TestGitArchive(t *testing.T) {
	dir := t.TempDir()
	git(t, dir, "init")
	if err := os.WriteFile(filepath.Join(dir, "source"), []byte("hello\n"), 0600); err != nil {
		t.Fatal(err)
	}
	git(t, dir, "add", ".")
	git(t, dir, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-m", "snapshot")
	data, err := exec.Command("git", "-C", dir, "archive", "--format=tar.gz", "--prefix=owner-repo-sha/", "HEAD").Output()
	if err != nil {
		t.Fatal(err)
	}
	imp, _ := fixture(t, git(t, dir, "rev-parse", "HEAD^{tree}"), data)
	if _, err := imp.Import(t.Context(), testToken, testRepo, testSHA, "task-1"); err != nil {
		t.Fatal(err)
	}
}

func TestImportRejectsSourceFailure(t *testing.T) {
	for _, fault := range []string{"revoked", "rate limit", "redirect", "oversized", "wrong sha"} {
		t.Run(fault, func(t *testing.T) {
			dir := t.TempDir()
			git(t, dir, "init")
			bare := filepath.Join(dir, "iris", "task-1.git")
			git(t, dir, "init", "--bare", bare)
			tree := git(t, dir, "write-tree")
			data := archive(t, entry{"root/", tar.TypeDir, 0775, ""})
			var checks atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/repos/" + testRepo + "/tarball/" + testSHA:
					if fault == "redirect" {
						http.Redirect(w, r, "/forbidden", 302)
						return
					}
					w.Write(data)
				case "/repos/" + testRepo + "/git/commits/" + testSHA:
					n := checks.Add(1)
					if fault == "revoked" && n == 2 {
						http.Error(w, testToken, 403)
						return
					}
					if fault == "rate limit" {
						http.Error(w, testToken, 429)
						return
					}
					id := testSHA
					if fault == "wrong sha" {
						id = strings.Repeat("2", 40)
					}
					w.Header().Set("Content-Type", "application/json")
					json.NewEncoder(w).Encode(map[string]any{"sha": id, "tree": map[string]string{"sha": tree}})
					if fault == "oversized" {
						w.Write([]byte(strings.Repeat(" ", 512<<10)))
					}
				default:
					t.Error("redirect followed")
					w.WriteHeader(403)
				}
			}))
			defer srv.Close()
			imp := Importer{Current: func(context.Context) bool { return true }, Git: &gitea.Client{BaseURL: "file://" + dir, Org: "iris"}, baseURL: srv.URL}
			_, err := imp.Import(t.Context(), testToken, testRepo, testSHA, "task-1")
			if err == nil || strings.Contains(err.Error(), testToken) || git(t, bare, "for-each-ref") != "" {
				t.Fatal("unverified source accepted or error leaked credentials")
			}
			if fault == "revoked" && checks.Load() != 2 {
				t.Fatal("did not reauthorize")
			}
		})
	}
}
