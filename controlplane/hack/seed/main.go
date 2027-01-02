// seed は固定サンプルとワークフローを内部 Gitea に push し、ベース SHA を出力する。検証専用。
package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"path/filepath"

	"github.com/murasame29/iris/controlplane/internal/gitea"
)

func main() {
	url := flag.String("gitea-url", "", "Gitea base URL")
	org := flag.String("org", "iris", "organization")
	repo := flag.String("repo", "", "repository name")
	fixture := flag.String("fixture", "", "directory with the fixture files")
	workflow := flag.String("workflow", "", "workflow file to install")
	flag.Parse()
	token := os.Getenv("GITEA_TOKEN")
	if *url == "" || *repo == "" || *fixture == "" || *workflow == "" || token == "" {
		log.Fatal("--gitea-url, --repo, --fixture, --workflow and GITEA_TOKEN are required")
	}

	ctx := context.Background()
	git := &gitea.Client{BaseURL: *url, Token: token, Org: *org}
	if err := git.EnsureRepo(ctx, *repo); err != nil {
		log.Fatal(err)
	}
	dir, err := os.MkdirTemp("", "iris-seed-")
	if err != nil {
		log.Fatal(err)
	}
	defer os.RemoveAll(dir)

	entries, err := os.ReadDir(*fixture)
	if err != nil {
		log.Fatal(err)
	}
	for _, e := range entries {
		data, err := os.ReadFile(filepath.Join(*fixture, e.Name()))
		if err != nil {
			log.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, e.Name()), data, 0o644); err != nil {
			log.Fatal(err)
		}
	}
	data, err := os.ReadFile(*workflow)
	if err != nil {
		log.Fatal(err)
	}
	wf := filepath.Join(dir, ".gitea", "workflows")
	if err := os.MkdirAll(wf, 0o755); err != nil {
		log.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wf, "check.yaml"), data, 0o644); err != nil {
		log.Fatal(err)
	}
	if err := git.Init(ctx, dir); err != nil {
		log.Fatal(err)
	}
	sha, err := git.CommitAll(ctx, dir, "Seed the synthetic fixture")
	if err != nil {
		log.Fatal(err)
	}
	if err := git.Push(ctx, dir, *repo, "base"); err != nil {
		log.Fatal(err)
	}
	fmt.Println(sha)
}
