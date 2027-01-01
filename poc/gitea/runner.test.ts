import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const manifest = readFileSync(new URL("runner.yaml", import.meta.url), "utf8");
const [preflight] = manifest.split("    - name: register\n");
const program = preflight.split("        - |\n")[1].replace(/^ +import .+;$/gm, "");

// Run the embedded init script with fake sysfs, DNS and sockets. Never mount a token.
function start(alias: string, events: string[], hosts: string[]) {
  return runInNewContext(`(async () => {\n${program}\n})()`, {
    readFileSync(path: string) {
      assert.equal(path, "/sys/class/net/eth0/ifalias");
      return alias;
    },
    lookup: async (name: string) => ({ address: name }),
    createConnection({ host, port }: { host: string; port: number }) {
      assert.equal(port, 3000);
      const event = events[hosts.length];
      assert.ok(event, "unexpected retry");
      hosts.push(host);
      const socket = new EventEmitter();
      queueMicrotask(() => socket.emit(event, { code: "ECONNREFUSED" }));
      return Object.assign(socket, {
        setTimeout(ms: number, callback: () => void) {
          assert.equal(ms, 2000);
          socket.once("timeout", callback);
        },
        destroy() {},
      });
    },
  }) as Promise<void>;
}

test("Runner requires the exact CNI marker before any connection or token mount", async () => {
  assert.match(preflight, /restartPolicy: Never/);
  assert.match(preflight, /initContainers:\n    - name: preflight/);
  assert.doesNotMatch(preflight, /volumeMounts:|secretKeyRef:|\/auth\/token/);
  for (const alias of ["", "iris-runner-extra\n", " iris-runner\n", "iris-runner \n"]) {
    const hosts: string[] = [];
    await assert.rejects(start(alias, [], hosts), /isolation marker/);
    assert.deepEqual(hosts, []);
  }
});

test("both rounds must reach Gitea and time out against the control on the same port", async () => {
  const hosts: string[] = [];
  await start("iris-runner\n", ["connect", "timeout", "connect", "timeout"], hosts);
  assert.deepEqual(hosts, ["gitea", "iris-blocked", "gitea", "iris-blocked"]);
});

test("a single unexpected result in either round prevents registration without a retry", async () => {
  for (const prior of [[], ["connect", "timeout"]]) {
    for (const bad of [["connect", "connect"], ["timeout", "timeout"], ["connect", "error"], ["error", "timeout"]]) {
      const hosts: string[] = [];
      await assert.rejects(start("iris-runner", [...prior, ...bad], hosts), /egress check failed/);
      assert.equal(hosts.length, prior.length + 2);
    }
  }
});
