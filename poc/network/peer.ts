import assert from "node:assert/strict";
import { isIPv4 } from "node:net";

type Marker = "allowed" | "blocked" | "control" | `run-${number}`;

function marker(value: string) {
  assert.ok(typeof value === "string" && /^(allowed|blocked|control|run-(0|[1-9]\d*))$/.test(value));
}

function address(value: string) {
  return typeof value === "string" && isIPv4(value);
}

// All variable input is passed as argv. One numeric IPv4 connect per check,
// with an absolute deadline for both the TCP handshake and the exact reply.
const program = `
const { createConnection, createServer } = require("node:net");
function check(host, expected) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port: 8080, family: 4 });
    let body = "";
    let done = false;
    const deny = expected === "timeout";
    const timer = setTimeout(() => finish(deny && socket.connecting && !socket.destroyed), 1500);
    function finish(ok) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (ok) resolve();
      else reject();
    }
    socket.once("error", () => finish(false));
    socket.once("connect", () => { if (deny) finish(false); });
    socket.on("data", chunk => {
      body += chunk.toString();
      if (!expected.startsWith(body)) finish(false);
    });
    socket.once("end", () => finish(!deny && body === expected));
    socket.once("close", () => finish(false));
  });
}

async function main() {
  const [action, marker, ip, allowed] = process.argv.slice(1);
  if (action === "check") return check(ip, marker);
  if (ip) {
    const { lstatSync, writeFileSync } = require("node:fs");
    if (process.getuid() !== 10001
        || lstatSync("/var/run/secrets/kubernetes.io/serviceaccount/token", { throwIfNoEntry: false })
        || lstatSync("/var/run/docker.sock", { throwIfNoEntry: false })) throw Error();
    writeFileSync("/work/probe", "fresh", { flag: "wx" });
    await check(ip, "timeout");
    await check(allowed, "allowed");
  }
  createServer(socket => {
    console.log("accepted");
    socket.on("error", () => {});
    socket.end(marker);
  }).listen(8080, "0.0.0.0", () => console.log("ready"));
}
main().catch(() => { process.exitCode = 1; });
`;

export function serverCommand(name: Marker, first?: { blocked: string; allowed: string }): string[] {
  marker(name);
  const command = ["node", "-e", program, "--", "serve", name];
  if (name.startsWith("run-")) {
    assert.ok(first && address(first.blocked) && address(first.allowed) && first.blocked !== first.allowed);
    command.push(first.blocked, first.allowed);
  } else assert.equal(first, undefined);
  return command;
}

export function checkCommand(ip: string, expected: Marker | "timeout"): string[] {
  assert.ok(address(ip));
  if (expected !== "timeout") marker(expected);
  return ["node", "-e", program, "--", "check", expected, ip];
}
