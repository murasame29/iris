#!/usr/bin/env bash
# Only the synthetic files under fixtures/add are executed. Never pass a target repo.
set -euo pipefail
export KIND_EXPERIMENTAL_PROVIDER=docker DOCKER_HOST=unix:///var/run/docker.sock DOCKER_CONTEXT=''
umask 077
cd "$(dirname "$0")"
here=$PWD
tmp=$(mktemp -d)
export KUBECONFIG="$tmp/kubeconfig"
cluster=iris-gitea-$(openssl rand -hex 6)
images=(gitea/gitea:29.0.0-rootless gitea/runner:6.2.1 node:24)
for image in "${images[@]}"; do
  docker image inspect "$image" >/dev/null 2>&1 || docker pull "$image"
done
cleanup() {
  if [[ -n ${forward:-} ]]; then kill "$forward" 2>/dev/null || true; fi
  kind delete cluster --name "$cluster"
  rm -rf -- "$tmp"
}
trap cleanup EXIT
trap 'exit 1' INT TERM
kind create cluster --name "$cluster" --kubeconfig "$KUBECONFIG" --wait 90s
docker image save --platform=linux/amd64 "${images[@]}" -o "$tmp/lab.tar"
kind load image-archive --name "$cluster" "$tmp/lab.tar"
k() { kubectl --context "kind-$cluster" "$@"; }
k create -f network.yaml
k create -f gitea.yaml
k wait --for=condition=Ready pod/gitea pod/iris-blocked --timeout=90s
k exec iris-blocked -- node -e 'fetch("http://iris-blocked:3000/", {signal: AbortSignal.timeout(5000)})
  .then(r => r.text()).then(body => require("node:assert/strict").equal(body, "iris-blocked"))'
kubectl --context "kind-$cluster" port-forward --address 127.0.0.1 svc/gitea :3000 >"$tmp/port" 2>&1 &
forward=$!
for _ in {1..50}; do
  port=$(sed -n 's/^Forwarding from 127\.0\.0\.1:\([0-9]*\) .*/\1/p' "$tmp/port")
  [[ -n $port ]] && break
  sleep .2
done
url="http://127.0.0.1:${port:?port forward failed}"
password=$(openssl rand -hex 24)
printf '%s\n' "$password" | k exec -i gitea -- gitea --config /etc/gitea/app.ini \
  admin user create --username iris --email iris@example.invalid --password-file - --must-change-password=false >/dev/null
printf 'machine 127.0.0.1 login iris password %s\n' "$password" >"$tmp/.netrc"
export HOME="$tmp" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
export NO_PROXY=127.0.0.1 no_proxy=127.0.0.1
api() {
  curl -qfsS --max-time 10 --netrc -H 'Content-Type: application/json' "$url/api/v1/$1" "${@:2}"
}
for name in add other; do
  api user/repos -d "{\"name\":\"$name\",\"private\":true}" | jq -e '.private' >/dev/null
done
repo=repos/iris/add
api "$repo/actions/runners/registration-token" -X POST | jq -er '.token' >"$tmp/token"
k create secret generic registration --from-file="$tmp/token"

export GIT_AUTHOR_DATE=2000-01-01T00:00:00Z GIT_COMMITTER_DATE=2000-01-01T00:00:00Z
git init -q -b main "$tmp/fixture"
cd "$tmp/fixture"
git config user.name Iris
git config user.email iris@example.invalid
git remote add origin "$url/iris/add.git"
mkdir -p .gitea/workflows
cp "$here/check.yaml" .gitea/workflows/test.yml
cp "$here"/../../fixtures/add/{add.js,add.test.js,package.json} .

run_case() {
  local expected=$1 sha runner run job id
  git add .
  git commit -qm "$2"
  sha=$(git rev-parse HEAD)
  runner=$(k create -f "$here/runner.yaml" -o name)
  k wait --for=condition=Ready "$runner" --timeout=60s
  git push -q origin main
  for _ in {1..90}; do
    run=$(api "$repo/actions/runs" | jq -c --arg sha "$sha" '.workflow_runs[] | select(.head_sha==$sha)')
    if [[ -n $run ]] && jq -e '.status=="completed" or .status=="failure" or .status=="success"' <<<"$run" >/dev/null; then break; fi
    sleep 1
  done
  [[ -n $run ]] || { echo "No workflow run for $sha" >&2; exit 1; }
  id=$(jq -er '.id' <<<"$run")
  job=$(api "$repo/actions/runs/$id/jobs" | jq -er '.jobs | select(length==1) | .[0].id')
  api "$repo/actions/jobs/$job/logs" >"$tmp/log"
  printf '%s sha=%s run=%s job=%s runner=%s\n' "$expected" "$sha" "$id" "$job" "$runner"
  grep -E 'Z (IRIS_CHECKOUT [a-f0-9]{40} |IRIS_ACCESS own=[0-9]+ |# (tests|pass|fail) [0-9]+$)' "$tmp/log"
  grep -q "IRIS_CHECKOUT $sha ${runner#pod/} isolated" "$tmp/log"
  grep -q '# tests 2$' "$tmp/log"
  if [[ $expected = success ]]; then grep -q '# pass 2$' "$tmp/log"; else grep -q '# fail 2$' "$tmp/log"; fi
  jq -e --arg expected "$expected" '(.conclusion // .status)==$expected' <<<"$run" >/dev/null
  k wait --for=jsonpath='{.status.phase}'=Succeeded "$runner" --timeout=30s
  k logs "$runner" -c job | grep -Fx 'IRIS_NETWORK iris-blocked:3000 timed out'
  k delete "$runner" --wait
}
run_case failure "Broken addition"
sed -i 's/return a - b;/return a + b;/' add.js
run_case success "Fix addition"

echo "No source changes." >README.md
git add README.md
git commit -qm "Documentation only"
git push -q origin main
sha=$(git rev-parse HEAD)
api "$repo/branches/main" | jq -e --arg sha "$sha" '.commit.id==$sha' >/dev/null
# The server may omit filtered pushes entirely. An absent run is never a pass.
sleep 10
api "$repo/actions/runs" | jq -e --arg sha "$sha" '
  [.workflow_runs[] | select(.head_sha==$sha)] |
  if length==0 then "docs-only \($sha) no run in 10s"
  elif all(.[]; .conclusion=="skipped" or .status=="skipped") then "docs-only \($sha) skipped"
  else error("unexpected run for a filtered commit") end'
