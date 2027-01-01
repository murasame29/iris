import { useState } from "react";
import {
  Check, ChevronDown, ChevronRight, CircleCheck, CircleX, Copy, Download, FileCode2, GitCommitHorizontal,
  GitCompareArrows, History, ListChecks, LoaderCircle, Square, TriangleAlert,
} from "lucide-react";
import type { ReviewRun } from "../../poc/web/types.ts";

export const harnesses = { "codex-acp": "Codex ACP", "kiro-cli": "Kiro CLI", "kiro-crew": "Kiro Crew" };
export const labels = { succeeded: "CI 成功", failed: "失敗", cancelled: "停止済み", running: "実行中" };
export const short = (id: string) => id.slice(0, 7);
export const when = (time: number) => new Date(time).toLocaleString("ja-JP", {
  month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
});
export function Status({ run }: { run: ReviewRun }) {
  const Icon = { succeeded: CircleCheck, running: LoaderCircle, failed: CircleX, cancelled: Square }[run.state];
  return <span className={"status " + run.state}><Icon size={15} />{run.approved ? "承認済み" : labels[run.state]}</span>;
}

export function CopyButton({ value, label }: { value: string; label: string }) {
  const [state, change] = useState("");
  return <button className="icon" title={label} aria-label={label} onClick={async () => {
    try { await navigator.clipboard.writeText(value); change("コピーしました"); }
    catch { change("コピーできません"); }
    setTimeout(() => change(""), 1800);
  }}>{state && <span role="status" className="notice">{state}</span>}
    {state === "コピーしました" ? <Check /> : <Copy />}</button>;
}

function syntax(line: string) {
  return line.split(/\b(export|function|return|add)\b/).map((s, i) =>
    i % 2 ? <span key={i} className={s === "add" ? "fn" : "keyword"}>{s}</span> : s);
}

function Diff({ run }: { run: ReviewRun }) {
  const [open, toggle] = useState(true);
  if (!run.patch) {
    const Icon = run.state === "running" ? LoaderCircle : run.state === "failed" ? TriangleAlert : Square;
    return <div className={"card empty " + run.state}><Icon size={24} />
      {run.state === "running" ? "固定課題を検証中です。完了すると差分が表示されます。" :
        run.state === "failed" ? "検証に失敗しました。Docker と検証用イメージを確認してください。" : "実行を停止しました。"}</div>;
  }
  // The fixture workspace can only emit one hunk in add.js.
  const lines = run.patch.trimEnd().split("\n").slice(4);
  let before = 0, after = 0;
  const additions = lines.filter(l => l.startsWith("+")).length;
  const deletions = lines.filter(l => l.startsWith("-")).length;
  return <section className="card diff">
    <div className="filebar">
      <button aria-expanded={open} onClick={() => toggle(!open)}>{open ? <ChevronDown /> : <ChevronRight />}
        <b className="js">JS</b><strong>add.js</strong></button>
      <div className="flex grow"></div><code className="plus">+{additions}</code><code className="minus">−{deletions}</code>
      <div className="separator" />
      <CopyButton label="差分をコピー" value={run.patch} />
      <a className="icon" aria-label="差分をダウンロード" title="差分をダウンロード" download={"iris-" + short(run.id) + ".patch"}
        href={"data:text/plain;charset=utf-8," + encodeURIComponent(run.patch)}><Download /></a>
    </div>
    {open && <div className="code" aria-label="add.js の差分">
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

export function Timeline({ run, latest }: { run: ReviewRun; latest: boolean }) {
  const items: [string, string, string][] = [["実行を開始", harnesses[run.harness], "done"]];
  for (const c of run.checks) {
    if (c.attempt) items.push([c.attempt === 1 ? "修正を適用" : "再修正を適用", "add.js · " + short(c.sha), "done"]);
    items.push([c.success ? "再テスト成功" : c.attempt ? "再テスト失敗" : "不具合を再現",
      (c.success ? c.passed : c.tests - c.passed) + " 件" + (c.success ? "成功" : "失敗"), c.success ? "done" : "warn"]);
  }
  if (run.state === "running") items.push(["検証中", "隔離 CI を実行中", "wait"]);
  else if (run.state === "succeeded") {
    if (run.approved) items.push(["承認済み", "ローカルで記録", "done"]);
    else if (latest) items.push(["レビュー待ち", "差分を確認してください", "current"]);
    else items.push(["過去の実行", "最新の実行のみ承認できます", "done"]);
  }
  else items.push([labels[run.state], "この実行は終了しました", "warn"]);
  return <aside className="timeline"><h2>実行の流れ</h2>
    <ol>{items.map(([label, hint, kind], i) => <li key={i} className={kind}>
      <span className="dot">{kind === "done" ? <Check /> : kind === "warn" ? "!" : kind === "wait" ? <LoaderCircle /> : ""}</span>
      <div>{label}<small>{hint}</small></div>
    </li>)}</ol>
  </aside>;
}

export function Review({ run, history, select }: {
  run: ReviewRun; history: ReviewRun[]; select(id: string): void;
}) {
  const [tab, change] = useState(0);
  const last = run.checks.at(-1);
  const totals = [run.patch ? "1" : "0", last ? last.passed + "/" + last.tests : "–", history.length];
  return <>
    <div className="tabs">
      {[GitCompareArrows, ListChecks, History].map((Icon, i) =>
        <button key={i} aria-pressed={tab === i} onClick={() => change(i)}>
          <Icon />{["変更内容", "チェック", "実行履歴"][i]}<span>{totals[i]}</span>
        </button>)}
    </div>
    {tab === 0 && <Diff run={run} />}
    {tab === 1 && <section className="card rows">
      {!run.checks.length && <p>まだチェック結果がありません。</p>}
      {run.checks.map(c => <div key={c.runId} className="row">
        {c.success ? <CircleCheck className="plus" /> : <CircleX className="minus" />}
        <div className="grow">{["修正前", "修正後", "再修正後"][c.attempt]}のテスト
          <small><GitCommitHorizontal />{short(c.sha)} · CI {short(c.runId)}</small></div>
        <code>{c.passed}/{c.tests}</code>{c.success ? "成功" : "失敗"}</div>)}
    </section>}
    {tab === 2 && <section className="card rows">
      {history.map((r, i) => <button key={r.id} className="row" aria-current={r.id === run.id}
        onClick={() => { select(r.id); change(0); }}>
        <FileCode2 /><div className="grow">実行 #{history.length - i} · {harnesses[r.harness]}
          <small>{when(r.startedAt)} · {short(r.id)}</small></div><Status run={r} /><ChevronRight /></button>)}
    </section>}
  </>;
}
