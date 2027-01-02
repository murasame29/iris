// Package fixer は内部 Git のコミットから修正コミットを作る。
package fixer

import "context"

// Request は修正の依頼。Ref は管理側が決める push 先の ref 名（Run と試行ごとに一意）。
type Request struct {
	Repo    string
	BaseSHA string
	Ref     string
}

// Candidate は手元に作った修正コミット。Push するまで内部 Git の ref は変わらない。
type Candidate interface {
	SHA() string
	// Dir は修正コミットを含む作業ディレクトリ（検査用）。
	Dir() string
	Push(ctx context.Context) error
	Close() error
}

// Fixer は修正コミットを手元に作る。検査に合格した候補だけを Push する。
type Fixer interface {
	Prepare(ctx context.Context, req Request) (Candidate, error)
}
