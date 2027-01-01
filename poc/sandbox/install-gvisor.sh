#!/usr/bin/env bash
# Configure runsc only inside the caller's temporary, single-node kind cluster.
set -euo pipefail
cluster=${1:-}
[[ $# = 1 && $cluster =~ ^iris-m0-[a-f0-9]{12}$ && -f ${KUBECONFIG:-} ]] || exit 2
[[ $(uname -sm) = 'Linux x86_64' ]] || exit 2
export DOCKER_HOST=unix:///var/run/docker.sock DOCKER_CONTEXT='' KIND_EXPERIMENTAL_PROVIDER=docker
node=$cluster-control-plane
server=$(kubectl --kubeconfig "$KUBECONFIG" --context "kind-$cluster" config view --minify -o jsonpath='{.clusters[0].cluster.server}')
[[ $server =~ ^https://127\.0\.0\.1:[0-9]+$ && $server = "https://$(docker port "$node" 6443/tcp)" ]]
[[ $(docker inspect --format '{{index .Config.Labels "io.x-k8s.kind.cluster"}}' "$node") = "$cluster" ]]

archive=$(mktemp)
trap 'rm -f -- "$archive"' EXIT
# Published at the same release URL with the suffix .sha512.
url=https://storage.googleapis.com/gvisor/releases/release/20261231.0/x86_64/gvisor.tar.zstd
digest=ea2c99d0312d741d870e62ce0d4fdaf2de23b473a32056da5d4e40023ce3bc29abbb4295eafd3e1142f5c6ca83e98724870e890998160ec33ea0274fec526eb2
curl -qfsSL --proto '=https' --max-time 120 "$url" -o "$archive"
printf '%s  %s\n' "$digest" "$archive" | sha512sum --check --status
zstd -cd "$archive" | docker exec -i "$node" tar -xf - -C /usr/local/bin
docker exec -i "$node" bash -seu <<'NODE'
set -o pipefail
runsc --version
cd /etc/containerd
test ! -e iris-runsc.toml
case $(awk '$1 == "version" {print $3; exit}' config.toml) in
  2) plugin=io.containerd.grpc.v1.cri ;;
  3|4) plugin=io.containerd.cri.v1.runtime ;;
  *) echo "Unsupported containerd configuration" >&2; exit 1 ;;
esac
cat >iris-runsc.toml <<'OPTIONS'
[runsc_config]
  platform = "ptrace"
  network = "none"
OPTIONS
cat >>config.toml <<CONFIG

[plugins."$plugin".containerd.runtimes.iris-gvisor]
  runtime_type = "io.containerd.runsc.v1"
[plugins."$plugin".containerd.runtimes.iris-gvisor.options]
  TypeUrl = "io.containerd.runsc.v1.options"
  ConfigPath = "/etc/containerd/iris-runsc.toml"
CONFIG
systemctl restart containerd
crictl info | jq -e '.config.containerd.runtimes["iris-gvisor"].runtimeType == "io.containerd.runsc.v1"' >/dev/null
NODE
