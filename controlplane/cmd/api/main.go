package main

import (
	"context"
	"errors"
	"flag"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"k8s.io/apimachinery/pkg/runtime"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"

	irisv1 "github.com/murasame29/iris/controlplane/api/v1alpha1"
	"github.com/murasame29/iris/controlplane/internal/api"
	"github.com/murasame29/iris/controlplane/internal/audit"
	"github.com/murasame29/iris/controlplane/internal/authz"
)

func main() {
	listen := flag.String("listen", "127.0.0.1:8080", "listen address")
	namespace := flag.String("namespace", "", "namespace that holds Tasks and Runs (required)")
	owner := flag.String("owner-id", "", "GitHub user ID allowed to use this instance (required)")
	githubURL := flag.String("github-api-url", "https://api.github.com", "GitHub API base URL")
	ttl := flag.Duration("run-ttl", 30*time.Minute, "lifetime of a Run before it is stopped")
	flag.Parse()

	log := slog.New(slog.NewJSONHandler(os.Stderr, nil))
	dbURL := os.Getenv("IRIS_DATABASE_URL")
	if *namespace == "" || *owner == "" || dbURL == "" {
		log.Error("--namespace, --owner-id and IRIS_DATABASE_URL are required")
		os.Exit(1)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	scheme := runtime.NewScheme()
	if err := clientgoscheme.AddToScheme(scheme); err != nil {
		log.Error("scheme", "error", err)
		os.Exit(1)
	}
	if err := irisv1.AddToScheme(scheme); err != nil {
		log.Error("scheme", "error", err)
		os.Exit(1)
	}
	k8s, err := client.New(ctrl.GetConfigOrDie(), client.Options{Scheme: scheme})
	if err != nil {
		log.Error("kubernetes client", "error", err)
		os.Exit(1)
	}
	auditor, err := audit.Open(ctx, dbURL)
	if err != nil {
		log.Error("audit", "error", err)
		os.Exit(1)
	}
	defer auditor.Close()

	github := &authz.GitHub{BaseURL: *githubURL}
	server := &api.Server{
		Client: k8s, Namespace: *namespace, OwnerID: api.Actor(*owner),
		Auth: github, Authz: github, Audit: auditor, RunTTL: *ttl, Log: log,
	}
	srv := &http.Server{
		Addr: *listen, Handler: server.Handler(),
		ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 30 * time.Second, IdleTimeout: 2 * time.Minute,
	}
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdown)
	}()
	log.Info("listening", "addr", *listen)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Error("server", "error", err)
		os.Exit(1)
	}
}
