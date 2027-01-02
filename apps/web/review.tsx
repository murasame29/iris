import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Check, ChevronDown, ChevronRight, CircleCheck, CircleX, ClipboardCheck, Copy, Download,
  FileCode2, GitCommitHorizontal, GitCompareArrows, GitPullRequestDraft, History, ListChecks,
  LoaderCircle, Maximize2, Minimize2, Square, TriangleAlert, X,
} from "lucide-react";
import type { ReviewRun } from "../../poc/web/types.ts";
import { useLocale } from "./locale.tsx";

export const harnesses = { "codex-acp": "Codex ACP", "kiro-cli": "Kiro CLI", "kiro-crew": "Kiro Crew", ollama: "Ollama" };
export const short = (id: string) => id.slice(0, 7);

export function Status({ run }: { run: ReviewRun }) {
  const { t } = useLocale();
  const Icon = { succeeded: CircleCheck, running: LoaderCircle, failed: CircleX, cancelled: Square }[run.state];
  const text = {
    succeeded: run.approved ? t("承認済み", "Approved") : t("CI 成功", "CI passed"),
    failed: t("失敗", "Failed"), cancelled: t("停止済み", "Stopped"), running: t("実行中", "Running"),
  }[run.state];
  return <span className={"status " + run.state}><Icon />{text}</span>;
}

export function CopyButton({ value, label }: { value: string; label: string }) {
  const { t } = useLocale();
  const [success, set] = useState<boolean>();
  const timeout = useRef<number>(undefined);
  useEffect(() => () => clearTimeout(timeout.current), []);
  return <button className="icon" title={label} aria-label={label} onClick={async () => {
    try { await navigator.clipboard.writeText(value); set(true); }
    catch { set(false); }
    clearTimeout(timeout.current);
    timeout.current = window.setTimeout(() => set(undefined), 1800);
  }}>
    {success !== undefined && <span role="status" className="notice">
      {success ? t("コピーしました", "Copied") : t("クリップボードを許可してください", "Allow clipboard access")}
    </span>}
    {success ? <Check /> : <Copy />}
  </button>;
}

function syntax(line: string) {
  return line.split(/\b(export|function|return|add)\b/).map((s, i) =>
    i % 2 ? <span key={i} className={s === "add" ? "fn" : "keyword"}>{s}</span> : s);
}

function Diff({ run }: { run: ReviewRun }) {
  const { t } = useLocale();
  const [open, toggle] = useState(true);
  if (!run.patch) {
    const Icon = run.state === "running" ? LoaderCircle : run.state === "failed" ? TriangleAlert : Square;
    return <div className={"empty " + run.state}><Icon />
      {run.state === "running" ? t("テスト完了後に差分が表示されます。", "Changes will appear when the tests finish.") :
        run.state === "failed" ? t("Docker と検証用イメージを確認し、再実行してください。", "Check Docker and the fixture images, then run again.") :
          t("実行を停止しました。追加指示を送ると再実行できます。", "Run stopped. Send a follow-up to try again.")}</div>;
  }
  // The pinned fixture can only emit a single hunk in add.js.
  const lines = run.patch.trimEnd().split("\n").slice(4);
  const additions = lines.filter(l => l.startsWith("+")).length;
  const deletions = lines.filter(l => l.startsWith("-")).length;
  const download = t("差分をダウンロード", "Download patch");
  let before = 0, after = 0;
  return <section className="diff">
    <div className="filebar">
      <button aria-expanded={open} onClick={() => toggle(!open)}>{open ? <ChevronDown /> : <ChevronRight />}
        <b className="js">JS</b><strong>add.js</strong></button>
      <div className="grow" /><code className="plus">+{additions}</code><code className="minus">−{deletions}</code>
      <span className="separator" />
      <CopyButton label={t("差分をコピー", "Copy diff")} value={run.patch} />
      <a className="icon" aria-label={download} title={download} download={"iris-" + short(run.id) + ".patch"}
        href={"data:text/plain;charset=utf-8," + encodeURIComponent(run.patch)}><Download /></a>
    </div>
    {open && <div className="code" tabIndex={0} role="region" aria-label={t("add.js の差分", "Diff for add.js")}>
      {lines.map((l, i) => {
        if (l.startsWith("@@")) return <div className="hunk" key={i}>{l}</div>;
        const sign = l[0];
        return <div className={"line " + (sign === "+" ? "added" : sign === "-" ? "removed" : "")} key={i}>
          <span>{sign !== "+" ? ++before : ""}</span><span>{sign !== "-" ? ++after : ""}</span>
          <code>{sign}</code><pre>{syntax(l.slice(1))}</pre></div>;
      })}
    </div>}
  </section>;
}

function Checks({ run, compact = false }: { run: ReviewRun; compact?: boolean }) {
  const { t } = useLocale();
  const names = [t("修正前のテスト", "Baseline tests"), t("修正後のテスト", "Tests after fix"), t("再修正後のテスト", "Tests after retry")];
  const last = run.checks.at(-1);
  return <section className="checks">
    <div className="sectionbar"><h3>{t("テスト結果", "Test results")}</h3>
      {last && <span>{last.passed}/{last.tests} {t("件成功", "passed")}</span>}</div>
    {!last && <p className="subtle">{t("まだ結果はありません。", "No results yet.")}</p>}
    {run.checks.map(c => <details key={c.runId} open={!compact}>
      <summary>{c.success ? <CircleCheck className="plus" /> : <CircleX className="minus" />}
        <span className="grow">{names[c.attempt]}</span>
        <code>{short(c.sha)}</code>
        <span className={c.success ? "plus" : "minus"}>{c.passed}/{c.tests}</span>
        <ChevronDown /></summary>
      <dl><dt>{t("CI 実行 ID", "CI run ID")}</dt><dd>{c.runId}</dd>
        <dt>{t("コミット SHA", "Commit SHA")}</dt><dd>{c.sha}</dd>
        <dt>{t("成功", "Passed")}</dt><dd>{c.passed}</dd>
        <dt>{t("失敗", "Failed")}</dt><dd>{c.tests - c.passed}</dd></dl>
    </details>)}
  </section>;
}

export type Tab = "changes" | "checks" | "history";

export function Review({ run, history, select, tab, change, expand, expanded, approve, enabled }: {
  run: ReviewRun; history: ReviewRun[]; select(id: string): void;
  tab: Tab; change(t: Tab): void; expand(): void; expanded: boolean; approve(): void; enabled: boolean;
}) {
  const { t, when } = useLocale();
  const last = run.checks.at(-1);
  const zoom = expanded ? t("分割表示に戻す", "Restore split view") : t("作業領域を広げる", "Expand workspace");
  const tabs = [
    ["changes", GitCompareArrows, t("変更内容", "Changes"), run.patch ? "1" : "0"],
    ["checks", ListChecks, t("チェック", "Checks"), last ? last.passed + "/" + last.tests : "–"],
    ["history", History, t("実行履歴", "Runs"), history.length],
  ] as const;
  return <section className="review" aria-label={t("作業領域", "Workspace")} id="review">
    <div className="tabs">{tabs.map(([key, Icon, label, count]) =>
      <button key={key} aria-pressed={tab === key} onClick={() => change(key)}>
        <Icon />{label}<span>{count}</span>
      </button>)}
      <div className="grow" /><button className="icon zoom" onClick={expand} aria-label={zoom} title={zoom}>
        {expanded ? <Minimize2 /> : <Maximize2 />}</button>
    </div>
    <div className="inspection" key={run.id + tab}>
      {tab === "changes" && <>
        <div className="sectionbar range"><h3>{t("変更ファイル", "Changed files")}</h3>
          <code><GitCommitHorizontal />{short(run.baseSha)}{run.headSha && " → " + short(run.headSha)}</code></div>
        <Diff run={run} />
        {last && <Checks run={run} compact />}
      </>}
      {tab === "checks" && <Checks run={run} />}
      {tab === "history" && <section className="rows">
        <div className="sectionbar"><h3>{t("このタスクの実行", "Runs for this task")}</h3></div>
        {history.map((r, i) => <button key={r.id} className="row" aria-current={r.id === run.id}
          onClick={() => select(r.id)}>
          <div className="grow">{t("実行", "Run")} #{history.length - i} · {harnesses[r.harness]}
            <small>{when(r.startedAt)}</small></div><Status run={r} /><ChevronRight /></button>)}
      </section>}
    </div>
    <div className="review-action">
      <Status run={run} />
      <div className="grow" />
      {run.state === "succeeded" && <button className={run.approved ? "secondary" : "primary"}
        disabled={!enabled} onClick={approve}>{run.approved ? <ClipboardCheck /> : <GitPullRequestDraft />}
        {run.approved ? t("承認内容を表示", "View approval") : t("Draft PR を確認", "Review draft PR")}</button>}
      {run.state !== "succeeded" && <span className="subtle">{t("承認にはテストの成功が必要です", "Approval requires passing CI")}</span>}
    </div>
  </section>;
}

export function Conversation({ run, first, latest, inspect }: {
  run: ReviewRun; first: boolean; latest: boolean; inspect(tab: Tab): void;
}) {
  const { t, instruction, when } = useLocale();
  const last = run.checks.at(-1);
  const steps: ReactNode[] = [];
  for (const c of run.checks) {
    if (c.attempt) steps.push(<button onClick={() => inspect("changes")}>
      <FileCode2 />{c.attempt === 1 ? t("修正を適用", "Applied fix") : t("再修正を適用", "Applied retry")}
      <code>add.js</code></button>);
    steps.push(<button onClick={() => inspect("checks")}>
      {c.success ? <CircleCheck className="plus" /> : <CircleX className="minus" />}
      {c.success ? t("再テスト成功", "Retested the fix") : c.attempt ? t("再テスト失敗", "Retested the fix") : t("不具合を再現", "Reproduced the bug")}
      <span>{c.success ? c.passed : c.tests - c.passed} {c.success ? t("件成功", "passed") : t("件失敗", "failed")}</span>
    </button>);
  }
  return <div className="transcript">
    <div className="request"><p dir="auto">{instruction(run, first)}</p><small>{when(run.startedAt)}</small></div>
    <article>
      <header><img width="23" src="/assets/iris.svg" alt="" /><strong>Iris</strong><span>{harnesses[run.harness]}</span></header>
      <p>{t("隔離環境で ", "Testing ")}<code>add.js</code>
        {t(" の不具合を再現します。", " in isolation to reproduce the bug.")}</p>
      <ol>{steps.map((step, i) => <li key={i}>{step}</li>)}
        {run.state === "running" && <li><span><LoaderCircle className="spin" />{t("検証中…", "Running tests…")}</span></li>}
      </ol>
      {run.state === "succeeded" && last ? <>
        <p>{t("加算関数が引き算をしていたため、", "The function was subtracting. I changed ")}
          <code>a - b</code>{t(" を ", " to ")}<code>a + b</code>
          {t(" に変更しました。テストは " + last.tests + " 件すべて成功しました。", last.tests === 2 ? ". Both tests passed." : ". All " + last.tests + " tests passed.")}</p>
        {!latest && !run.approved && <p className="subtle">{t("承認できるのは最新の実行だけです。", "Only the latest run can be approved.")}</p>}
        {run.approved && <p className="plus"><ClipboardCheck />{t("ローカルで承認しました。", "Approved locally.")}</p>}
      </> : run.state === "failed" ? <p>{t("検証を完了できませんでした。Docker の状態を確認してください。",
        "The run failed. Check that Docker is running and both images are available.")}</p> :
        run.state === "cancelled" ? <p><X />{t("実行を停止しました。", "The run was stopped.")}</p> : null}
    </article>
  </div>;
}
