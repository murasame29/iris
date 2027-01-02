import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Check, ChevronDown, ChevronRight, CircleCheck, CircleX, ClipboardCheck, Copy, Download,
  ExternalLink, FileCode2, GitCommitHorizontal, GitCompareArrows, GitPullRequestDraft, History, ListChecks,
  LoaderCircle, Maximize2, Minimize2, Square, Target, TriangleAlert, X,
} from "lucide-react";
import type { ReviewRun } from "../../poc/web/types.ts";
import { useLocale } from "./locale.tsx";

export const harnesses = { "codex-acp": "Codex ACP", "kiro-cli": "Kiro CLI", "kiro-crew": "Kiro Crew", ollama: "Ollama" };
export const short = (id: string) => id.slice(0, 7);

type Translate = ReturnType<typeof useLocale>["t"];

export function flowersNotice(t: Translate) {
  return t("管理端末からモデルを呼び出します。flowers の Agent Sandbox でファイルに修正を適用し、別の Sandbox で検査します。GitHub とモデルの認証情報は Sandbox に渡しません。",
    "The management host calls the model. One Agent Sandbox on flowers applies the edit and another checks it. Neither receives GitHub or model credentials.");
}

// Counts come from each check, since the original and edited files may qualify for different checks.
export function flowersChecks(t: Translate, count: number) {
  if (count === 4) return t("静的検査 2 件と加算試験 2 件", "2 static checks and 2 addition tests");
  if (count === 2) return t("静的検査 2 件のみ", "2 static checks only");
  return t("検査 " + count + " 件", count + " checks");
}

export function Status({ run }: { run: ReviewRun }) {
  const { t } = useLocale();
  const Icon = { succeeded: CircleCheck, running: LoaderCircle, failed: CircleX, cancelled: Square }[run.state];
  const text = {
    succeeded: run.approved ? t("承認済み", "Approved") :
      run.runtime === "flowers" && run.checks.at(-1)?.tests === 4 ? t("検査成功", "Checks passed") :
      run.repository ? t("静的検査成功", "Static checks passed") : t("CI 成功", "CI passed"),
    failed: run.failure === "incomplete" ? t("目標未達", "Goal not met") : t("失敗", "Failed"),
    cancelled: t("停止済み", "Stopped"), running: t("実行中", "Running"),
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

function GoalProgress({ run }: { run: ReviewRun }) {
  const { t } = useLocale();
  const goal = run.goal;
  if (!goal || run.harness !== "kiro-cli") return null;
  const { summary, turn, limit, remaining, criteria } = goal;
  const stage = run.failure === "incomplete" ? "incomplete"
    : goal.stage !== "met" || run.state === "succeeded" ? goal.stage
    : run.state === "running" ? "checking" : "incomplete";
  const label = {
    planning: t("完了条件を整理中", "Planning"),
    editing: t("ファイルを編集中", "Editing"),
    verifying: t("完了条件を確認中", "Verifying"),
    checking: t("Kiro 確認済み・検査中", "Kiro verified · checks pending"),
    met: t("目標達成", "Goal met"),
    incomplete: t("目標未達", "Goal not met"),
  }[stage];
  const terminal = stage === "met" || stage === "incomplete";
  return <section className="goal-progress" aria-label={t("目標の進捗", "Goal progress")}>
    <div className="goal-line" role="status">
      <Target />{!terminal && <strong>{t("目標", "Goal")}</strong>}
      {(terminal || run.state === "running") && <span className={stage === "met" ? "plus" : stage === "incomplete" ? "minus" : ""}>{label}</span>}
      <small>{t("モデル呼び出し " + turn + "/" + limit + " 回", turn + "/" + limit + " model calls")}</small>
    </div>
    {typeof summary === "string" && summary && <bdi dir="auto">{summary}</bdi>}
    {remaining !== undefined && <small className="goal-remaining">{t("英訳の要確認箇所 " + remaining + " 行",
      remaining === 1 ? "1 line needs review" : remaining + " lines need review")}</small>}
    {!!criteria?.length && <details>
      <summary>{t("完了条件", "Acceptance criteria")} ({criteria.length})<ChevronDown /></summary>
      <ul>{criteria.map((item, i) => <li key={i}><bdi dir="auto">{item}</bdi></li>)}</ul>
    </details>}
  </section>;
}

function LiveMessage({ run }: { run: ReviewRun }) {
  const { t } = useLocale();
  const model = harnesses[run.harness];
  const flowers = run.runtime === "flowers";
  if (run.state === "running") {
    switch (run.phase) {
      case "fetch": return t("GitHub の権限と編集対象を確認中…", "Checking GitHub access and the selected file…");
      case "model":
        if (run.goal?.stage === "planning") return t("Kiro が依頼内容から完了条件を整理しています…",
          "Kiro is identifying the acceptance criteria…");
        if (run.goal?.stage === "verifying") return t("Kiro が修正案を完了条件と照合しています…",
          "Kiro is checking the proposed edit against the criteria…");
        if (run.goal?.stage === "editing") return t("Kiro が目標に沿ってファイルを編集しています…",
          "Kiro is editing the file to meet the goal…");
        return flowers ? t(model + " の提案を flowers で処理中…", "Processing the " + model + " edit on flowers…") :
        t(model + " で編集中…", "Editing with " + model + "…");
      case "check": return flowers ? t("flowers の Sandbox で検査中…", "Checking the file in a Sandbox on flowers…") :
        t("静的検査を実行中…", "Running static checks…");
      case "review": return t("差分を確認中…", "Verifying the diff…");
      default: return t("編集を準備中…", "Preparing the edit…");
    }
  }
  if (run.state === "cancelled") return t("実行を停止しました。", "The run was stopped.");
  if (run.state === "failed") {
    switch (run.failure) {
      case "incomplete": return run.harness === "ollama"
        ? t("英訳の抜けや元の文書構造を確認できませんでした。Kiro CLI では不十分な箇所を再編集できます。",
          "Translation coverage or document structure could not be verified. Kiro CLI can refine incomplete edits.")
        : t("すべての完了条件を満たしたと確認できなかったため、途中の変更は保存していません。",
          "Kiro could not verify all acceptance criteria. No partial changes were saved.");
      case "sensitive": return t("元ファイルまたは修正案に認証情報らしき文字列があり、処理を停止しました。",
        "Stopped because the source or proposed edit may contain credentials.");
      case "access": return t("GitHub の権限またはベース SHA を確認できません。アカウントとブランチを確認してください。",
        "Could not verify GitHub access or the base SHA. Check the account and branch.");
      case "repository": return t("元のファイルを準備できません。リポジトリとファイルの状態を確認してください。",
        "Could not prepare the original file. Check the repository and file.");
      case "model": return t(model + " の編集を完了できません。モデルの設定と依頼内容を確認してください。",
        "Could not complete the edit with " + model + ". Check your model settings and instructions.");
      case "check": return flowers ? t("flowers で検査を完了できなかったか、変更が検査に合格しませんでした。",
        "Checks on flowers could not finish or the edit did not pass.") :
        t("静的検査に合格しませんでした。依頼内容を見直してください。",
        "Static checks did not pass. Review your instructions.");
      case "review": return t("差分を検証できませんでした。この実行は承認できません。",
        "Could not verify the diff. This run cannot be approved.");
      default: return t("編集を完了できませんでした。", "Could not complete the edit.");
    }
  }
  return t("表示できる差分がありません。", "No diff is available.");
}

function Diff({ run }: { run: ReviewRun }) {
  const { t } = useLocale();
  const [open, toggle] = useState(true);
  if (!run.patch) {
    const Icon = run.state === "running" ? LoaderCircle : run.state === "failed" ? TriangleAlert : Square;
    return <div className={"empty " + run.state}><Icon />
      {run.repository ? <LiveMessage run={run} /> :
        run.state === "running" ? t("テスト完了後に差分が表示されます。", "Changes will appear when the tests finish.") :
        run.state === "failed" ? t("Docker と検証用イメージを確認し、再実行してください。", "Check Docker and the fixture images, then run again.") :
          t("実行を停止しました。追加指示を送ると再実行できます。", "Run stopped. Send a follow-up to try again.")}</div>;
  }
  const path = run.repository?.path ?? "add.js";
  // Skip the Git metadata, preserving trailing spaces and empty context lines.
  const patch = run.patch.split("\n");
  const start = patch.findIndex(l => l.startsWith("@@ "));
  const lines = start < 0 ? [] : patch.slice(start);
  const additions = lines.filter(l => l.startsWith("+")).length;
  const deletions = lines.filter(l => l.startsWith("-")).length;
  const download = t("差分をダウンロード", "Download patch");
  let before = 0, after = 0;
  return <section className="diff">
    <div className="filebar">
      <button aria-expanded={open} onClick={() => toggle(!open)}>{open ? <ChevronDown /> : <ChevronRight />}
        {run.repository ? <FileCode2 /> : <b className="js">JS</b>}<strong title={path}>{path}</strong></button>
      <div className="grow" /><code className="plus">+{additions}</code><code className="minus">−{deletions}</code>
      <span className="separator" />
      <CopyButton label={t("差分をコピー", "Copy diff")} value={run.patch} />
      <a className="icon" aria-label={download} title={download} download={"iris-" + short(run.id) + ".patch"}
        href={"data:text/plain;charset=utf-8," + encodeURIComponent(run.patch)}><Download /></a>
    </div>
    {open && <div className={run.repository ? "code real-file" : "code"} tabIndex={0} role="region" aria-label={t(path + " の差分", "Diff for " + path)}>
      {lines.map((l, i) => {
        const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
        if (hunk) {
          before = Number(hunk[1]);
          after = Number(hunk[2]);
          return <div className="hunk" key={i}>{l}</div>;
        }
        if (!l) return null;
        const sign = l[0];
        if (sign === "\\") return <div className="hunk" key={i}>{t("末尾に改行なし", "No newline at end of file")}</div>;
        return <div className={"line " + (sign === "+" ? "added" : sign === "-" ? "removed" : "")} key={i}>
          <span>{sign !== "+" ? before++ : ""}</span><span>{sign !== "-" ? after++ : ""}</span>
          <code>{sign}</code><pre>{run.repository ? l.slice(1) : syntax(l.slice(1))}</pre></div>;
      })}
    </div>}
  </section>;
}

function Checks({ run, compact = false }: { run: ReviewRun; compact?: boolean }) {
  const { t } = useLocale();
  const names = [t("修正前のテスト", "Baseline tests"), t("修正後のテスト", "Tests after fix"), t("再修正後のテスト", "Tests after retry")];
  const last = run.checks.at(-1);
  const flowers = run.runtime === "flowers";
  return <section className="checks">
    <div className="sectionbar"><h3>{flowers ? t("flowers の検査結果", "Checks on flowers") :
      run.repository ? t("静的検査", "Static checks") : t("テスト結果", "Test results")}</h3>
      {last && <span>{flowers && (last.attempt === 0 ? t("編集前 · ", "Before · ") : t("編集後 · ", "After · "))}
        {last.passed}/{last.tests} {t("件成功", "passed")}</span>}</div>
    {flowers ? <p className="subtle check-note">{t("編集後の検査には、編集用とは別の Agent Sandbox を使います。",
      "The edited file is checked in a separate Agent Sandbox.")}</p> :
      run.repository && <p className="subtle check-note">{t("リポジトリのコードやテストは実行していません。",
      "No repository code or tests were run.")}</p>}
    {!last && <p className="subtle">{t("まだ結果はありません。", "No results yet.")}</p>}
    {run.checks.map(c => <details key={c.runId} open={!compact}>
      <summary>{c.success ? <CircleCheck className="plus" /> : <CircleX className="minus" />}
        <span className="grow">{run.repository ? c.attempt === 0 ? t("編集前", "Original file") :
          t("編集後", "Edited file") : names[c.attempt]}
          {flowers && <small>{flowersChecks(t, c.tests)}</small>}</span>
        <code>{short(c.sha)}</code>
        <span className={c.success ? "plus" : "minus"}>{c.passed}/{c.tests}</span>
        <ChevronDown /></summary>
      <dl><dt>{run.repository ? t("検査 ID", "Check ID") : t("CI 実行 ID", "CI run ID")}</dt><dd>{c.runId}</dd>
        <dt>{t("コミット SHA", "Commit SHA")}</dt><dd>{c.sha}</dd>
        <dt>{t("成功", "Passed")}</dt><dd>{c.passed}</dd>
        <dt>{t("失敗", "Failed")}</dt><dd>{c.tests - c.passed}</dd></dl>
    </details>)}
  </section>;
}

export type Tab = "changes" | "checks" | "history";

export function Review({ run, history, select, tab, change, expand, expanded, approve, enabled, publish }: {
  run: ReviewRun; history: ReviewRun[]; select(id: string): void;
  tab: Tab; change(t: Tab): void; expand(): void; expanded: boolean; approve(): void; enabled: boolean; publish?(): void;
}) {
  const { t, when } = useLocale();
  const last = run.checks.at(-1);
  const verified = !run.repository || !!(run.patch && last?.success && last.sha === run.headSha && last.tests > 0
    && last.passed === last.tests && run.headSha !== run.baseSha);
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
    {run.publication && run.repository ? <PublicationResult run={run} /> : <div className="review-action">
      <Status run={run} />
      <div className="grow" />
      {publish && verified && <button className="secondary" disabled={!enabled} onClick={publish}>
        <GitPullRequestDraft />{t("GitHub に提出…", "Publish to GitHub…")}</button>}
      {run.state === "succeeded" && <button className={run.approved ? "secondary" : "primary"}
        disabled={!enabled || !verified} onClick={approve}>{run.approved ? <ClipboardCheck /> : <GitPullRequestDraft />}
        {run.approved ? t("承認内容を表示", "View approval") :
          run.repository ? t("変更を確認", "Review changes") : t("Draft PR を確認", "Review draft PR")}</button>}
      {run.state !== "succeeded" && <span className="subtle">{run.failure === "incomplete" ?
        t("完了条件を満たすまで承認できません", "Approval requires meeting all criteria") : run.runtime === "flowers" ?
        t("承認には編集後の検査の成功が必要です", "Approval requires passing checks on the edit") : run.repository ?
        t("承認には静的検査の成功が必要です", "Approval requires passing static checks") :
        t("承認にはテストの成功が必要です", "Approval requires passing CI")}</span>}
    </div>}
  </section>;
}

function PublicationResult({ run }: { run: ReviewRun }) {
  const { t } = useLocale();
  const outcome = run.publication!;
  const repo = run.repository!.name;
  const url = "https://github.com/" + repo;
  if (outcome.status === "created") return <div role="status" className="publication-result created">
    <span className="plus"><CircleCheck />{t("GitHub に提出しました", "Published to GitHub")}</span>
    <a className="secondary" href={url + "/pull/" + outcome.number} rel="noreferrer noopener" target="_blank">
      Draft PR #{outcome.number}<ExternalLink /></a>
  </div>;
  const message = {
    pending: t("提出結果を確認中です。結果が届かない場合は GitHub で確認してください。",
      "Waiting for confirmation. Check GitHub if the result is delayed."),
    denied: t("権限または変更内容を確認できず、提出を中止しました。", "Publication stopped because access or the revision could not be verified."),
    cancelled: t("送信前に提出を中止しました。", "Publication was cancelled before sending."),
    branch_exists: t("同名のブランチが存在するため、変更せずに停止しました。", "This branch already exists. It was left unchanged."),
    branch_only: t("ブランチを作成しました。Draft PR は未作成です。", "Branch created. No draft PR was requested."),
    branch_unknown: t("ブランチの作成を確認できません。GitHub で確認してください。", "Branch creation is unconfirmed. Check GitHub."),
    draft_unknown: t("Draft PR の作成を確認できません。GitHub で確認してください。", "Draft PR creation is unconfirmed. Check GitHub."),
  }[outcome.status];
  return <div role="status" className="publication-result">
    <span><TriangleAlert />{message}</span>
    {"head" in outcome && <div className="publication-ref">
      <code>{outcome.head}</code><CopyButton label={t("ブランチ名をコピー", "Copy branch name")} value={outcome.head} />
    </div>}
  </div>;
}

export function Conversation({ run, first, latest, inspect }: {
  run: ReviewRun; first: boolean; latest: boolean; inspect(tab: Tab): void;
}) {
  const { t, instruction, when } = useLocale();
  const last = run.checks.at(-1);
  const steps: ReactNode[] = [];
  const repo = run.repository;
  const flowers = run.runtime === "flowers";
  for (const c of run.checks) {
    if (repo) {
      if (run.patch && c.sha === run.headSha) steps.push(<button onClick={() => inspect("changes")}>
        <FileCode2 />{t("編集内容を確認", "Review edit")}<code>{short(run.baseSha)} → {short(c.sha)}</code>
      </button>);
      steps.push(<button onClick={() => inspect("checks")}>
        {c.success ? <CircleCheck className="plus" /> : <CircleX className="minus" />}
        {c.attempt === 0 ? t("編集前の検査", "Original file checks") :
          flowers ? t("編集後の検査", "Edited file checks") : t("編集後の静的検査", "Edited file checks")}
        <span>{c.passed}/{c.tests} {t("件成功", "passed")}</span>
      </button>);
      continue;
    }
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
      <header><img width="23" src="/assets/iris.svg" alt="" /><strong>Iris</strong><span>{harnesses[run.harness]}{flowers && " · flowers · Agent Sandbox"}</span></header>
      {repo ? <p>
        {run.continuedFrom ? t("前回の変更に追加", "Continuing from the last edit") :
          first ? t("編集対象", "Editing target") : t("元の SHA から再実行", "Restarting from the original SHA")}
        {" · "}<code className="target-path">{repo.path}</code>{" "}
        <code title={run.continuedFrom ?? run.baseSha}>{short(run.continuedFrom ?? run.baseSha)}</code>
      </p> : <p>{t("隔離環境で ", "Testing ")}<code>add.js</code>
        {t(" の不具合を再現します。", " in isolation to reproduce the bug.")}</p>}
      {repo && <GoalProgress run={run} />}
      <ol>{steps.map((step, i) => <li key={i}>{step}</li>)}
        {run.state === "running" && !(run.goal && run.phase === "model") && <li><span role="status"><LoaderCircle className="spin" />
          {repo ? <LiveMessage run={run} /> : t("検証中…", "Running tests…")}</span></li>}
      </ol>
      {run.state === "succeeded" && last ? <>
        {flowers ? <p>{t("編集後の検査はすべて成功しました。実施したのは" + flowersChecks(t, last.tests) + "です。差分を確認してください。",
          "All checks passed on the edited file (" + flowersChecks(t, last.tests) + "). Review the diff before using it.")}</p> :
          repo ? <p>{t(harnesses[run.harness] + " の変更が静的検査に合格しました。テストは実行していません。差分を確認してください。",
          "The edit from " + harnesses[run.harness] + " passed static checks. Tests were not run. Review the diff before using it.")}</p> :
        <p>{t("加算関数が引き算をしていたため、", "The function was subtracting. I changed ")}
          <code>a - b</code>{t(" を ", " to ")}<code>a + b</code>
          {t(" に変更しました。テストは " + last.tests + " 件すべて成功しました。", last.tests === 2 ? ". Both tests passed." : ". All " + last.tests + " tests passed.")}</p>}
        {run.archived ? null : run.readOnly ? <p className="subtle">{t("書き込み権限がないため、承認できません。差分の確認と下書きのコピーは可能です。",
          "Without write access you can review the diff and copy the draft, but cannot approve it.")}</p> :
          !latest && !run.approved && <p className="subtle">{t("承認できるのは最新の実行だけです。", "Only the latest run can be approved.")}</p>}
        {run.approved && <p className="plus"><ClipboardCheck />{run.persistent ?
          t("承認記録を flowers に保存しました。", "Approval recorded on flowers.") : t("ローカルで承認しました。", "Approved locally.")}</p>}
      </> : repo && run.state !== "running" ? <p><LiveMessage run={run} /></p> :
        run.state === "failed" ? <p>{t("検証を完了できませんでした。Docker の状態を確認してください。",
        "The run failed. Check that Docker is running and both images are available.")}</p> :
        run.state === "cancelled" ? <p><X />{t("実行を停止しました。", "The run was stopped.")}</p> : null}
    </article>
  </div>;
}
