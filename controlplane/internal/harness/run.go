package harness

import (
	"context"
	"errors"
	"os"
	"slices"
	"time"
)

// Driver は ctx の期限と停止に従い、外部処理も停止する。作業領域には書き込まない。
type Driver interface {
	Propose(ctx context.Context, in Input) (Proposal, error)
}

// Guard は管理側で対象の Run、試行、Sandbox と本人の権限を照合する。
type Guard func(context.Context) bool

func active(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	deadline, ok := ctx.Deadline()
	if !ok {
		return errInput
	}
	if !time.Now().Before(deadline) {
		return context.DeadlineExceeded
	}
	return nil
}

func (g Guard) Check(ctx context.Context) error {
	if err := active(ctx); err != nil {
		return err
	}
	allowed := g != nil && g(ctx)
	if err := active(ctx); err != nil {
		return err
	}
	if !allowed {
		return errors.New("harness access denied")
	}
	return nil
}

// Run は排他的に所有する一時 checkout に、検査を通った提案だけを適用する。
func Run(ctx context.Context, dir string, driver Driver, instruction string, current Guard) error {
	if err := active(ctx); err != nil {
		return err
	}
	if driver == nil || !validInstruction(instruction) {
		return errInput
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() {
		return errInput
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return errInput
	}
	defer root.Close()
	sources, err := snapshot(ctx, root)
	if err != nil {
		return err
	}
	files, err := selectFiles(instruction, sources)
	if err != nil {
		return err
	}
	in := Input{Instruction: instruction, Current: current, files: files}
	if err := current.Check(ctx); err != nil {
		return err
	}
	p, err := propose(ctx, driver, in)
	if err != nil {
		return err
	}
	if err := Validate(in, p); err != nil {
		return err
	}
	if err := current.Check(ctx); err != nil {
		return err
	}
	if err := apply(ctx, root, in, p); err != nil {
		return err
	}
	return current.Check(ctx)
}

func propose(ctx context.Context, driver Driver, in Input) (Proposal, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	type result struct {
		proposal Proposal
		err      error
	}
	// 停止が遅れるドライバにも checkout の参照を渡さず、遅着した提案を破棄する。
	done := make(chan result, 1)
	go func() {
		if err := active(ctx); err != nil {
			done <- result{err: err}
			return
		}
		p, err := driver.Propose(ctx, in)
		done <- result{p, err}
	}()
	select {
	case <-ctx.Done():
		return Proposal{}, ctx.Err()
	case r := <-done:
		if err := active(ctx); err != nil {
			return Proposal{}, err
		}
		if r.err != nil {
			return Proposal{}, errors.New("harness driver failed")
		}
		if len(r.proposal.Files) > maxFiles {
			return Proposal{}, errProposal
		}
		return Proposal{Files: slices.Clone(r.proposal.Files)}, nil
	}
}
