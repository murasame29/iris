#!/bin/bash
# Bypass Windows npm/CMD when launching from a WSL checkout.
set -euo pipefail
[[ $OSTYPE == linux* ]] || { echo 'Run this launcher in Linux or WSL.' >&2; exit 1; }
script=${BASH_SOURCE[0]}
[[ $script == */* ]] || script=./$script
CDPATH= cd -- "${script%/*}/../.."
version=$(<.nvmrc)
version=${version%$'\r'}
version=${version#v}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo 'Invalid .nvmrc' >&2; exit 1; }

nvm=${NVM_DIR:-${HOME:-}/.nvm}
IFS=: read -ra dirs <<< "${PATH:-}"
for dir in "$nvm/versions/node/v$version/bin" "${dirs[@]}"; do
  node=$dir/node
  [[ $node == /* && -f $node && -x $node && -r $node ]] || continue
  # Skip Windows executables and wrapper scripts before probing any candidate.
  IFS= read -r -N 4 magic < "$node" || continue
  [[ $magic == $'\177ELF' ]] || continue
  usable=$("$node" -p '
    const [a,b,c] = process.argv[1].split(".").map(Number);
    const [x,y,z] = process.versions.node.split(".").map(Number);
    process.platform === "linux" && /^\d+\.\d+\.\d+$/.test(process.versions.node) &&
      (x > a || (x === a && (y > b || (y === b && z >= c))))
  ' "$version" 2>/dev/null) || continue
  [[ $usable == true ]] || continue
  exec "$node" apps/resident/connect.ts "$@"
done
echo "Iris requires Linux Node.js >= $version in nvm or PATH. Run this command in Linux or WSL." >&2
exit 1
