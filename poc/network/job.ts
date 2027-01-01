import assert from "node:assert/strict";
import { pod } from "./candidate.ts";
import { jobCommand } from "./peer.ts";

const markers = { complete: "run-0", cancel: "run-1", deadline: "run-2" } as const;
type Mode = keyof typeof markers;

export function job(ns: string, host: string, mode: Mode, first: { allowed: string; blocked: string }, userns: boolean) {
  assert.ok(Object.hasOwn(markers, mode));
  const marker = markers[mode];
  // Only the Job controller owns the deadline. A Pod deadline would obscure
  // whether the controller actually terminated its workload.
  const { activeDeadlineSeconds: _, ...spec } = pod(ns, host, marker, first).spec;
  spec.containers[0].command = jobCommand(marker, first, userns);
  return {
    apiVersion: "batch/v1", kind: "Job",
    metadata: { name: "run-" + mode, namespace: ns },
    spec: {
      parallelism: 1, completions: 1, backoffLimit: 0, ttlSecondsAfterFinished: 15,
      activeDeadlineSeconds: mode === "deadline" ? 45 : 150,
      template: {
        metadata: { labels: { role: "run", scenario: mode } },
        spec: { ...spec, ...(userns && { hostUsers: false }) },
      },
    },
  };
}

export function finishCommand(): string[] {
  return ["node", "-e", 'require("node:fs").writeFileSync("/work/finish", "complete", { flag: "wx" });'];
}

export function verifyCommand(marker: (typeof markers)[Mode]): string[] {
  assert.ok(Object.values(markers).includes(marker));
  return ["node", "-e", `
const { readFileSync } = require("node:fs");
for (const path of ["/work/probe", "/work/home/.marker"]) {
  if (readFileSync(path, "utf8") !== process.argv[1]) process.exitCode = 1;
}
`, "--", marker];
}
