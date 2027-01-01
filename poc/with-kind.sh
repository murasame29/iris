#!/usr/bin/env bash
# Keep the tested kind binary local to this invocation on WSL / Linux x86-64.
set -euo pipefail
# WSL shares inotify limits across the local kind nodes. Serialize probes
# in the same checkout without changing host settings or creating lock files.
exec 9<"$0"
if ! flock -n 9; then
  echo "Waiting for another Iris kind probe to finish" >&2
  flock -w 900 9
fi
if command -v kind >/dev/null && [[ $(kind version) == 'kind v0.33.0 '* ]]; then
  exec "$@"
fi
if [[ $(uname -sm) != "Linux x86_64" ]]; then
  echo "Install kind v0.33.0 for this platform." >&2
  exit 1
fi
bin=$(mktemp -d)
trap 'rm -f -- "$bin/kind"; rmdir -- "$bin"' EXIT
curl -q --proto '=https' -fsSL --max-time 90 \
  https://github.com/kubernetes-sigs/kind/releases/download/v0.33.0/kind-linux-amd64 -o "$bin/kind"
echo "aee6151561422756b764a4ae28e7f44cda5af5a9eead3cc9985112b1de8d8e0d  $bin/kind" | sha256sum -c -
chmod 700 "$bin/kind"
PATH="$bin:$PATH" "$@"
