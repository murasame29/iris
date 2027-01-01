#!/usr/bin/env bash
# Only the synthetic files under fixtures/add are executed. Never pass a target repo.
set -euo pipefail
export KIND_EXPERIMENTAL_PROVIDER=docker DOCKER_HOST=unix:///var/run/docker.sock DOCKER_CONTEXT=''
umask 077
mode=${1:-standalone}
[[ $# -le 1 && ($mode = standalone || $mode = --controlled) ]] || exit 2
cd "$(dirname "$0")"
here=$PWD
tmp=$(mktemp -d)
export KUBECONFIG="$tmp/kubeconfig"
cluster=iris-gitea-$(openssl rand -hex 6)
base=
created=false
cleanup() {
  local status=$?
  if [[ -n ${forward:-} ]]; then kill "$forward" 2>/dev/null || true; fi
  if [[ $created = true ]]; then kind delete cluster --name "$cluster" || status=1; fi
  rm -rf -- "$tmp" || status=1
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' INT TERM
if [[ $mode = --controlled ]]; then
  read -r -t 30 encoded
  printf '%s' "$encoded" | base64 -d >"$tmp/input"
  cmp "$tmp/input" "$here/../../fixtures/add/add.js"
fi
images=(gitea/gitea:29.0.0-rootless gitea/runner:6.2.1 node:24)
for image in "${images[@]}"; do
  docker image inspect "$image" >/dev/null 2>&1 || docker pull "$image"
done
created=true
kind create cluster --name "$cluster" --kubeconfig "$KUBECONFIG" --wait 90s
k() { kubectl --context "kind-$cluster" "$@"; }
# Node Ready alone does not guarantee that cluster services are routable.
k -n kube-system rollout status daemonset/kube-proxy --timeout=60s
k -n kube-system rollout status deployment/coredns --timeout=60s
docker image save --platform=linux/amd64 "${images[@]}" -o "$tmp/lab.tar"
kind load image-archive --name "$cluster" "$tmp/lab.tar"
k create -f network.yaml
k create -f gitea.yaml
k wait --for=condition=Ready pod/gitea pod/iris-blocked --timeout=90s
# This disposable cluster has a single fixed backend per role. Pin their
# addresses for the lifetime of the test so Runner needs no DNS egress.
git_ip=$(k get pod gitea -o jsonpath='{.status.podIP}')
blocked_ip=$(k get pod iris-blocked -o jsonpath='{.status.podIP}')
[[ -n $git_ip && -n $blocked_ip && $git_ip != "$blocked_ip" ]]
check_control() {
  k exec iris-blocked -- node -e 'fetch("http://" + process.argv[1] + ":3000/", {signal: AbortSignal.timeout(5000)})
  .then(r => r.text()).then(body => require("node:assert/strict").equal(body, "iris-blocked"))' "$blocked_ip"
}
check_control
profile=ci
if [[ $mode = --controlled && -n ${IRIS_LOCAL_ACP:-} ]]; then profile=ci-harness; fi
bash "$here/../network/install.sh" "$cluster" "$profile" "$git_ip"
aliases=$(jq -nc --arg git "$git_ip" --arg blocked "$blocked_ip" \
  '{spec:{hostAliases:[{ip:$git,hostnames:["gitea"]},{ip:$blocked,hostnames:["iris-blocked"]}]}}')
k patch --local --type=merge -f runner.yaml -p "$aliases" -o json >"$tmp/runner.json"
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
if [[ $mode = --controlled ]]; then
  cp "$tmp/input" add.js
else
  # Keep the E2E workflow unchanged. Upload one synthetic result in the successful standalone job.
  cp "$here/upload.ts" .gitea/upload.ts
  cat >>.gitea/workflows/test.yml <<'STEP'
      - name: Store a fixed success report
        env:
          JOB_TOKEN: ${{ secrets.GITEA_TOKEN }}
        run: node .gitea/upload.ts
STEP
fi

run_case() {
  local expected=$1 sha runner run job id complete=false
  git add .
  git commit -qm "$2"
  sha=$(git rev-parse HEAD)
  bash "$here/fixture.sh" "$mode" "$sha"
  if [[ -n ${base:-} ]]; then
    # Reject all changes outside the one regular source file in the trusted tree.
    [[ $(git diff --no-renames --name-only "$base" "$sha") = add.js ]]
    [[ $(git ls-tree "$sha" -- add.js) = "100644 blob "* ]]
  fi
  runner=$(k create -f "$tmp/runner.json" -o name)
  if ! k wait --for=condition=Ready "$runner" --timeout=75s; then
    k logs "$runner" -c preflight >&2 || true
    k get "$runner" -o json | jq '[.status.initContainerStatuses[], .status.containerStatuses[]]
      | map({name, reason: (.state.terminated.reason // .state.waiting.reason), code: .state.terminated.exitCode})' >&2
    exit 1
  fi
  k logs "$runner" -c preflight
  check_control
  if [[ $mode = --controlled ]]; then
    local permission
    printf 'before-push\n' >&3
    read -r -t 45 permission
    if [[ $permission = stop ]]; then
      k delete "$runner" --wait
      if [[ -n $base ]]; then
        api "$repo/branches/main" | jq -e --arg sha "$(git rev-parse HEAD^)" '.commit.id==$sha' >/dev/null
      else
        [[ -z $(git ls-remote origin refs/heads/main) ]]
      fi
      echo "Push denied. Internal branch unchanged. Runner reclaimed."
      exit 0
    fi
    [[ $permission = push ]]
  fi
  git push -q origin "$sha:refs/heads/main"
  for _ in {1..90}; do
    if [[ $(k get "$runner" -o jsonpath='{.status.phase}') = Failed ]]; then
      echo "Runner terminated without a CI result" >&2
      k get "$runner" -o json | jq '.status.containerStatuses[] | {name, exit: .state.terminated.exitCode, reason: .state.terminated.reason}' >&2
      exit 1
    fi
    run=$(api "$repo/actions/runs" | jq -c --arg sha "$sha" '[.workflow_runs[] | select(.head_sha==$sha)] |
      if length==1 then .[0] elif length>1 then error("ambiguous CI run") else empty end')
    if [[ -n $run ]] && jq -e '.status=="completed" or .status=="failure" or .status=="success"' <<<"$run" >/dev/null; then complete=true; break; fi
    sleep 1
  done
  [[ $complete = true ]] || { echo "No completed workflow run" >&2; exit 1; }
  id=$(jq -er '.id' <<<"$run")
  job=$(api "$repo/actions/runs/$id/jobs" | jq -er '.jobs | select(length==1) | .[0].id')
  api "$repo/actions/jobs/$job/logs" >"$tmp/log"
  if [[ $mode = standalone ]]; then
    printf '%s sha=%s run=%s job=%s runner=%s\n' "$expected" "$sha" "$id" "$job" "$runner"
    grep -E 'Z (IRIS_ARTIFACT [a-zA-Z0-9-]+$|IRIS_CHECKOUT [a-f0-9]{40} |IRIS_ACCESS own=[0-9]+ |# (tests|pass|fail) [0-9]+$)' "$tmp/log"
  fi
  grep -q "IRIS_CHECKOUT $sha ${runner#pod/} isolated" "$tmp/log"
  grep -q '# tests 2$' "$tmp/log"
  local conclusion tests passed failed
  conclusion=$(jq -er '.conclusion // .status' <<<"$run")
  tests=$(awk '/Z # tests [0-9]+$/{print $NF}' "$tmp/log")
  passed=$(awk '/Z # pass [0-9]+$/{print $NF}' "$tmp/log")
  failed=$(awk '/Z # fail [0-9]+$/{print $NF}' "$tmp/log")
  [[ $tests = 2 && ($conclusion:$passed:$failed = success:2:0 || $conclusion:$passed:$failed = failure:0:2) ]]
  [[ $expected = observe || $expected = "$conclusion" ]]
  k wait --for=jsonpath='{.status.phase}'=Succeeded "$runner" --timeout=30s
  check_control
  k delete "$runner" --wait
  if [[ $mode = standalone && $expected = success ]]; then
    grep -q 'Z IRIS_ARTIFACT write-denied-403$' "$tmp/log"
    grep -q 'Z IRIS_ARTIFACT uploaded$' "$tmp/log"
    local observer
    observer=$(openssl rand -hex 24)
    printf '%s\n' "$observer" | k exec -i gitea -- gitea --config /etc/gitea/app.ini \
      admin user create --username observer --email observer@example.invalid --password-file - --must-change-password=false >/dev/null
    printf '%s\n%s\n' "$password" "$observer" | node "$here/artifact.ts" "$url" "$sha" "$id"
  fi
  if [[ $mode = --controlled ]]; then
    jq -cn --arg sha "$sha" --arg runId "$id" --arg jobId "$job" --arg conclusion "$conclusion" \
      --argjson passed "$passed" --argjson tests "$tests" \
      '{sha:$sha,runId:$runId,jobId:$jobId,conclusion:$conclusion,tests:$tests,passed:$passed}' >&3
  fi
}
run_case failure "Broken addition"
if [[ $mode = --controlled ]]; then
  base=$(git rev-parse HEAD)
  for attempt in 1 2 3; do
    read -r -t 90 command
    case "$command" in
      stop) exit 0 ;;
      restore)
        fixed=$(git rev-parse HEAD)
        git diff --binary --full-index "$base" "$fixed" >"$tmp/expected.patch"
        git clone -q "$url/iris/add.git" "$tmp/restored"
        git -C "$tmp/restored" checkout -q --detach "$fixed"
        git -C "$tmp/restored" diff --binary --full-index "$base" "$fixed" | cmp "$tmp/expected.patch" -
        cmp add.js "$tmp/restored/add.js"
        test -s "$tmp/expected.patch"
        jq -cn --arg sha "$fixed" --rawfile patch "$tmp/expected.patch" '{sha:$sha,patch:$patch}' >&3
        echo "Restored matching patch from internal Git"
        exit 0 ;;
      fix|codex-local|cancel|fail-1|fail-2)
        [[ $attempt -le 2 ]]
        node "$here/../e2e/edit.ts" "$cluster" "$command"
        if [[ $command = cancel ]]; then
          [[ $(git rev-parse HEAD) = "$base" ]]
          test -z "$(git status --porcelain)"
          exit 0
        fi
        printf 'edit-complete\n' >&3
        read -r -t 45 permission
        if [[ $permission = stop ]]; then
          api "$repo/branches/main" | jq -e --arg sha "$(git rev-parse HEAD)" '.commit.id==$sha' >/dev/null
          echo "Publication denied. Internal HEAD unchanged."
          exit 0
        fi
        [[ $permission = publish ]]
        run_case observe "Fix addition" ;;
      *) exit 2 ;;
    esac
  done
  exit 1
fi
sed -i 's/return a - b;/return a + b;/' add.js
run_case success "Fix addition"

echo "No source changes." >README.md
git add README.md
git commit -qm "Documentation only"
sha=$(git rev-parse HEAD)
bash "$here/fixture.sh" "$mode" "$sha"
git push -q origin "$sha:refs/heads/main"
api "$repo/branches/main" | jq -e --arg sha "$sha" '.commit.id==$sha' >/dev/null
# The server may omit filtered pushes entirely. An absent run is never a pass.
sleep 10
api "$repo/actions/runs" | jq -e --arg sha "$sha" '
  [.workflow_runs[] | select(.head_sha==$sha)] |
  if length==0 then "docs-only \($sha) no run in 10s"
  elif all(.[]; .conclusion=="skipped" or .status=="skipped") then "docs-only \($sha) skipped"
  else error("unexpected run for a filtered commit") end'
