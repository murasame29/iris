.PHONY: generate manifests test build

generate:
	go tool controller-gen object paths=./api/...

manifests:
	go tool controller-gen crd paths=./api/... output:crd:artifacts:config=config/crd/bases
	go tool controller-gen rbac:roleName=iris-controller paths=./internal/... output:rbac:artifacts:config=config/rbac

build:
	go build ./...

test: manifests
	KUBEBUILDER_ASSETS="$$(go tool setup-envtest use -p path)" go test ./...
