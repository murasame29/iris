import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Box, ChevronDown, CircleHelp, GitBranch, Languages, Laptop, Menu, Moon, PanelLeft, Plus, Search, Square, Sun, X,
} from "lucide-react";
import type { Config, PublishRequest, ReviewRun } from "../../poc/web/types.ts";
import { LocaleProvider, useLocale, type Locale } from "./locale.tsx";
import { LiveComposer, LiveHelp } from "./live.tsx";
import { Approval, Composer, Dialog, PublishDialog } from "./forms.tsx";
import { Conversation, harnesses, Review, type Tab } from "./review.tsx";
import "@fontsource-variable/geist";
import "@fontsource-variable/jetbrains-mono";
import "@fontsource-variable/noto-sans-jp";
import "./style.css";
import "./live.css";

const endpoint = "/api/runs";
const tabHeader = "X-Iris-Session";
const tabStorage = "iris.session";
let tabKey = "";
function tabHeaders(): Record<string, string> {
  return tabKey ? { [tabHeader]: tabKey } : {};
}
function rememberTab(value: string) {
  tabKey = value;
  try {
    if (value) sessionStorage.setItem(tabStorage, value);
    else sessionStorage.removeItem(tabStorage);
  } catch { /* With storage disabled the key lives only until reload. */ }
}

async function initialize(): Promise<Config> {
  const hash = window.location.hash;
  if (hash.startsWith("#session=")) {
    window.history.replaceState(null, "", location.pathname + location.search);
    const token = /^#session=([a-f0-9]{64})$/i.exec(hash)?.[1];
    if (!token) throw Error();
    const session = await fetch("/api/session", { method: "POST", redirect: "error", credentials: "same-origin",
      headers: { Authorization: "Bearer " + token }, signal: AbortSignal.timeout(30000) });
    const key = session.headers.get(tabHeader);
    if (session.status !== 204 || !key || !/^[a-f0-9]{64}$/.test(key)) throw Error();
    rememberTab(key);
  } else {
    try {
      const saved = sessionStorage.getItem(tabStorage);
      if (saved && /^[a-f0-9]{64}$/.test(saved)) tabKey = saved;
    } catch { /* A fixture session can still start without storage. */ }
  }
  const res = await fetch("/api/config", { headers: tabHeaders(), cache: "no-store", redirect: "error",
    signal: AbortSignal.timeout(30000) });
  if (res.status === 401 || res.status === 403) rememberTab("");
  if (!res.ok) throw Error();
  const config: Config = await res.json();
  if (config.mode !== "github" && config.mode !== "fixture") throw Error();
  if (config.mode === "fixture") rememberTab("");
  else if (!tabKey) throw Error();
  return config;
}

// Exchange the URL fragment before rendering any controls or requesting Run data.
const connection = initialize().catch(() => null);
function Launch() {
  const { t } = useLocale();
  const [config, setConfig] = useState<Config | null>();
  useEffect(() => { void connection.then(setConfig); }, []);
  if (config) return <App config={config} expired={() => { rememberTab(""); setConfig(null); }} />;
  return <main className="empty">{config === null ?
    <p role="alert">{t("セッションを確認できません。サーバー起動時に表示された URL を開き直してください。使用済みの場合はサーバーを再起動してください。",
      "Cannot verify this session. Reopen the URL shown when the server started. If it has already been used, restart the server.")}</p> :
    <p role="status">{t("セッションを確認中…", "Checking session…")}</p>}</main>;
}

function App({ config, expired }: { config: Config; expired(): void }) {
  const live = config.mode === "github" ? config : undefined;
  const flowers = live?.runtime === "flowers";
  const RuntimeIcon = flowers ? Box : Laptop;
  const [repoId, setRepoId] = useState(live?.repositories[0]?.id);
  const [loaded, setLoaded] = useState(false);
  const { t, title, locale, setLocale } = useLocale();
  const [theme, setTheme] = useState(() => {
    try { return localStorage.getItem("iris.theme") === "light" ? "light" : "dark"; }
    catch { return "dark"; }
  });
  const [narrow, setNarrow] = useState(() => window.innerWidth < 1040);
  const [collapsed, collapse] = useState(false);
  const [expanded, expand] = useState(false);
  const [tab, change] = useState<Tab>("changes");
  const [search, filter] = useState("");
  const find = useRef<HTMLInputElement>(null);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem("iris.theme", theme); } catch { /* The theme still applies in this tab. */ }
  }, [theme]);
  useEffect(() => {
    const responsive = window.matchMedia("(max-width: 1039px)");
    function resize() {
      setNarrow(responsive.matches);
      setMenu(false);
      expand(false);
    }
    function shortcut(e: KeyboardEvent) {
      if (document.querySelector("dialog[open]")) return;
      if (e.key === "Escape") { setMenu(false); expand(false); }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (responsive.matches) setMenu(true);
        else collapse(false);
        requestAnimationFrame(() => find.current?.focus());
      }
    }
    responsive.addEventListener("change", resize);
    window.addEventListener("keydown", shortcut);
    return () => {
      responsive.removeEventListener("change", resize);
      window.removeEventListener("keydown", shortcut);
    };
  }, []);
  const [runs, setRuns] = useState<ReviewRun[]>([]);
  const [selected, select] = useState("");
  const [error, setError] = useState<boolean | "sensitive">(false);
  const [confirmation, confirm] = useState<{ id: string; target: PublishRequest }>();
  const submitted = useRef(new Set<string>());
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState(false);
  const [dialog, setDialog] = useState<"new" | "approval" | "help" | undefined>();
  const request = useRef(0);
  const tasks = runs.filter((r, i) => runs.findIndex(t => t.taskId === r.taskId) === i);
  const current = runs.find(r => r.id === selected) ?? runs[0];
  // A lost HTTP reply is never a reason to re-enable a write while the list is stale.
  const run = current?.publishHead && !current.publication && submitted.current.has(current.id)
    ? { ...current, publication: { status: "pending" as const, head: current.publishHead } } : current;
  const repo = run?.repository ?? live?.repositories.find(r => r.id === repoId);
  const [owner, project] = (repo?.name ?? (live ? "GitHub/" : "iris-lab/add")).split("/");
  const history = runs.filter(r => r.taskId === run?.taskId);
  const latest = history[0]?.id === run?.id;
  const full = runs.filter(r => !r.archived).length >= 20;
  const blocked = !loaded || busy || offline || runs.some(r => r.state === "running") || full;
  const last = run?.checks.at(-1);
  const close = () => { setDialog(undefined); setError(false); };
  const openNew = () => {
    filter(""); setMenu(false); setError(false);
    if (live && !run) requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".live-start textarea")?.focus());
    else setDialog("new");
  };
  function choose(id: string) {
    select(id); setMenu(false); setError(false); change("changes"); expand(false);
    if (window.innerWidth <= 765) window.scrollTo({ top: 0 });
  }
  async function refresh() {
    const ticket = ++request.current;
    try {
      const res = await fetch(endpoint, { headers: tabHeaders(), cache: "no-store", redirect: "error",
        signal: AbortSignal.timeout(live ? 30000 : 8000) });
      if (res.status === 401 || res.status === 403) return expired();
      if (!res.ok) throw Error();
      const list: ReviewRun[] = await res.json();
      if (ticket === request.current) {
        setRuns(list);
        setLoaded(true);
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
    const delay = live ? (working ? 1500 : 60000) : (working || !runs.length ? 550 : 4000);
    async function loop() {
      await refresh();
      if (active) timer = window.setTimeout(loop, delay);
    }
    // A successful POST already refreshes the list. Avoid rechecking GitHub twice.
    if (live && loaded) timer = window.setTimeout(loop, delay);
    else void loop();
    return () => { active = false; clearTimeout(timer); };
  }, [working, runs.length, live, loaded]);
  const pendingStart = useRef<{ payload: string; key: string } | undefined>(undefined);
  async function send(path: string, body: object) {
    if (busy) return false;
    setBusy(true);
    setError(false);
    try {
      const payload = JSON.stringify(body);
      const headers = { ...tabHeaders(), "content-type": "application/json" } as Record<string, string>;
      if (live && !path) {
        // Preserve this key across an ambiguous network failure. A confirmed new submission gets a fresh key.
        if (pendingStart.current?.payload !== payload) pendingStart.current = { payload, key: crypto.randomUUID() };
        headers["Idempotency-Key"] = pendingStart.current.key;
      }
      const response = await fetch(endpoint + path, { method: "POST", redirect: "error", headers, body: payload });
      if (response.status === 401 || response.status === 403) { expired(); return false; }
      if (response.status === 422 && live) { setError("sensitive"); return false; }
      if (!response.ok) throw Error();
      if (response.status === 201) {
        choose((await response.json()).id);
        pendingStart.current = undefined;
      }
      close();
      return true;
    } catch {
      if (!path.endsWith("/publish")) setError(true);
      return false;
    } finally { await refresh(); setBusy(false); }
  }
  const alert = offline ? t("ローカルサーバーに接続できません。起動を確認して再読み込みしてください。",
    "Cannot reach the local server. Check that it is running and reload.") : error === "sensitive" ?
    t("認証情報らしき文字列があるため、送信を止めました。依頼内容とファイル名を確認してください。",
      "Submission blocked because the instruction or file name may contain credentials.") : error ?
    t("操作を完了できませんでした。最新の実行状態を確認してください。", "Action failed. Check the latest run and try again.") : "";
  const showNav = narrow ? menu : !collapsed;
  const toggle = () => narrow ? setMenu(!menu) : collapse(!collapsed);
  const toggleName = narrow ? t("タスク一覧", "Task list") :
    showNav ? t("サイドバーを閉じる", "Hide sidebar") : t("サイドバーを開く", "Show sidebar");
  const themeName = theme === "dark" ? t("ライトモードに切り替え", "Switch to light mode") : t("ダークモードに切り替え", "Switch to dark mode");
  const shown = tasks.filter(r => title(r).toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));
  const canApprove = !busy && latest && !offline && !run?.readOnly && !run?.publication;
  const candidate: PublishRequest | undefined = live?.allowDraftPR && live.persistent && flowers && run?.repository
    && !run.archived && !run.readOnly && !run.approved && !run.publication && latest && run.publishHead
    && run.state === "succeeded" && run.headSha && run.patch && last?.success && last.sha === run.headSha
    && last.tests > 0 && last.tests === last.passed ? {
      action: "publish-draft", repoId: run.repository.id, repo: run.repository.name, branch: run.repository.branch,
      baseSha: run.baseSha, headSha: run.headSha, ciRunId: last.runId, head: run.publishHead,
    } : undefined;
  const canPublish = !!candidate && canApprove && !working && !!confirmation && confirmation.id === run.id
    && JSON.stringify(candidate) === JSON.stringify(confirmation.target);
  function publish() {
    if (!canPublish || !confirmation || submitted.current.has(confirmation.id)) return;
    submitted.current.add(confirmation.id);
    confirm(undefined);
    void send("/" + confirmation.id + "/publish", confirmation.target);
  }
  const inspect = (value: Tab) => {
    change(value);
    if (window.innerWidth <= 765) document.getElementById("review")?.scrollIntoView({ block: "start" });
  };
  return <div className={"layout" + (showNav ? " with-sidebar" : "") + (expanded ? " expanded" : "")}>
    {narrow && menu && <button aria-label={t("閉じる", "Close")} className="scrim" onClick={toggle} />}
    {showNav && <nav aria-label={t("タスク", "Tasks")}>
      <div className="brand"><img src="/assets/iris.svg" width="26" alt="" />Iris<div className="grow" />
        <button className="icon" title={narrow ? t("閉じる", "Close") : toggleName} aria-label={narrow ? t("閉じる", "Close") : toggleName}
          onClick={toggle}>{narrow ? <X /> : <PanelLeft />}</button>
      </div>
      <button className="new" onClick={openNew} disabled={blocked}><Plus />{t("新しいタスク", "New task")}</button>
      <label className="search"><Search /><input ref={find} aria-label={t("タスクを検索", "Search tasks")}
        placeholder={t("タスクを検索", "Search tasks")} value={search} onChange={e => filter(e.target.value)} />
        {search ? <button className="icon" aria-label={t("検索をクリア", "Clear search")} onClick={() => filter("")}><X /></button>
          : <kbd>{navigator.platform.startsWith("Mac") ? "⌘ K" : "Ctrl K"}</kbd>}</label>
      <h2 className="navtitle">{t("最近のタスク", "Recent tasks")}</h2>
      <div className="tasks">{shown.map(item => <button key={item.taskId} aria-current={item.taskId === run.taskId}
        onClick={() => choose(item.id)}>
        <i className={item.state} /><div><strong dir="auto" title={title(item)}>{title(item)}</strong>
          <small>{harnesses[item.harness]}<time>{new Date(item.startedAt).toLocaleTimeString(locale === "ja" ? "ja-JP" : "en-US",
            { hour: "2-digit", minute: "2-digit" })}</time></small></div>
      </button>)}
      {!shown.length && search && <p>{t("該当するタスクがありません", "No matching tasks")}</p>}</div>
      <button className="about" onClick={() => { setMenu(false); setDialog("help"); }}>
        <RuntimeIcon /><div>{flowers ? "flowers" : live ? t("GitHub 公開リポジトリ", "Public GitHub repo") : t("ローカル検証", "Local session")}
          <small>{flowers ? "Agent Sandbox" : live ? t("ローカルでレビュー", "Local review") : t("モデル未接続", "No model connected")}</small></div><CircleHelp /></button>
    </nav>}
    <main inert={narrow && menu}>
      <div className="top">
        {(narrow || !showNav) && <button className="icon" aria-label={toggleName} title={toggleName} onClick={toggle}>
          {narrow ? <Menu /> : <PanelLeft />}</button>}
        <span className="repo" title={repo?.name}>{owner}{project && <> <span>/</span> <strong>{project}</strong></>}</span>
        {(!live || repo) && <span className="branch" title={repo?.branch}><GitBranch /><span>{repo?.branch ?? "main"}</span></span>}
        <div className="grow" />
        <button className="mode" onClick={() => setDialog("help")}><RuntimeIcon />
          {flowers ? "flowers · Agent Sandbox" : live ? t("静的検査のみ", "Static checks only") : t("固定課題", "Local fixture")}</button>
        <span className="separator" />
        <label className="language"><Languages />
          <select aria-label={t("言語", "Language")} value={locale} onChange={e => setLocale(e.target.value as Locale)}>
            <option lang="ja" value="ja">日本語</option><option lang="en" value="en">English</option>
          </select><ChevronDown /></label>
        <button className="icon" title={themeName} aria-label={themeName} onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>
          {theme === "dark" ? <Sun /> : <Moon />}</button>
      </div>
      {alert && !dialog && <p role="alert">{alert}</p>}
      {full && <p role="alert">{t("実行上限の 20 件に達しました。検証を続けるにはサーバーを再起動してください。",
        "You reached the 20-run limit. Restart the local server to start a new session.")}</p>}
      {!run && live ? <div className="live-start">
        {loaded ? <section>
          <h1>{t("新しいタスク", "New task")}</h1>
          {!flowers && <p>{t("公開ファイルをモデルで編集し、差分と静的検査の結果を確認します。GitHub への書き込みはありません。",
            "Edit a public file with a model and review the diff and static checks. Nothing is written to GitHub.")}</p>}
          <LiveComposer config={live} onRepository={setRepoId} busy={blocked} submit={input => send("", input)} />
        </section> : !offline && <p role="status">{t("リポジトリを確認中…", "Checking repository access…")}</p>}
      </div> : !run ? <div className="empty"><p>{t("ローカル検証の準備中です。", "Preparing your local session…")}</p>
        <button className="secondary" disabled={blocked} onClick={openNew}>{t("新しいタスク", "New task")}</button></div> :
        <div className="workspace">
          <section className="conversation" aria-label={t("タスクの会話", "Task conversation")}>
            <header className="taskbar">
              <h1 dir="auto" title={title(run)}>{title(run)}</h1>
              {run.state === "running" ? <button className="stop" disabled={busy}
                onClick={() => send("/" + run.id + "/cancel", {})}><Square />{t("停止", "Stop")}</button> :
                <button className="run-number" onClick={() => inspect("history")}>
                  {t("実行", "Run")} #{history.length - history.indexOf(run)} <ChevronDown /></button>}
            </header>
            <Conversation run={run} key={run.id} first={history.at(-1)?.id === run.id} latest={latest} inspect={inspect} />
            {run.archived ? <div className="past-run">
              <small>{t("保存済みの履歴です。編集するには新しいタスクを開始してください。",
                "This saved run is read-only. Start a new task to make changes.")}</small>
            </div> : live && !latest ? <div className="past-run">
              <small>{t("追加指示はこのタスクの最新の実行から送れます。",
                "Send follow-ups from the latest run of this task.")}</small>
              <button className="secondary" onClick={() => choose(history[0].id)}>
                {t("最新の実行を開く", "Open latest run")}</button>
            </div> : live ? <LiveComposer key={"form-" + run.id} config={live} run={run} busy={blocked}
              submit={input => send("", input)} /> :
              <Composer key={"form-" + run.id} initial={run.harness} busy={blocked}
                submit={input => send("", { ...input, taskId: run.taskId })} />}
          </section>
          <Review run={run} history={history} select={choose} tab={tab} change={change} expand={() => expand(!expanded)}
            publish={candidate && !working ? () => confirm({ id: run.id, target: candidate }) : undefined}
            expanded={expanded} approve={() => setDialog("approval")} enabled={run.approved || canApprove || !!run.readOnly} />
        </div>}
    </main>
    {dialog === "new" && <Dialog title={t("新しいタスク", "New task")} close={close}>
      {live ? <LiveComposer config={live} busy={blocked} submit={input => send("", input)} /> :
        <Composer create initial="codex-acp" busy={blocked} submit={input => send("", input)} />}
      {alert && <p role="alert">{alert}</p>}
    </Dialog>}
    {dialog === "help" && <Dialog title={flowers ? "flowers · Agent Sandbox" : live ? t("GitHub の編集について", "Editing GitHub files") :
      t("ローカル検証について", "About this local session")} close={close}>
      {live ? <LiveHelp flowers={flowers} persistent={live.persistent} allowDraftPR={live.allowDraftPR} /> : <>
      <p>{t("add.js の加算バグを直す固定課題です。どのハーネスを選んでも、同じ固定の修正案を使います。モデルや GitHub には接続しません。",
        "This fixture fixes an addition bug in add.js. All three harnesses use the same preset edit. No model or GitHub connection is used.")}</p>
      <p>{t("「再修正あり」では一度誤った修正を行い、次の修正でテストが成功します。差分は Git から復元し、テストは通信を遮断した Docker で実行します。",
        "Simulate retry introduces an incorrect edit before applying the fix. Git provides the diff. Tests run in Docker with networking disabled.")}</p>
      <p>{t("最大 20 件まで実行できます。サーバーを終了すると入力や履歴は消えます。",
        "You can run up to 20 times per session. Stopping the server clears messages and history.")}</p>
      </>}
    </Dialog>}
    {confirmation && <PublishDialog target={confirmation.target} run={run} enabled={canPublish}
      close={() => confirm(undefined)} publish={publish} />}
    {dialog === "approval" && run && last && <Approval run={run} close={close} alert={alert} enabled={canApprove}
      approve={() => send("/" + run.id + "/approve", { headSha: run.headSha, ciRunId: last.runId })} />}
  </div>;
}
createRoot(document.getElementById("root")!).render(<LocaleProvider><Launch /></LocaleProvider>);
