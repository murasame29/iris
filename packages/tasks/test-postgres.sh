#!/usr/bin/env bash
# Integration tests always get a new local database, never the caller's application database.
set -euo pipefail
cd "$(dirname "$0")/../.."
if [[ $# == 1 && $1 == test ]]; then
  command=(node --test --test-isolation=none packages/tasks/*.test.ts apps/controller/repair.test.ts apps/resident/publication.test.ts poc/web/session.test.ts poc/web/live.test.ts poc/flowers/database.test.ts poc/flowers/history.test.ts packages/internal-git/persistent.test.ts packages/internal-git/review.test.ts packages/internal-git/publications.test.ts)
elif [[ $# == 1 && $1 == browser ]]; then
  command=(node poc/web/browser.ts)
elif [[ $# == 1 && $1 == web ]]; then
  command=(node poc/web/server.ts)
elif [[ $# -ge 2 && $1 == github ]]; then
  shift
  command=(node poc/web/server.ts --github "$@")
elif [[ $# -ge 1 && $1 == github-browser ]]; then
  shift
  command=(node poc/web/browser-live.ts "$@")
elif [[ $# == 3 && $1 == managed && $2 == --context && -n $3 ]]; then
  command=(node poc/e2e/managed.ts --context "$3")
else
  echo "Expected web, browser, github, github-browser, test or managed --context CONTEXT" >&2
  exit 2
fi
image=postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325
export POSTGRES_PASSWORD
POSTGRES_PASSWORD="$(node -p "require('node:crypto').randomBytes(24).toString('hex')")"
function local_docker() { docker --host unix:///var/run/docker.sock "$@"; }
id=$(local_docker run --detach --rm --pull=never -e POSTGRES_PASSWORD -e POSTGRES_DB=iris_test \
  --tmpfs /var/lib/postgresql/data:rw,size=192m --publish 127.0.0.1::5432 "$image")
trap 'local_docker rm -f "$id" >/dev/null' EXIT
for _ in {1..40}; do
  if local_docker exec "$id" pg_isready -h 127.0.0.1 -U postgres -d iris_test -q; then break; fi
  sleep 0.5
done
address="$(local_docker port "$id" 5432/tcp)"
[[ "$address" =~ ^127\.0\.0\.1:[0-9]+$ ]]
export IRIS_TEST_DATABASE_URL="postgresql://postgres:${POSTGRES_PASSWORD}@${address}/iris_test"
unset POSTGRES_PASSWORD
"${command[@]}"
