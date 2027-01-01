#!/usr/bin/env bash
# The host-mode Runner is for the synthetic lab only. Pin the committed tree,
# including file modes, the workflow and (only in standalone mode) the uploader.
set -euo pipefail
[[ $# = 2 && $2 =~ ^[0-9a-f]{40}$ ]] || exit 2
tree=$(git --no-replace-objects rev-parse --verify "$2^{tree}")
case "$1:$tree" in
  --controlled:dea5ff7bdf5762e768c3de4464149fa0bef0760c) exit 0 ;; # base
  --controlled:1679ca9112ff697fc41632f331b85f597e1d3e03) exit 0 ;; # fixed
  --controlled:f8dad9cc81c63f1409bb72aa531608de86c5effb) exit 0 ;; # first failed attempt
  --controlled:d61a86bed582d19d7f70b77b5696a792667659f5) exit 0 ;; # second failed attempt
  standalone:9e61867f67975bbd706009abdff1baa93d04774a) exit 0 ;; # base
  standalone:ace2c277e3f0001e8394ff65c46ce3715f820aac) exit 0 ;; # fixed
  standalone:faf76bdbfa74ebb84184d24832d9a293be0ebf7c) exit 0 ;; # docs only
esac
echo "Refusing to send an unrecognized fixture to the lab Runner" >&2
exit 1
