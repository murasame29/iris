import childProcess from "node:child_process";
import { submitGitHub } from "../../packages/internal-git/publish.ts";

// Imported only by the host entrypoint. No token read at module load or session startup.
async function credential(actor: string, signal: AbortSignal) {
  const unavailable = () => Error("GitHub credential unavailable");
  if (signal.aborted || !/^[1-9][0-9]{0,15}$/.test(actor)) throw unavailable();
  const { PATH, HOME, GH_CONFIG_DIR, XDG_CONFIG_HOME, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS } = process.env;
  try {
    return await new Promise<string>((resolve, reject) => {
      childProcess.execFile("gh", ["auth", "token", "--hostname", "github.com"], {
        signal, cwd: "/", timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 1024, encoding: "utf8",
        env: { PATH, HOME, GH_CONFIG_DIR, XDG_CONFIG_HOME, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS,
          GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_NO_EXTENSION_UPDATE_NOTIFIER: "1" },
      }, (error, stdout, stderr) => {
        if (signal.aborted || error || stderr || !/^gho_[a-zA-Z0-9]{36}\n?$/.test(stdout)) reject(unavailable());
        else resolve(stdout.trimEnd());
      });
    });
  } catch { throw unavailable(); }
}

export const publication = Object.freeze({ submit: submitGitHub, credential });
