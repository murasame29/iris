import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("WSL launcher selects Linux Node, never invokes Windows wrappers and preserves arguments", {
  skip: process.platform !== "linux",
}, async t => {
  const home = await mkdtemp(join(tmpdir(), "iris launcher "));
  t.after(() => rm(home, { recursive: true, force: true }));
  const repo = join(home, "repo with spaces"), app = join(repo, "apps/resident");
  const script = join(app, "connect.sh"), version = process.versions.node;
  const win = join(home, "Program Files/nodejs"), linux = join(home, "linux bin");
  for (const directory of [app, win, linux]) await mkdir(directory, { recursive: true });
  await copyFile(new URL("./connect.sh", import.meta.url), script);
  // Never run the actual connector, even if the test process has cluster credentials.
  await writeFile(join(app, "connect.ts"), `
    import { appendFileSync } from "node:fs";
    appendFileSync(process.env.HOME + "/trace", JSON.stringify([process.cwd(), process.argv0, ...process.argv.slice(2)]));
    process.exitCode = 23;
  `);
  for (const name of ["node", "node.exe", "npm", "npm.cmd"]) {
    await writeFile(join(win, name), '#!/bin/bash\necho "Windows shim invoked" >> "$HOME/trace"\nexit 91\n', { mode: 0o755 });
  }
  await symlink(process.execPath, join(linux, "node"));
  const args = ["--context", "admin@flowers", "murasame29/iris", "--allow-draft-pr",
    "--kiro-included-credits", "a b", "*", "", "$(exit 1)"];
  const trace = join(home, "trace");
  function launch(env: NodeJS.ProcessEnv = {}) {
    writeFileSync(trace, "");
    const result = spawnSync("/bin/bash", [script, ...args], {
      stdio: "ignore", timeout: 5000, cwd: home, env: { HOME: home, PATH: win + ":" + linux, ...env },
    });
    assert.ifError(result.error);
    return { status: result.status, trace: readFileSync(trace, "utf8") };
  }
  function expectNode(node: string, env?: NodeJS.ProcessEnv) {
    const result = launch(env);
    assert.equal(result.status, 23);
    assert.deepEqual(JSON.parse(result.trace), [repo, node, ...args]);
  }
  const nvmrc = join(repo, ".nvmrc");
  await writeFile(nvmrc, "v" + version + "\r\n");
  expectNode(join(linux, "node"));
  for (const nvm of [join(home, ".nvm"), join(home, "custom nvm")]) {
    const bin = join(nvm, "versions/node/v" + version + "/bin");
    await mkdir(bin, { recursive: true });
    await symlink(process.execPath, join(bin, "node"));
    expectNode(join(bin, "node"), nvm.endsWith(".nvm") ? {} : { NVM_DIR: nvm });
  }

  await writeFile(nvmrc, "1.0.0");
  expectNode(join(linux, "node"));
  for (const [required, path] of [["1.0.0", win], ["999.0.0", linux], ["../bad", linux], ["", linux]]) {
    await writeFile(nvmrc, required);
    const result = launch({ PATH: path });
    assert.equal(result.status, 1);
    assert.equal(result.trace, "");
  }
});
