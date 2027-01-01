import { useEffect, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  ArrowUp, Box, Check, ChevronDown, CircleCheck, CircleHelp, Clock3, Cpu, GitBranch, GitCommitHorizontal,
  GitPullRequestDraft, Laptop, Menu, Plus, RotateCcw, Square, Terminal, X,
} from "lucide-react";
import type { ReviewRun, Start } from "../../poc/web/types.ts";
import { CopyButton, harnesses, Review, short, Status, Timeline, when } from "./review.tsx";
import "@fontsource-variable/noto-sans-jp";
import "./style.css";

function Dialog({ title, close, children }: { title: string; close(): void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog onCancel={close} ref={ref} aria-labelledby="dialog-title">
    <header><h2 id="dialog-title">{title}</h2><button className="icon" aria-label="閉じる" onClick={close}><X /></button></header>
    {children}
  </dialog>;
}

function Choice({ value, onChange }: { value: Start["harness"]; onChange(v: Start["harness"]): void }) {
  return <label className="choice"><Terminal /><select value={value} aria-label="ハーネス"
    onChange={e => onChange(e.target.value as Start["harness"])}>
    {Object.entries(harnesses).map(([key, name]) => <option value={key} key={key}>{name}</option>)}
  </select><ChevronDown /></label>;
}

function Composer({ create, busy, submit, initial }: {
  create?: boolean; busy: boolean; submit(data: Start): Promise<boolean>; initial: Start["harness"];
}) {
  const [harness, choose] = useState(initial);
  const [retry, setRetry] = useState(false);
  const [text, setText] = useState(create ? "加算関数の不具合を修正" : "");
  return <form onSubmit={async e => {
    e.preventDefault();
    if (!text.trim() || busy) return;
    if (await submit({ instruction: text.trim(), harness, scenario: retry ? "retry" : "direct" })) setText("");
  }}>
    {create && <p>固定課題の add.js を修正します。入力は依頼の記録に使い、モデルには送信しません。</p>}
    <div className="composer">
      <textarea aria-label={create ? "依頼内容" : "追加指示"} placeholder="追加の指示を入力して再実行…" rows={create ? 3 : 2}
        maxLength={1000} value={text} onChange={e => setText(e.target.value)}
        onKeyDown={e => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.form?.requestSubmit();
        }} />
      <div className="controls">
        <Choice value={harness} onChange={choose} />
        <button className="retry" type="button" aria-pressed={retry} onClick={() => setRetry(!retry)}
          title="一度誤った修正を入れてから再修正します"><RotateCcw />再修正あり{retry && <Check />}</button>
        <div className="grow" />
        <button className="primary send" aria-label={create ? "タスクを開始" : "再実行"} disabled={busy || !text.trim()}>
          {create && "開始"}<ArrowUp /></button>
      </div>
    </div>
    {!create && <small className="hint">固定課題を元の SHA から再実行します。入力は実行記録にのみ保存されます。</small>}
  </form>;
}

const endpoint = "/api/runs";
function App() {
  const [runs, setRuns] = useState<ReviewRun[]>([]);
  const [selected, select] = useState("");
  const [error, setError] = useState("");
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState(false);
  const [dialog, setDialog] = useState<"new" | "approval" | "help" | undefined>();
  const request = useRef(0);
  const tasks = runs.filter((r, i) => runs.findIndex(t => t.taskId === r.taskId) === i);
  const run = runs.find(r => r.id === selected) ?? runs[0];
  const history = runs.filter(r => r.taskId === run?.taskId);
  const latest = history[0]?.id === run?.id;
  const blocked = busy || offline || runs.some(r => r.state === "running") || runs.length >= 20;
  const last = run?.checks.at(-1);
  const close = () => { setDialog(undefined); setError(""); };
  const openNew = () => { setMenu(false); setError(""); setDialog("new"); };
  function choose(id: string) { select(id); setMenu(false); setError(""); }
  async function refresh() {
    const ticket = ++request.current;
    try {
      const res = await fetch(endpoint, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw Error();
      const list: ReviewRun[] = await res.json();
      if (ticket === request.current) {
        setRuns(list);
        // Keep an open review pinned if another tab starts a new Task.
        select(previous => previous || list[0]?.id || "");
        setOffline(false);
      }
    } catch { if (ticket === request.current) setOffline(true); }
  }
  const working = runs.some(r => r.state === "running");
  useEffect(() => {
    let active = true;
    let timer: number;
    async function loop() {
      await refresh();
      if (active) timer = window.setTimeout(loop, working || !runs.length ? 550 : 4000);
    }
    void loop();
    return () => { active = false; clearTimeout(timer); };
  }, [working, runs.length]);
  async function send(path: string, body: object) {
    if (busy) return false;
    setBusy(true);
    setError("");
    try {
      const response = await fetch(endpoint + path, { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      if (!response.ok) throw Error();
      if (response.status === 201) choose((await response.json()).id);
      close();
      return true;
    } catch {
      setError("操作を完了できませんでした。最新の実行状態を確認してください。");
      return false;
    } finally { await refresh(); setBusy(false); }
  }
  const alert = offline ? "ローカルサーバーに接続できません。起動を確認して再読み込みしてください。" : error;
  const markdown = run && last ? "## " + run.title + "\n\nadd.js で減算していた処理を加算に修正しました。\n\n"
    + "- 変更先  iris-lab/add · main\n- 修正 SHA  " + run.headSha + "\n- CI  " + last.runId
    + " (" + last.passed + "/" + last.tests + " 件成功)\n" : "";
  return <div className="layout">
    {menu && <button aria-label="ナビゲーションを閉じる" className="scrim" onClick={() => setMenu(false)} />}
    <nav className={menu ? "show" : ""}>
      <div className="logo"><img src="/assets/iris.svg" width="31" alt="" />Iris</div>
      <button className="new" onClick={openNew} disabled={blocked}><Plus />新しいタスク</button>
      <div className="navtitle">タスク<span>{tasks.length}</span></div>
      <div className="tasks">{tasks.map(item => <button key={item.taskId} aria-current={item.taskId === run.taskId}
        onClick={() => choose(item.id)}>
        <i className={item.state} /><div><strong>{item.title}</strong><small>{harnesses[item.harness]} · {when(item.startedAt)}</small></div>
      </button>)}</div>
      <button className="about" onClick={() => { setMenu(false); setDialog("help"); }}>
        <Laptop /><div>ローカル検証<small>固定課題 · モデル未接続</small></div><CircleHelp /></button>
    </nav>
    <main>
      <div className="top">
        <button className="mobile icon" aria-label="タスク一覧" onClick={() => setMenu(true)}><Menu /></button>
        <Box />iris-lab <span>/</span> <strong>add</strong>
        <code className="branch"><GitBranch />main</code><div className="grow" />
        <button className="mode" onClick={() => setDialog("help")}><Cpu /> 固定課題 <CircleHelp /></button>
      </div>
      <div className="page">
        {alert && !dialog && <p role="alert">{alert}</p>}
        {runs.length >= 20 && <p role="alert">実行上限の 20 件に達しました。新しい検証にはサーバーを再起動してください。</p>}
        {!run ? <div className="empty"><p>ローカル検証の準備中です。</p>
          <button className="secondary" disabled={blocked} onClick={openNew}>新しいタスク</button></div> : <>
          <header className="summary">
            <div>
              <div className="heading"><h1>{run.title}</h1><Status run={run} /></div>
              <div className="meta"><span><Terminal />{harnesses[run.harness]}</span><b>·</b>
                <span><Clock3 />{when(run.startedAt)}</span><b>·</b>
                <span><GitCommitHorizontal /><code>{short(run.baseSha)}{run.headSha && " → " + short(run.headSha)}</code></span>
              </div>
            </div>
            {run.state === "running" && <button className="secondary" disabled={busy}
              onClick={() => send("/" + run.id + "/cancel", {})}><Square />停止</button>}
            {run.state === "succeeded" && <button className={run.approved ? "secondary" : "primary"}
              disabled={!latest && !run.approved} onClick={() => setDialog("approval")}><GitPullRequestDraft />
              {run.approved ? "承認内容を表示" : "Draft PR を確認"}</button>}
          </header>
          <div className="workspace">
            <div className="content">
              <Review run={run} history={history} select={choose} key={run.id} />
              <section className="follow"><h2>追加指示</h2>
                <Composer key={run.id} initial={run.harness} busy={blocked}
                  submit={input => send("", { ...input, taskId: run.taskId })} /></section>
            </div>
            <Timeline run={run} latest={latest} />
          </div>
        </>}
      </div>
    </main>
    {dialog === "new" && <Dialog title="新しいタスク" close={close}>
      <Composer create initial="codex-acp" busy={blocked} submit={input => send("", input)} />
      {alert && <p role="alert">{alert}</p>}
    </Dialog>}
    {dialog === "help" && <Dialog title="ローカル検証について" close={close}>
      <p>add.js の加算バグを直す固定課題です。3 種のハーネスは同じ固定の修正案を返します。モデルや GitHub には接続しません。</p>
      <p>「再修正あり」を選ぶと、最初の修正でテストに失敗し、次の修正で成功します。実際の Git 差分と通信を遮断した Docker のテスト結果を確認できます。</p>
      <p>1 回の起動で最大 20 件を実行できます。サーバーを終了すると記録は消えます。</p>
    </Dialog>}
    {dialog === "approval" && run && last && <Dialog title="Draft PR の確認" close={close}>
      <div className="draft"><strong>{run.title}</strong><p>add.js で減算していた処理を加算に修正しました。</p>
        <code><GitBranch />iris-lab/add · main</code><code><GitCommitHorizontal />{short(run.baseSha)} → {short(run.headSha!)}</code>
        <code className="plus"><CircleCheck />{last.passed}/{last.tests} 件成功 · CI {short(last.runId)}</code>
        <details><summary>SHA と CI ID をすべて表示</summary>
          <dl><dt>ベース SHA</dt><dd>{run.baseSha}</dd><dt>修正 SHA</dt><dd>{run.headSha}</dd>
            <dt>CI 実行 ID</dt><dd>{last.runId}</dd></dl>
        </details>
      </div>
      <p>承認はこの端末の検証用です。GitHub に PR は作成されません。</p>
      {alert && <p role="alert">{alert}</p>}
      <footer><CopyButton label="下書きをコピー" value={markdown} /><div className="grow" />
        {run.approved ? <span className="plus"><CircleCheck />承認済み</span> :
          <button className="primary" disabled={busy || !latest || offline}
            onClick={() => send("/" + run.id + "/approve", { headSha: run.headSha, ciRunId: last.runId })}>
            <Check />ローカルで承認</button>}</footer>
    </Dialog>}
  </div>;
}
createRoot(document.getElementById("root")!).render(<App />);
