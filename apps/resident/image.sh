#!/usr/bin/env bash
# Only a clean export of the chosen revision and its locked dependencies enter the build.
set -euo pipefail
cd "$(dirname "$0")/../.."
[[ $# == 0 ]] || exit 2
revision=$(git rev-parse --verify HEAD)
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
mkdir "$stage/src" "$stage/image"
git archive "$revision" -- package.json package-lock.json apps packages poc | tar -xf - -C "$stage/src"
cd "$stage/src"
npm ci --ignore-scripts --prefer-offline --no-audit --no-fund
npm run build:web
# Include transitive server imports, migrations and web assets, never operator state or test fixtures.
node --input-type=module <<'NODE'
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import ts from "typescript";

const seen = new Set();
function copy(path) {
  if (path.startsWith("/") || normalize(path) !== path || path.startsWith("..")) throw Error();
  mkdirSync(join("../image", dirname(path)), { recursive: true });
  cpSync(path, join("../image", path), { recursive: true, errorOnExist: true, force: false });
}
function visit(path) {
  if (seen.has(path)) return;
  seen.add(path);
  copy(path);
  for (const { fileName } of ts.preProcessFile(readFileSync(path, "utf8"), true, true).importedFiles) {
    if (fileName.startsWith(".")) visit(join(dirname(path), fileName));
  }
}
visit("apps/resident/server.ts");
visit("apps/resident/link.ts");
copy("apps/web/dist");
copy("package.json");
for (const file of (await import("node:fs")).readdirSync("packages/tasks")) {
  if (/^\d{3}_[a-z_]+\.sql$/.test(file)) copy(join("packages/tasks", file));
}
const locked = JSON.parse(readFileSync("package-lock.json")).packages;
function dependency(name) {
  const path = "node_modules/" + name;
  if (seen.has(path)) return;
  if (!locked[path]?.integrity) throw Error("Unpinned dependency");
  seen.add(path);
  copy(path);
  for (const child of Object.keys(locked[path].dependencies ?? {})) dependency(child);
}
for (const name of ["@hono/node-server", "hono", "pg"]) dependency(name);
NODE
printf '%s\n' "$revision" > "$stage/image/REVISION"
docker --host unix:///var/run/docker.sock buildx build --builder default --load --network=none --provenance=false \
  --platform linux/amd64 --build-arg "REVISION=$revision" --build-arg SOURCE_DATE_EPOCH=0 \
  -f apps/resident/Dockerfile -t "ghcr.io/murasame29/iris:sha-$revision" "$stage/image"
