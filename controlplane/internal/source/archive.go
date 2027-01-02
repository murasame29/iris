package source

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"strings"
	"unicode"
	"unicode/utf8"
)

var (
	ErrArchive = errors.New("invalid or unsupported source archive")
	ErrLimit   = errors.New("source archive exceeds limit")
)

type limits struct {
	files                 int
	file, total, expanded int64
}

type file struct {
	name string
	mode string
}

func safePath(name string) bool {
	if len(name) > 1024 || !utf8.ValidString(name) || !fs.ValidPath(name) || name == "." ||
		strings.ContainsAny(name, "\\:") || strings.IndexFunc(name, unicode.IsControl) >= 0 || strings.Count(name, "/") > 64 {
		return false
	}
	for part := range strings.SplitSeq(name, "/") {
		switch strings.ToLower(strings.TrimRight(part, ". ")) {
		case "", ".git", ".gitmodules", "git~1":
			return false
		}
	}
	return true
}

// ファイルの実行可否は index にだけ反映し、展開先では実行させない。
func unpack(root *os.Root, name string, tr *tar.Reader, size int64) error {
	if err := root.MkdirAll(path.Dir(name), 0700); err != nil {
		if errors.Is(err, fs.ErrExist) {
			return ErrArchive
		}
		return err
	}
	f, err := root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if errors.Is(err, fs.ErrExist) {
		return ErrArchive
	}
	if err != nil {
		return err
	}
	_, copyErr := io.CopyN(f, tr, size)
	closeErr := f.Close()
	if copyErr != nil {
		return copyErr
	}
	return closeErr
}

func extract(ctx context.Context, dir string, src io.Reader, l limits) ([]file, error) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	wire := &io.LimitedReader{R: src, N: (128 << 20) + 1}
	gz, err := gzip.NewReader(wire)
	if err != nil {
		return nil, ErrArchive
	}
	defer gz.Close()
	stream := &io.LimitedReader{R: gz, N: l.expanded + 1}
	files, err := readTar(ctx, root, tar.NewReader(stream), l)
	if err == nil {
		// tar の終端以降も gzip のチェックサムと展開量を検査する。
		err = checkPadding(stream)
	}
	switch {
	case ctx.Err() != nil:
		return nil, ctx.Err()
	case stream.N == 0 || wire.N == 0:
		return nil, ErrLimit
	case errors.Is(err, io.ErrUnexpectedEOF), errors.Is(err, tar.ErrHeader), errors.Is(err, tar.ErrInsecurePath),
		errors.Is(err, gzip.ErrChecksum), errors.Is(err, gzip.ErrHeader):
		return nil, ErrArchive
	case err != nil:
		return nil, err
	}
	return files, nil
}

func checkPadding(r io.Reader) error {
	var buf [32768]byte
	for {
		n, err := r.Read(buf[:])
		for _, b := range buf[:n] {
			if b != 0 {
				return ErrArchive
			}
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
	}
}

func readTar(ctx context.Context, root *os.Root, tr *tar.Reader, l limits) ([]file, error) {
	var prefix string
	var files []file
	var total int64
	for n := 0; ; n++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		if n >= 2*l.files+2 {
			return nil, ErrLimit
		}
		name := strings.TrimSuffix(h.Name, "/")
		if !safePath(name) || h.Linkname != "" || h.Mode & ^int64(0777) != 0 {
			return nil, ErrArchive
		}
		if h.Typeflag == tar.TypeXGlobalHeader && n == 0 {
			continue
		}
		top, rel, _ := strings.Cut(name, "/")
		if prefix == "" {
			prefix = top
		}
		if prefix != top {
			return nil, ErrArchive
		}
		switch h.Typeflag {
		case tar.TypeDir:
			if h.Size != 0 {
				return nil, ErrArchive
			}
			continue
		case tar.TypeReg:
			if rel == "" || name != h.Name || h.Size < 0 {
				return nil, ErrArchive
			}
		default:
			return nil, ErrArchive
		}
		if len(files) >= l.files || h.Size > l.file || h.Size > l.total-total {
			return nil, ErrLimit
		}
		mode := "100644"
		switch h.Mode & 0111 {
		case 0111:
			mode = "100755"
		case 0:
		default:
			return nil, ErrArchive
		}
		if err := unpack(root, rel, tr, h.Size); err != nil {
			return nil, err
		}
		files = append(files, file{rel, mode})
		total += h.Size
	}
	if prefix == "" {
		return nil, ErrArchive
	}
	return files, nil
}
