"""Check Kiro Crew's cancellation, time limits and unattended tool rejection offline."""
import asyncio
from contextlib import chdir
import hashlib
from importlib.metadata import version
import json
import logging
import os
from pathlib import Path
import runpy
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

SOURCE = Path(__file__).resolve().parent


async def probe(root):
    # Keep asyncio responsive to thread-pool wakeups on WSL.
    loop = asyncio.get_running_loop()

    def tick():
        loop.call_later(0.02, tick)

    tick()
    assert version("kirocrew") == "0.17.0"
    from kiro_crew.subprocess_pool.executor import _CHILD_SOURCE

    def guard(event, args):
        if event == "subprocess.Popen":
            exe, argv, _, _ = args
            if exe == sys.executable and list(argv) == [exe, "-I", "-S", "-c", _CHILD_SOURCE]:
                return
            raise PermissionError("only the Crew path resolver is allowed")
        if event in {"os.exec", "os.posix_spawn", "os.system", "os.spawn", "os.fork"}:
            raise PermissionError("extra process denied")

    sys.addaudithook(guard)
    from kiro_crew import git_coord
    from kiro_crew.providers.base import LLMEvent, EVENT_COMPLETE, EVENT_PERMISSION_REQUEST, EVENT_TEXT_CHUNK
    from kiro_crew.taskrunner import TaskRunner

    source = (SOURCE.parents[1] / "fixtures/add/add.js").read_bytes()
    assert hashlib.sha256(source).hexdigest() == "75cfacb7faac086c50b23ac4b29a709eb8680999e6756f620ca76d42aba07cab"

    async def no_git(run):
        run.git_enabled = False

    async def check(case):
        work = root / case
        work.mkdir()
        target = work / "add.js"
        target.write_bytes(source)
        spec = work / "crew-task.yaml"
        spec.write_bytes((SOURCE / spec.name).read_bytes())
        started, stopped = asyncio.Event(), asyncio.Event()
        allow, reject = AsyncMock(), AsyncMock()
        roles = []

        async def open_session(_runtime, key, **kwargs):
            role = key.rsplit(":", 1)[-1]
            roles.append(role)

            async def stream(prompt):
                if role == "review":
                    yield LLMEvent(EVENT_TEXT_CHUNK, text='{"ok":true}')
                elif case == "boundary":
                    started.set()
                    await asyncio.sleep(1.1)
                    yield LLMEvent(EVENT_TEXT_CHUNK, text="Finished first step.")
                elif case == "denied":
                    yield LLMEvent(EVENT_PERMISSION_REQUEST, request_id=41, tool_call_id="write",
                                   title="write_file", tool_kind="edit", tool_input='{"path":"unapproved.txt"}')
                    started.set()
                    # End the turn normally even after the refused tool. The run must fail.
                    yield LLMEvent(EVENT_TEXT_CHUNK, text="Done.")
                else:
                    started.set()
                    try:
                        await asyncio.Event().wait()
                    finally:
                        stopped.set()
                yield LLMEvent(EVENT_COMPLETE, stop_reason="end_turn")

            client = SimpleNamespace(stream=stream, approve_tool=allow, reject_tool=reject,
                                     context_usage_pct=lambda: 0.0)
            return client, True, False

        sessions = SimpleNamespace(_sessions={}, open_task_session=open_session, get_provider=Mock(return_value=None),
            reset=AsyncMock(), release_subagent_runtime=AsyncMock(), compact_if_needed=AsyncMock(return_value="absent"),
            record_success=Mock(), record_failure=AsyncMock(), release=Mock(), check_context_usage=Mock())
        gate = AsyncMock(return_value=True)
        runner = TaskRunner(sessions=sessions, workspace_dir=str(work), fresh=True, auto_test=False,
                            on_approval=gate, global_timeout=1 if case == "boundary" else 0)
        tid = await runner.start_background(spec, source="yaml", task_id=case)
        driver = runner._tasks[tid]
        await asyncio.wait_for(started.wait(), 7)
        if case == "cancel":
            runner.cancel(tid, exact=True)
        elif case == "deadline":
            done, _ = await asyncio.wait({driver}, timeout=0.2)
            assert not done
            runner.cancel(tid, exact=True)
        await asyncio.wait_for(asyncio.shield(driver), 7)
        result = runner.current_run
        states = [task.status.value for task in result.tasks]
        assert not runner.running and result.task_id == tid and gate.await_count == 1
        assert f"**Status:** {result.status}\n" in (work / "TASK_PROGRESS.md").read_text()
        assert [task.attempts for task in result.tasks] == [1, 0]
        assert target.read_bytes() == source and not (work / "unapproved.txt").exists()
        allow.assert_not_called()
        sessions.release_subagent_runtime.assert_awaited_once()
        if case == "denied":
            reject.assert_awaited_once_with(41)
            assert result.status == "failed" and "1 tool call was refused" in result.error
            assert states == ["failed", "pending"] and roles == ["task1"]
        elif case == "boundary":
            assert result.status == "failed" and result.error == "Global timeout (1s) exceeded"
            assert roles == ["task1", "review"] and states == ["passed", "pending"]
        else:
            assert result.status == "cancelled" and stopped.is_set()
            assert roles == ["task1"] and states == ["cancelled", "cancelled"]
        return {"status": result.status, "steps": states}

    with patch.object(git_coord, "init_workspace", no_git):
        report = {case: await check(case) for case in ("cancel", "boundary", "deadline", "denied")}
    print(json.dumps({"runner": "Kiro Crew 0.17.0", "session": "synthetic", "kas": False,
                      **report, "toolRejected": 1, "fixtureUnchanged": True}))


if __name__ == "__main__":
    if not sys.flags.isolated or not sys.dont_write_bytecode or not __debug__ or len(sys.argv) != 1:
        raise SystemExit("Use the Crew interpreter with -I -B")
    os.environ.clear()
    runpy.run_path(str(SOURCE / "crew-exec.py"))["block_network"]()
    with TemporaryDirectory(dir="/tmp", prefix="iris-crew-control-") as scratch, chdir(scratch):
        os.environ.update(DO_NOT_TRACK="1", KIROCREW_TELEMETRY="0", KIROCREW_TELEMETRY_DISABLED="1",
                          HOME=scratch, TMPDIR=scratch, KIROCREW_HOME=f"{scratch}/crew", KIRO_HOME=f"{scratch}/kiro",
                          PATH="/usr/bin:/bin", GIT_CONFIG_NOSYSTEM="1")
        logging.disable()
        asyncio.run(asyncio.wait_for(probe(Path(scratch)), 35))
