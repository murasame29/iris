import { defineConfig } from "vite";

export default defineConfig({
  build: {
    // Keep font subsets as same-origin files, even below Vite's data URL threshold.
    assetsInlineLimit: 0,
    rolldownOptions: {
      onLog(level, log, forward) {
        // This app is client-only. The React Server Components directive on Lucide is redundant here.
        if (log.code === "MODULE_LEVEL_DIRECTIVE" && log.message.includes("use client")
          && log.message.includes("lucide-react/")) return;
        forward(level, log);
      },
    },
  },
});
