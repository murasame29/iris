import { crewProcess } from "./crew-process.ts";
import { exactEdit, localInference, prompt } from "./codex-local.ts";

// No Crew messages or control channel cross this pipe. Only the pinned add.js
// answer enters the offline runner, which compares every byte again before use.
export async function runWithSource(input: unknown, signal?: AbortSignal) {
  const candidate = exactEdit(input);
  await crewProcess({ source: candidate }, signal);
  return candidate;
}

if (import.meta.main) {
  if (process.argv.length !== 3 || process.argv[2] !== "--local") {
    console.error("usage: node poc/harness/crew-local.ts --local");
    process.exitCode = 2;
  } else {
    try {
      const { candidate, tokens } = await localInference(prompt);
      await runWithSource(candidate);
      console.log(JSON.stringify({ provider: "local Ollama", prompts: 1, tokens }));
    } catch {
      console.error("Local inference or Crew verification failed. No fallback.");
      process.exitCode = 1;
    }
  }
}
