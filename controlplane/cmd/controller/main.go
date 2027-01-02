package main

import (
	"errors"
	"flag"
	"net/http"
	"os"
	"strings"

	"k8s.io/apimachinery/pkg/runtime"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/cache"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/healthz"
	"sigs.k8s.io/controller-runtime/pkg/log/zap"

	irisv1 "github.com/murasame29/iris/controlplane/api/v1alpha1"
	"github.com/murasame29/iris/controlplane/internal/controller"
	"github.com/murasame29/iris/controlplane/internal/diffpolicy"
	"github.com/murasame29/iris/controlplane/internal/fixer"
	"github.com/murasame29/iris/controlplane/internal/gitea"
	"github.com/murasame29/iris/controlplane/internal/sandbox"
)

func main() {
	image := flag.String("sandbox-image", "", "default sandbox image pinned by digest (required)")
	runtimeClass := flag.String("sandbox-runtime-class", "", "RuntimeClass for the default profile (empty uses the cluster default)")
	namespace := flag.String("namespace", "", "watch only this namespace (empty watches every namespace)")
	giteaURL := flag.String("gitea-url", "", "internal Gitea base URL; enables the CI repair loop")
	giteaOrg := flag.String("gitea-org", "iris", "Gitea organization that holds task repositories")
	fixerName := flag.String("fixer", "controlled", "fixer for the repair loop (only the synthetic 'controlled' fixer exists)")
	allowPaths := flag.String("fix-allow-paths", "", "comma-separated files a fix may change (required with --gitea-url)")
	allowPrefixes := flag.String("fix-allow-prefixes", "", "comma-separated directory prefixes (ending with /) a fix may change")
	maxFiles := flag.Int("fix-max-files", 8, "most files a fix may change")
	maxFileSize := flag.Int64("fix-max-file-size", 256<<10, "largest file size in bytes a fix may produce")
	flag.Parse()

	ctrl.SetLogger(zap.New())
	log := ctrl.Log.WithName("setup")

	if *image == "" {
		log.Error(nil, "--sandbox-image is required; no fallback image is used")
		os.Exit(1)
	}
	profiles := sandbox.Profiles{
		sandbox.DefaultProfile: {Image: *image, RuntimeClassName: *runtimeClass},
	}
	if _, err := profiles.Resolve(sandbox.DefaultProfile); err != nil {
		log.Error(err, "invalid default profile")
		os.Exit(1)
	}

	scheme := runtime.NewScheme()
	if err := clientgoscheme.AddToScheme(scheme); err != nil {
		log.Error(err, "scheme")
		os.Exit(1)
	}
	if err := irisv1.AddToScheme(scheme); err != nil {
		log.Error(err, "scheme")
		os.Exit(1)
	}

	options := ctrl.Options{Scheme: scheme, HealthProbeBindAddress: ":8081"}
	if *namespace != "" {
		options.Cache = cache.Options{DefaultNamespaces: map[string]cache.Config{*namespace: {}}}
	}
	mgr, err := ctrl.NewManager(ctrl.GetConfigOrDie(), options)
	if err != nil {
		log.Error(err, "manager")
		os.Exit(1)
	}
	r := &controller.RunReconciler{Client: mgr.GetClient(), Profiles: profiles}
	if err := r.SetupWithManager(mgr); err != nil {
		log.Error(err, "run controller")
		os.Exit(1)
	}
	if *giteaURL != "" {
		token := os.Getenv("GITEA_TOKEN")
		if token == "" || *fixerName != "controlled" {
			log.Error(nil, "the repair loop needs GITEA_TOKEN and --fixer=controlled")
			os.Exit(1)
		}
		policy := diffpolicy.Policy{
			AllowPaths: splitList(*allowPaths), AllowPrefixes: splitList(*allowPrefixes),
			MaxFiles: *maxFiles, MaxFileSize: *maxFileSize,
		}
		if len(policy.AllowPaths)+len(policy.AllowPrefixes) == 0 {
			log.Error(nil, "--fix-allow-paths or --fix-allow-prefixes is required: no default is assumed")
			os.Exit(1)
		}
		git := &gitea.Client{BaseURL: *giteaURL, Token: token, Org: *giteaOrg}
		guarded := &fixer.Guarded{Inner: &fixer.Controlled{Git: git}, Policy: policy}
		repair := &controller.RepairReconciler{Client: mgr.GetClient(), CI: git, Fixer: guarded}
		if err := repair.SetupWithManager(mgr); err != nil {
			log.Error(err, "repair controller")
			os.Exit(1)
		}
	}
	if err := mgr.AddHealthzCheck("ping", healthz.Ping); err != nil {
		log.Error(err, "liveness check")
		os.Exit(1)
	}
	ctx := ctrl.SetupSignalHandler()
	// 監視対象がまだ登録されていない空のキャッシュを同期済みと判定しない。
	for name, obj := range map[string]client.Object{"runs": &irisv1.Run{}, "sandboxes": sandbox.Object()} {
		informer, err := mgr.GetCache().GetInformer(ctx, obj)
		if err != nil {
			log.Error(err, "get informer", "resource", name)
			os.Exit(1)
		}
		if err := mgr.AddReadyzCheck(name, func(*http.Request) error {
			if !informer.HasSynced() {
				return errors.New("cache has not synced")
			}
			return nil
		}); err != nil {
			log.Error(err, "readiness check", "resource", name)
			os.Exit(1)
		}
	}
	if err := mgr.Start(ctx); err != nil {
		log.Error(err, "manager stopped")
		os.Exit(1)
	}
}

// splitList はカンマ区切りの一覧から空の要素を除いて返す。
func splitList(s string) []string {
	var out []string
	for _, part := range strings.Split(s, ",") {
		if part = strings.TrimSpace(part); part != "" {
			out = append(out, part)
		}
	}
	return out
}
