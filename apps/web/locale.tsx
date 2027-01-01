import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { ReviewRun } from "../../poc/web/types.ts";

export type Locale = "ja" | "en";
const key = "iris.locale";

function preferred(): Locale {
  try {
    const stored = window.localStorage.getItem(key);
    if (stored === "ja" || stored === "en") return stored;
  } catch { /* Storage may be disabled. */ }
  for (const tag of navigator.languages) {
    const language = tag.split("-")[0].toLowerCase();
    if (language === "ja" || language === "en") return language;
  }
  return "ja";
}

function translations(locale: Locale) {
  const t = (ja: string, en: string) => locale === "ja" ? ja : en;
  const date = new Intl.DateTimeFormat(t("ja-JP", "en-US"), { dateStyle: "medium", timeStyle: "short" });
  return {
    locale, t,
    when: (ms: number) => date.format(ms),
    title: (run: ReviewRun) => run.sample === true ? t("加算関数の不具合を修正", "Fix the addition bug") : run.title,
    instruction: (run: ReviewRun, first: boolean) => first && run.sample === true
      ? t("add.js の加算関数が誤った値を返します。原因を調べて修正してください。",
        "The add function in add.js returns the wrong result. Find the cause and fix it.")
      : run.instruction,
  };
}

type Settings = ReturnType<typeof translations> & { setLocale(locale: Locale): void };
const LocaleContext = createContext<Settings | undefined>(undefined);

export function LocaleProvider({ children }: { children: ReactNode }) {
  const [locale, select] = useState(preferred);
  const value = useMemo(() => ({
    ...translations(locale),
    setLocale(next: Locale) {
      if (next !== "ja" && next !== "en") return;
      select(next);
      try { window.localStorage.setItem(key, next); } catch { /* Keep this tab's selection. */ }
    },
  }), [locale]);

  useEffect(() => {
    document.documentElement.lang = locale;
    document.title = value.t("Iris — 変更のレビュー", "Iris — Review changes");
  }, [locale, value]);

  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key === key || event.key === null) select(preferred());
    }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);

  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>;
}

export function useLocale() {
  const value = useContext(LocaleContext);
  if (!value) throw Error("LocaleProvider is missing");
  return value;
}
