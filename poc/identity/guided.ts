import { runProbe } from "../e2e/run.ts";
import { deviceRead } from "./device.ts";
import type { Read } from "./github.ts";
import { confirmRemoval, probeIdentity } from "./run.ts";

// Keep the live credential closure in this process. The same account pair
// must pass the initial check, authorize the internal CI run and lose access.
export async function guided(read: Read, confirm: () => Promise<void>,
  ci: (read: Read) => Promise<void>, audit: (event: object) => void) {
  const preflight = await probeIdentity(read, audit);
  audit(preflight);
  await ci(read);
  return probeIdentity(read, audit, confirm);
}

if (import.meta.main) {
  const [repo, clientId, ...extra] = process.argv.slice(2);
  if (!repo || !clientId || extra.length) throw Error("usage: npm run poc:github -- OWNER/REPO CLIENT_ID");
  const read = await deviceRead(repo, clientId);
  const report = await guided(read, confirmRemoval, access => runProbe("success", "fixed", access),
    event => console.log(JSON.stringify(event)));
  console.log(JSON.stringify({ measuredFrom: "operator confirmation", ...report }));
}
