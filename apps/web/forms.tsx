import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowUp, Check, ChevronDown, CircleCheck, GitBranch, GitCommitHorizontal, GitPullRequestDraft, RotateCcw, Terminal, X,
} from "lucide-react";
import type { PublishRequest, ReviewRun, Start } from "../../poc/web/types.ts";
import { useLocale } from "./locale.tsx";
import { CopyButton, flowersChecks, flowersNotice, harnesses, short } from "./review.tsx";

export function Dialog({ title, close, children }: { title: string; close(): void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const { t } = useLocale();
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog onCancel={close} ref={ref} aria-labelledby="dialog-title">
    <header><h2 id="dialog-title">{title}</h2><button className="icon" aria-label={t("閉じる", "Close")} onClick={close}><X /></button></header>
    {children}
  </dialog>;
}

export function Composer({ create, busy, submit, initial }: {
  create?: boolean; busy: boolean; submit(data: Start): Promise<boolean>; initial: Start["harness"];
}) {
  const { t } = useLocale();
  const [harness, choose] = useState(initial);
  const [retry, setRetry] = useState(false);
  const [text, setText] = useState("");
  const name = create ? t("タスクを開始", "Start task") : t("再実行", "Run again");
  return <form onSubmit={async e => {
    e.preventDefault();
    if (!text.trim() || busy) return;
    if (await submit({ instruction: text, harness, scenario: retry ? "retry" : "direct" })) setText("");
  }}>
    {create && <p>{t("固定課題の add.js を修正します。入力は依頼として保存されます。モデルには送信しません。",
      "Run the add.js fixture. Your message is saved with the task and stays on this machine.")}</p>}
    <div className="composer">
      <textarea aria-label={create ? t("依頼内容", "Task instructions") : t("追加指示", "Follow-up instructions")}
        placeholder={create ? t("どんな修正を依頼しますか？", "What should change?") : t("追加の指示を入力…", "Send a follow-up…")}
        rows={create ? 4 : 2} dir="auto" autoFocus={create} maxLength={1000} value={text}
        onChange={e => setText(e.target.value)}
        onKeyDown={e => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.form?.requestSubmit();
        }} />
      <div className="controls">
        <label className="choice"><Terminal /><select value={harness} aria-label={t("ハーネス", "Harness")}
          onChange={e => choose(e.target.value as Start["harness"])}>
          {Object.entries(harnesses).filter(([id]) => id !== "ollama").map(([key, option]) => <option value={key} key={key}>{option}</option>)}
        </select><ChevronDown /></label>
        <button className="retry" type="button" aria-pressed={retry} onClick={() => setRetry(!retry)}
          title={t("一度失敗する修正を入れてから再修正します", "Try an incorrect fix before the final correction")}>
          {retry ? <Check /> : <RotateCcw />}{t("再修正あり", "Simulate retry")}</button>
        <div className="grow" />
        <button className="primary send" aria-label={name} title={name + " (Ctrl/⌘ + Enter)"} disabled={busy || !text.trim()}>
          <ArrowUp /></button>
      </div>
    </div>
    {!create && <small className="hint">{t("元の SHA から固定課題を再実行します。モデル未接続です。",
      "Replays the fixture from its base SHA. No model connected.")}</small>}
  </form>;
}

export function Approval({ run, close, alert, enabled, approve }: {
  run: ReviewRun; close(): void; alert: string; enabled: boolean; approve(): void;
}) {
  const { t, title } = useLocale();
  const last = run.checks.at(-1);
  if (!last || !run.headSha) return null;
  const repo = run.repository;
  const target = repo ? repo.name + " · " + repo.branch : "iris-lab/add · main";
  const flowers = run.runtime === "flowers";
  const baseline = flowers ? run.checks.find(c => c.attempt === 0) : undefined;
  const checks = flowers ? t("編集後", "After") + " · " + flowersChecks(t, last.tests) :
    repo ? t("静的検査", "Static checks") : "CI";
  const before = baseline && t("編集前", "Before") + " · " + flowersChecks(t, baseline.tests)
    + " (" + baseline.passed + "/" + baseline.tests + t(" 件成功", " passed") + ")";
  const description = repo ? t(harnesses[run.harness] + " で " + repo.path + " を編集しました。",
    harnesses[run.harness] + " edited " + repo.path + ". ") + (flowers ? flowersNotice(t) :
      t("静的検査のみ実施し、テストは実行していません。", "Only static checks ran. No tests were executed.")) :
    t("add.js で減算していた処理を加算に修正しました。", "Replaced subtraction with addition in add.js.");
  const local = run.archived ? t("保存済みの履歴です。下書きをコピーできます。再承認はできません。",
    "This saved run is read-only. You can copy the draft but cannot approve it again.") :
    run.persistent ? (run.readOnly ? t("書き込み権限がないため承認できません。下書きはコピーできます。",
      "Without write access you can copy the draft but cannot approve it.") :
      t("承認記録は flowers に保存されます。GitHub に PR は作成されません。",
        "Iris records your approval on flowers. No pull request will be created on GitHub.")) :
    run.readOnly ? t("書き込み権限がないため、ローカルで承認できません。下書きはコピーできます。GitHub に PR は作成されません。",
    "Write access is required for local approval. You can copy the draft. No pull request will be created on GitHub.") :
    t("承認はこの端末の検証用です。GitHub に PR は作成されません。",
    "Approval is local to this session. No pull request will be created on GitHub.");
  const markdown = "## " + title(run) + "\n\n" + description + "\n\n"
    + "- " + t("変更先", "Target") + "  " + target
    + (repo ? "\n- " + t("ベース SHA", "Base SHA") + "  " + run.baseSha : "")
    + (run.continuedFrom ? "\n- " + t("引き継いだ SHA", "Continued from SHA") + "  " + run.continuedFrom : "")
    + "\n- " + t("修正 SHA", "Head SHA") + "  " + run.headSha
    + (before && baseline ? "\n- " + before + "  " + baseline.runId : "")
    + "\n- " + checks + "  " + last.runId + " (" + last.passed + "/" + last.tests + t(" 件成功", " passed") + ")\n"
    + (repo ? "\n" + local + "\n" : "");
  return <Dialog title={repo ? t("変更の確認", "Review changes") : t("Draft PR の確認", "Review draft PR")} close={close}>
    <div className="draft">
      <strong dir="auto">{title(run)}</strong>
      <p>{description}</p>
      <code><GitBranch />{target}</code>
      <code><GitCommitHorizontal />{short(run.baseSha)} → {short(run.headSha)}</code>
      {before && <span className="subtle">{before}</span>}
      <span className="plus"><CircleCheck />{last.passed}/{last.tests} {t("件成功", "passed")} · {checks} {short(last.runId)}</span>
      <details><summary>{repo ? t("SHA と検査 ID をすべて表示", "Show full SHAs and check ID") : t("SHA と CI ID をすべて表示", "Show full SHAs and CI ID")}</summary>
        <dl><dt>{t("ベース SHA", "Base SHA")}</dt><dd>{run.baseSha}</dd>
          {run.continuedFrom && <><dt>{t("引き継いだ SHA", "Continued from SHA")}</dt><dd>{run.continuedFrom}</dd></>}
          <dt>{t("修正 SHA", "Head SHA")}</dt><dd>{run.headSha}</dd>
          <dt>{repo ? t("検査 ID", "Check ID") : t("CI 実行 ID", "CI run ID")}</dt><dd>{last.runId}</dd></dl>
      </details>
    </div>
    <p>{local}</p>
    {alert && <p role="alert">{alert}</p>}
    <footer><CopyButton label={t("下書きをコピー", "Copy draft")} value={markdown} /><div className="grow" />
      {run.approved ? <span className="plus"><CircleCheck />{t("承認済み", "Approved")}</span> :
        <button className="primary" disabled={!enabled || run.readOnly} onClick={approve}><Check />{run.persistent ? t("Iris で承認", "Approve in Iris") : t("ローカルで承認", "Approve locally")}</button>}
    </footer>
  </Dialog>;
}

export function PublishDialog({ target, run, enabled, close, publish }: {
  target: PublishRequest; run: ReviewRun; enabled: boolean; close(): void; publish(): void;
}) {
  const { t } = useLocale();
  const [confirmed, setConfirmed] = useState(false);
  const last = run.checks.at(-1);
  return <Dialog title={t("Draft PR を作成", "Create draft PR")} close={close}>
    <div className="publish-review">
      <div className="publish-target"><GitBranch /><strong>{target.repo}</strong><code>{target.branch}</code></div>
      <p>{t("あなたの GitHub アカウントで新しい公開ブランチを作り、この変更を Draft PR として提出します。",
        "Your GitHub account will push a new public branch and open a draft PR with these changes.")}</p>
      <div className="publish-change">
        <code>{run.repository?.path}</code>
        <code>{short(target.baseSha)} → {short(target.headSha)}</code>
      </div>
      {last && <div className="publish-checks"><CircleCheck />{last.passed}/{last.tests} · {flowersChecks(t, last.tests)}</div>}
      <dl className="publish-head"><dt>{t("新規ブランチ", "New branch")}</dt><dd>{target.head}</dd></dl>
      <details><summary>{t("SHA と検査 ID をすべて表示", "Show full SHAs and check ID")}</summary>
        <dl><dt>{t("ベース SHA", "Base SHA")}</dt><dd>{target.baseSha}</dd>
          <dt>{t("修正 SHA", "Head SHA")}</dt><dd>{target.headSha}</dd>
          <dt>{t("検査 ID", "Check ID")}</dt><dd>{target.ciRunId}</dd></dl>
      </details>
      <p>{t("Draft PR の作成に失敗してもブランチは残る場合があります。GitHub Actions が起動する可能性があります。",
        "The branch may remain if the PR fails. This action may trigger GitHub Actions.")}</p>
      <label><input type="checkbox" checked={confirmed} disabled={!enabled} onChange={e => setConfirmed(e.target.checked)} />
        {t("差分と提出先を確認し、この変更の公開を承認します。", "I reviewed the diff and target and approve publishing this change.")}</label>
      {!enabled && <p role="alert">{t("最新の状態を確認できません。閉じて差分を確認してください。",
        "The latest state could not be verified. Close this dialog and review the diff.")}</p>}
      <footer><button className="secondary" onClick={close}>{t("キャンセル", "Cancel")}</button>
        <button className="primary" disabled={!enabled || !confirmed} onClick={publish}><GitPullRequestDraft />
          {t("プッシュして Draft PR を作成", "Push and create draft PR")}</button>
      </footer>
    </div>
  </Dialog>;
}
