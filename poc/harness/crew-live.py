"""Single Kiro Crew 0.17.0 TaskRunner job, using its installed KAS and existing sign-in."""
import asyncio
from contextlib import chdir, ExitStack, redirect_stderr, redirect_stdout
import hashlib
from importlib.metadata import version
import json
import logging
import os
from pathlib import Path
import pwd
import signal
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
AGENT = "iris-crew"
SPEC = """Iris synthetic addition fixture. This is a text-only transformation. Use no tools.
Return the entire corrected add.js as plain JavaScript. Preserve whitespace, three lines,
and all characters other than the wrong arithmetic operator. No markdown or explanations.
Iris applies your answer and runs the unchanged tests separately. Current add.js:
"""
state = {"stage": "start", "turns": 0}


def eligible(u):
    import math
    def number(key):
        n = u.get(key)
        return type(n) in (float, int) and math.isfinite(n) and 0 <= n <= 1_000_000
    return (u.get("plan") == "KIRO FREE" and u.get("source") == "api"
            and all(number(k) for k in ["credits_used", "credits_plan", "credits_overage", "cost_usd"])
            and u["credits_overage"] == u["cost_usd"] == 0
            and u["credits_plan"] - u["credits_used"] >= 20)


def fixture_source():
    source = (HERE.parents[1] / "fixtures/add/add.js").read_bytes()
    if hashlib.sha256(source).hexdigest() != "75cfacb7faac086c50b23ac4b29a709eb8680999e6756f620ca76d42aba07cab":
        raise ValueError("Unrecognized fixture source")
    return source


def verify(root, source, reply):
    # No repository or model-supplied program can be selected for local execution.
    original = fixture_source().decode()
    fixed = original.replace("a - b", "a + b")
    if source != original or reply not in (fixed, fixed.rstrip("\n")):
        raise ValueError("Unrecognized fixture edit")
    test = root / "verification"
    test.mkdir()
    node = Path(sys.argv[2]).resolve(strict=True)
    assert node.name == "node" and node.is_absolute()
    for name, digest in {
        "add.test.js": "0e0ad34231bda9587d2308d0bc9038e610da6010791a0c3dc3db6387c2be0b1a",
        "package.json": "5d30fca65946c4cee4120bf13d89aeddd743d0163282c16ab2435fb7ad7697fd",
    }.items():
        data = (HERE.parents[1] / "fixtures/add" / name).read_bytes()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError("Unrecognized fixture input")
        (test / name).write_bytes(data)
    for text, passed in ((original, 0), (fixed if reply == fixed else fixed.rstrip("\n"), 2)):
        (test / "add.js").write_text(text)
        result = subprocess.run([node, "--permission", f"--allow-fs-read={test}", "--test",
                                 "--test-isolation=none", "--test-reporter=tap", "add.test.js"],
                                cwd=test, env={}, stdin=subprocess.DEVNULL, capture_output=True,
                                timeout=6, text=True)
        assert result.returncode == (0 if passed else 1)
        assert "# tests 2" in result.stdout and f"# pass {passed}" in result.stdout
        assert f"# fail {2 - passed}" in result.stdout
    state["passed"] = 2


async def run(root, login, mode):
    from kiro_crew.auth import bridge
    from kiro_crew.config.paths import data_home, kiro_agents_dir
    from kiro_crew.config.loader import KiroCrewConfig, build_provider_factory
    from kiro_crew.acp.runtime_class import AcpRuntime
    from kiro_crew.acp.client_class import AcpClient
    from kiro_crew.acp.kas_bundle import installed_bundle
    from kiro_crew.dashboard.handlers import sessions as dashboard
    from kiro_crew.session import SessionManager
    from kiro_crew.taskrunner import TaskRunner
    from kiro_crew import task_executor
    live = mode == "--included-credits"
    cancelling = mode == "--cancel-before-prompt"
    state["stage"] = "isolation"
    home = root / "crew"
    work = root / "work"
    work.mkdir()
    assert data_home() == home
    source = fixture_source()
    expected = source.decode().replace("a - b", "a + b")
    spec = root / "task.yaml"
    spec.write_text("agents:\n  fix:\n    prompt: " + json.dumps(SPEC + source.decode()) + "\n")
    agent_dir = kiro_agents_dir()
    assert agent_dir.is_relative_to(root)
    agent_dir.mkdir(parents=True, exist_ok=True)
    agent = agent_dir / (AGENT + ".json")
    policy = json.dumps({"name": AGENT, "description": "Pure text response", "prompt": "Never use tools.",
                         "tools": [], "allowedTools": [], "resources": [], "hooks": {},
                         "mcpServers": {}, "includeMcpJson": False})
    agent.write_text(policy)
    home.mkdir(exist_ok=True)
    (home / "config.json").write_text(json.dumps({
        "agent": {"acp_backend": "kas", "default_agent": AGENT, "kas_api_key_sign_in": False,
                  "kas_auth": "acp-callback", "env": {}},
        "hooks": {"auto_approve_tools": [], "auto_deny_tools": ["*"]},
        "taskrunner": {"workspace_dir": str(work), "max_parallel_steps": 1},
    }))
    cfg = KiroCrewConfig.load()
    bundle = installed_bundle()
    assert bundle and bundle.packaged and bundle.version == "0.66.179-node22.23.4"
    assert cfg.agent.acp_backend == "kas" and cfg.taskrunner.workspace_dir == str(work)
    assert not cfg.hooks.get("auto_approve_tools") and cfg.hooks["auto_deny_tools"] == ["*"]
    state["stage"] = "usage"
    # Only Crew's sign-in module uses the normal vault. No credential file is copied.
    assert bridge.data_home() == login and login.is_dir()
    identity = bridge.vault_identity_fingerprint()
    assert identity
    await asyncio.wait_for(dashboard._refresh_from_vault(), timeout=50)
    usage = dashboard._usage_cache
    assert eligible(usage) and dashboard._usage_cache_vault_fp == identity
    state["stage"] = "sessions"
    start = time.monotonic()
    roles = []
    original = AcpRuntime.send_request
    parse = task_executor.read_review_verdict
    clients = []
    blocked = asyncio.get_running_loop().create_future()
    interrupted = asyncio.Event()

    def deny_prompt(write):
        # Also guard alternate request paths below send_request, before stdin.
        async def guarded(owner, data, request_id, method, **kwargs):
            if method == "session/prompt":
                raise PermissionError("prompt disabled")
            return await write(owner, data, request_id, method, **kwargs)
        return guarded

    def verdict(text):
        decision = parse(text)
        state["reviewed"] = isinstance(decision, dict) and decision.get("ok") is True
        return decision

    async def send(runtime, method, params, **kwargs):
        if method == "session/prompt":
            if state.get("stopping"):
                raise PermissionError("stopped")
            state["stage"] = "prompt"
            assert runtime.acp_backend == "kas" and runtime.sandbox_wrapped_by_crew
            assert agent.read_text() == policy and identity == bridge.vault_identity_fingerprint()
            blocks = params["prompt"]
            assert len(blocks) == 1 and blocks[0]["type"] == "text"
            text = blocks[0]["text"]
            n = state["turns"]
            assert n < 2 and roles == ["task1", "review"][:n+1]
            assert ("Iris synthetic addition fixture" in text if n == 0 else "You are a review agent" in text)
            if cancelling:
                process = runtime._process
                assert process is not None and process.returncode is None and not blocked.done()
                state["stage"] = "blocked"
                state["startupMs"] = round((time.monotonic() - start) * 1000)
                blocked.set_result((runtime, process))
                # No release path. Only cancellation can end this wait.
                try:
                    await asyncio.Future()
                except asyncio.CancelledError:
                    interrupted.set()
                    raise
                raise PermissionError("prompt disabled")
            if n:
                # For a text-only step Crew's generic review omits the response.
                # Supply the actual candidate, never an assumed answer or verdict.
                reply = runner.current_run.tasks[0].result
                state["stage"] = "candidate"
                verify(root, source.decode(), reply)
                blocks[0]["text"] += (
                    "\nReview evidence for this text-only transformation. The execution task was to return corrected "
                    "code only. Iris applies the returned bytes outside the model. No file tools are allowed. "
                    "The unchanged Node tests reported 0/2 passing on the original and 2/2 on the candidate."
                    "\nOriginal add.js:\n" + source.decode() + "\nActual returned candidate add.js:\n" + reply +
                    "\nIndependently judge whether this is the required edit. Reply only with the review JSON.")
            if not live:
                state["stage"] = "ready"
                raise PermissionError("preflight")
            state["turns"] += 1
            if not n:
                state["startupMs"] = round((time.monotonic() - start) * 1000)
        return await original(runtime, method, params, **kwargs)

    async def direct(client, method, params, **kwargs):
        if method == "session/prompt":
            raise PermissionError("direct provider disabled")
        return await direct_request(client, method, params, **kwargs)

    class Restricted(SessionManager):
        async def open_task_session(self, parent_session_key, session_key, **kwargs):
            role = session_key.rsplit(":", 1)[-1]
            if (cancelling and roles) or len(roles) >= 2 or role != ("task1", "review")[len(roles)] or state["stage"] == "ready":
                raise PermissionError("no extra sessions")
            assert Path(kwargs["cwd"]) == work
            roles.append(role)
            kwargs["agent"] = AGENT
            opened = await super().open_task_session(parent_session_key, session_key, **kwargs)
            clients.append(opened[0])
            return opened

    direct_request = AcpClient._send_request
    sessions = Restricted(cfg, provider_factory=build_provider_factory(cfg))
    runner = TaskRunner(sessions=sessions, auto_test=False, fresh=True, workspace_dir=str(work),
                        global_timeout=75, max_parallel_steps=1, token_budget=40_000)
    with (ExitStack() as guards, patch.object(AcpRuntime, "send_request", send), patch.object(AcpClient, "_send_request", direct),
          patch.object(task_executor, "read_review_verdict", verdict)):
        try:
            if cancelling:
                for cls in (AcpRuntime, AcpClient):
                    guards.enter_context(patch.object(cls, "_write_request_bounded", deny_prompt(cls._write_request_bounded)))
                task_id = await runner.start_background(spec, source="yaml", task_id="iris")
                driver = runner._tasks[task_id]
                try:
                    await asyncio.wait({blocked, driver}, timeout=50, return_when=asyncio.FIRST_COMPLETED)
                    assert blocked.done() and not driver.done()
                    runtime, process = blocked.result()
                    assert process.returncode is None and runner.current_run.status == "running"
                    state["stage"] = "cancelling"
                finally:
                    runner.cancel(task_id, exact=True)
                    await asyncio.wait_for(asyncio.shield(driver), 20)
                result = runner.current_run
                assert interrupted.is_set() and not runner.running and result.task_id == task_id
                assert result.status == "cancelled" and roles == ["task1"] and not state["turns"]
                assert len(result.tasks) == 1 and result.tasks[0].status.value == "cancelled"
                state["stage"] = "shutdown"
            else:
                result = await runner.run(spec, source="yaml", task_id="iris")
        finally:
            await sessions.close_all()
    state["runMs"] = round((time.monotonic() - start) * 1000)
    if cancelling:
        assert process.returncode is not None and runtime.process_tree_confirmed_dead
        assert not state["turns"] and agent.read_text() == policy
        state.update(stage="cancelled", cancelled=True, processExited=True, treeExited=True)
        return
    if not live:
        assert state["stage"] == "ready" and not state["turns"]
        return
    state["credits"] = [task_executor.provider_last_turn_usage(c, consume=False).credits for c in clients]
    state["completed"] = result.status == "completed"
    assert state.get("reviewed") and result.status == "completed" and len(result.tasks) == 1 and state["turns"] == 2
    state["stage"] = "output"
    step = result.tasks[0]
    assert step.attempts == 1 and step.status.value == "passed"
    assert step.result in (expected, expected.rstrip("\n"))
    assert agent.read_text() == policy
    state["stage"] = "matched"
    state["candidate"] = step.result.rstrip("\n") + "\n"


def main():
    assert version("kirocrew") == "0.17.0"
    login = Path(pwd.getpwuid(os.getuid()).pw_dir) / ".kiro/crew"
    os.environ.clear()
    logging.disable(logging.CRITICAL)
    os.umask(0o077)
    with TemporaryDirectory(dir="/tmp", prefix="iris-kas-") as scratch, chdir(scratch):
        root = Path(scratch)
        os.environ.update(HOME=scratch, TMPDIR=scratch, KIROCREW_HOME=str(root / "crew"),
                          PATH="/usr/bin:/bin", DO_NOT_TRACK="1", KIROCREW_TELEMETRY_DISABLED="1",
                          PYTHONDONTWRITEBYTECODE="1", AWS_EC2_METADATA_DISABLED="true",
                          KIROCREW_TELEMETRY="0", GIT_CONFIG_NOSYSTEM="1")
        from kiro_crew.auth import bridge
        with patch.object(bridge, "data_home", return_value=login):
            asyncio.run(run(root, login, sys.argv[1]))


if __name__ == "__main__":
    if (not __debug__ or not sys.flags.isolated or not sys.dont_write_bytecode
            or len(sys.argv) != 3 or sys.argv[1] not in ("--preflight", "--included-credits", "--cancel-before-prompt")):
        raise SystemExit("Use the installed Crew python -IB and select an explicit mode")
    # Allow sessions.close_all() to run before the manager's process-group fallback.
    def stop(*_):
        state["stopping"] = True
        raise SystemExit("stopped")

    signal.signal(signal.SIGALRM, stop)
    signal.signal(signal.SIGTERM, stop)
    signal.alarm(150)
    try:
        with open(os.devnull, "w") as sink, redirect_stdout(sink), redirect_stderr(sink):
            main()
    except BaseException:
        print(json.dumps({"stage": state["stage"], "turns": state["turns"], "error": "stopped"}))
        sys.exit(1)
    finally:
        signal.alarm(0)
    print(json.dumps(state))
