.PHONY: generate manifests test build

generate:
	go tool controller-gen object paths=./api/...

manifests:
	go tool controller-gen crd paths=./api/... output:crd:artifacts:config=config/crd/bases
	go tool controller-gen rbac:roleName=iris-controller paths=./internal/... output:rbac:artifacts:config=config/rbac

build:
	go build ./...

test: manifests
	@set -e; assets="$$(go tool setup-envtest use -p path)"; KUBEBUILDER_ASSETS="$$assets" go test ./...
