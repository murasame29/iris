package harness

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"regexp"
)

var sensitivePath = regexp.MustCompile(`(?i)secret|credential|password|passwd|private|token|api[._-]?key|id_rsa|id_ed25519|\.pem\b|(?:^|[./_-])(?:env|keys?|auth|certs?)(?:[./_-]|$)`)

type sourceFile struct {
	path, content string
	tooLarge      bool
}

func snapshot(ctx context.Context, root *os.Root) ([]sourceFile, error) {
	var files []sourceFile
	remaining := 8 << 20
	entries := 0
	err := fs.WalkDir(root.FS(), ".", func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return errInput
		}
		if err := active(ctx); err != nil {
			return err
		}
		if path == "." {
			return nil
		}
		entries++
		if entries > 4096 {
			return errInput
		}
		if !validPath(path) || sensitivePath.MatchString(path) {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() {
			return nil
		}
		f, err := root.Open(path)
		if err != nil {
			return errInput
		}
		defer f.Close()
		data, err := io.ReadAll(io.LimitReader(f, maxPrompt+1))
		if err != nil {
			return errInput
		}
		remaining -= len(data)
		if remaining < 0 {
			return errInput
		}
		if len(data) > maxPrompt {
			files = append(files, sourceFile{path: path, tooLarge: true})
		} else if validText(string(data)) {
			files = append(files, sourceFile{path: path, content: string(data)})
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if len(files) == 0 {
		return nil, errInput
	}
	return files, nil
}

// openTarget は提案後にも各要素を再検査し、対象の同一性と変更前の本文を確かめる。
func openTarget(root *os.Root, path, before string) (*os.File, error) {
	for i := range path {
		if path[i] == '/' {
			info, err := root.Lstat(path[:i])
			if err != nil || !info.IsDir() {
				return nil, errProposal
			}
		}
	}
	info, err := root.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return nil, errProposal
	}
	f, err := root.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		return nil, errProposal
	}
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) {
		f.Close()
		return nil, errProposal
	}
	data, err := io.ReadAll(io.LimitReader(f, int64(len(before)+1)))
	if err != nil || string(data) != before {
		f.Close()
		return nil, errProposal
	}
	return f, nil
}

func apply(ctx context.Context, root *os.Root, in Input, p Proposal) (retErr error) {
	targets := make([]*os.File, len(p.Files))
	for i, change := range p.Files {
		if err := active(ctx); err != nil {
			return err
		}
		f, err := openTarget(root, change.Path, in.files[change.Path])
		if err != nil {
			return err
		}
		defer func() {
			if closeErr := f.Close(); closeErr != nil && retErr == nil {
				retErr = errors.New("cannot close harness target")
			}
		}()
		targets[i] = f
	}
	for i, change := range p.Files {
		if err := active(ctx); err != nil {
			return err
		}
		f := targets[i]
		if _, err := f.WriteAt([]byte(change.Content), 0); err != nil || f.Truncate(int64(len(change.Content))) != nil {
			return errors.New("cannot apply harness proposal")
		}
	}
	return nil
}
