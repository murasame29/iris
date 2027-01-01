#!/usr/bin/env bash
# Install only in the one disposable, local kind node created by our probe.
set -euo pipefail
cluster=${1:-}
mode=${2:-}
target=${3:-}
[[ $# = 3 && $target =~ ^10\.244\.0\.([1-9][0-9]{0,2})$ && ${BASH_REMATCH[1]} -le 254 ]] || exit 2
[[ $mode:$cluster =~ ^(ci:iris-gitea|ci-harness:iris-gitea|test:iris-m0|kiro:iris-m0)-[a-f0-9]{12}$ ]] || exit 2
[[ -f ${KUBECONFIG:-} ]] || exit 2
export DOCKER_HOST=unix:///var/run/docker.sock DOCKER_CONTEXT='' KIND_EXPERIMENTAL_PROVIDER=docker
node=$cluster-control-plane
server=$(kubectl --kubeconfig "$KUBECONFIG" --context "kind-$cluster" config view --minify -o jsonpath='{.clusters[0].cluster.server}')
[[ $server =~ ^https://127\.0\.0\.1:[0-9]+$ ]]
[[ $server = "https://$(docker port "$node" 6443/tcp)" ]]
[[ $(docker inspect --format '{{index .Config.Labels "io.x-k8s.kind.cluster"}}' "$node") = "$cluster" ]]
guard=$(dirname "$0")/iris-guard
docker exec -i "$node" bash -ec '
  cd /opt/cni/bin
  test ! -e iris-guard
  cat >.iris-guard
  bash -n .iris-guard
  chmod 755 .iris-guard
  mv .iris-guard iris-guard
' <"$guard"
# Keep kindnetd's generated file unchanged. Containerd loads the first
# conflist by name. Wait for the actual running configuration to change.
docker exec -i "$node" bash -seu -- "$mode" "$target" <<'NODE'
set -o pipefail
cd /etc/cni/net.d
test ! -e 00-iris.conflist
jq -e --arg mode "$1" --arg ip "$2" 'select(.name == "kindnet" and .cniVersion == "0.3.1"
  and [.plugins[].type] == ["ptp", "portmap"])
  | .plugins += [{type: "iris-guard", irisMode: $mode, irisAddress: $ip}]' \
  10-kindnet.conflist >.iris-pending
mv .iris-pending 00-iris.conflist
for i in {1..30}; do
  if crictl info | jq -e 'any(.cniconfig.Networks[].Config;
      .Name == "kindnet" and [.Plugins[].Network.type] == ["ptp", "portmap", "iris-guard"])' >/dev/null; then
    echo "Iris startup isolation active ($1)"
    exit 0
  fi
  sleep 1
done
echo "Containerd did not load the Iris CNI chain" >&2
exit 1
NODE
