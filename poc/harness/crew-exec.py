"""Exercise Kiro Crew's TaskRunner with a scripted in-process session and real Node tests."""

import asyncio
import ctypes as c
import errno
import hashlib
import json
import logging
import os
from contextlib import chdir
from importlib.metadata import version
from pathlib import Path
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch


def block_network():
    # Linux seccomp, inherited by every thread and child. asyncio uses socketpair.
    lib = c.CDLL("libseccomp.so.2")
    lib.seccomp_init.restype = c.c_void_p
    ctx = c.c_void_p(lib.seccomp_init(0x7FFF0000))  # SCMP_ACT_ALLOW
    if not ctx:
        raise RuntimeError("seccomp unavailable")
    try:
        for name in (b"socket", b"connect"):
            nr = lib.seccomp_syscall_resolve_name(name)
            if nr < 0 or lib.seccomp_rule_add(ctx, 0x50000 | errno.EPERM, nr, 0):
                raise RuntimeError("seccomp rule failed")
        if lib.seccomp_load(ctx):
            raise RuntimeError("seccomp load failed")
    finally:
        lib.seccomp_release(ctx)
    try:
        socket.socket()
    except PermissionError:
        return
    raise RuntimeError("network guard failed")


async def probe(root, node, source):
    # Executor wakeups can be delayed on WSL. Keep the event loop moving through shutdown.
    loop = asyncio.get_running_loop()

    def tick():
        loop.call_later(0.02, tick)

    tick()
    work = root / "work"
    work.mkdir()
    for name, digest in {
        "add.js": "75cfacb7faac086c50b23ac4b29a709eb8680999e6756f620ca76d42aba07cab",
        "add.test.js": "0e0ad34231bda9587d2308d0bc9038e610da6010791a0c3dc3db6387c2be0b1a",
        "package.json": "5d30fca65946c4cee4120bf13d89aeddd743d0163282c16ab2435fb7ad7697fd",
    }.items():
        data = (source.parents[1] / "fixtures/add" / name).read_bytes()
        if hashlib.sha256(data).hexdigest() != digest:
            raise RuntimeError("unrecognized fixture")
        (work / name).write_bytes(data)
    spec = root / "crew-task.yaml"
    spec.write_bytes((source / spec.name).read_bytes())
    test_cmd = [node, "--permission", f"--allow-fs-read={work}", "--test", "--test-isolation=none",
                "--test-reporter=tap", "add.test.js"]
    tests = []
    target = work / "add.js"
    expected = target.read_text().replace("a - b", "a + b")
    local = len(sys.argv) == 3
    candidate = sys.stdin.buffer.read(len(expected) + 1) if local else expected.encode()
    if candidate != expected.encode():
        raise RuntimeError("unexpected source")

    if version("kirocrew") != "0.17.0":
        raise RuntimeError("Kiro Crew 0.17.0 required")
    from kiro_crew.subprocess_pool.executor import _CHILD_SOURCE
    resolver = [sys.executable, "-I", "-S", "-c", _CHILD_SOURCE]

    def guard(event, args):
        if event == "subprocess.Popen":
            exe, argv, cwd, _ = args
            if list(argv) == resolver and exe == sys.executable:
                return
            if str(cwd) == str(work) and list(argv) == test_cmd and exe == node:
                return
            raise PermissionError("only the pinned Node test is allowed")
        if event in {"os.exec", "os.posix_spawn", "os.system", "os.spawn", "os.fork"}:
            raise PermissionError("extra process denied")

    sys.addaudithook(guard)
    from kiro_crew import git_coord, task_executor
    from kiro_crew.providers.base import LLMEvent, EVENT_TEXT_CHUNK, EVENT_COMPLETE
    from kiro_crew.taskrunner import TaskRunner
    from kiro_crew.testing.scripted_replies import parse_script

    # Inject only a pinned test adapter. It runs trusted fixture bytes, never a shell command
    # from the workflow, and returns the real exit status for Crew's retry policy.
    async def verify(argv, cwd):
        assert argv == test_cmd and Path(cwd) == work
        result = subprocess.run(test_cmd, cwd=work, capture_output=True, text=True, timeout=6)
        passed = 2 if result.returncode == 0 else 0
        assert result.returncode in (0, 1) and "# tests 2" in result.stdout
        assert f"# pass {passed}" in result.stdout and f"# fail {2 - passed}" in result.stdout
        tests.append(passed)
        return result.returncode == 0, result.stdout

    async def no_git(run):
        run.git_enabled = False

    async def execute(label, fresh, approve=True):
        script = parse_script(json.dumps({"replies": [
            {"when": "You are a review agent", "text": '{"ok":true}'},
            {"text": "No change yet."}, {"text": candidate.decode()}
        ]}), "fixture")
        turns = []

        async def open_session(_runtime, key, **kwargs):
            async def stream(prompt):
                role = key.rsplit(":", 1)[-1]
                turns.append(role)
                reply = script.reply_for(key, prompt)
                if role == "task1" and reply.text == expected:
                    assert tests == [0]
                    target.write_text(reply.text)
                yield LLMEvent(EVENT_TEXT_CHUNK, text=reply.text)
                yield LLMEvent(EVENT_COMPLETE, stop_reason=reply.stop)
            return SimpleNamespace(stream=stream), True, False

        sessions = SimpleNamespace(_sessions={}, open_task_session=open_session, get_provider=Mock(return_value=None),
            reset=AsyncMock(), release_subagent_runtime=AsyncMock(), compact_if_needed=AsyncMock(return_value="absent"),
            record_success=Mock(), record_failure=AsyncMock(), release=Mock(), check_context_usage=Mock())
        gate = AsyncMock(return_value=approve)
        runner = TaskRunner(sessions=sessions, workspace_dir=str(work), fresh=fresh, test_cmd=test_cmd,
                            require_verification=True, on_approval=gate, global_timeout=15)
        result = await runner.run(spec, source="yaml", task_id=label)
        if not approve:
            assert result.status == "paused" and gate.await_count == 1 and turns == []
            return
        attempts = [task.attempts for task in result.tasks]
        assert result.status == "completed" and [t.status.value for t in result.tasks] == ["passed", "passed"]
        assert [str(t.verification) for t in result.tasks] == (["passed", "passed"] if fresh else ["", ""])
        assert gate.await_count == (2 if fresh else 0)
        assert turns == (["task1"] * attempts[0] + ["review", "task2", "review"] if fresh else [])
        return attempts

    with patch.object(task_executor, "run_tests", verify), patch.object(git_coord, "init_workspace", no_git):
        await execute("denied", True, approve=False)
        assert not tests
        assert await execute("initial", True) == [2, 1]
        assert tests == [0, 2, 2] and target.read_text() == expected
        assert await execute("resumed", False) == [0, 0] and tests == [0, 2, 2]
        assert await execute("fresh", True) == [1, 1] and tests == [0, 2, 2, 2, 2]
    print(json.dumps({"runner": "Kiro Crew 0.17.0", "session": "scripted", "kas": False,
                      "edit": "stdin-verified" if local else "fixed", "denial": "paused",
                      "passed": tests, "initialAttempts": [2, 1], "resumedAttempts": [0, 0],
                      "freshAttempts": [1, 1]}))


if __name__ == "__main__":
    if (not sys.flags.isolated or not sys.dont_write_bytecode or not __debug__
            or len(sys.argv) < 2 or sys.argv[2:] not in ([], ["--source-stdin"])):
        raise SystemExit("Use the Crew interpreter with -I -B and an absolute node path")
    node = Path(sys.argv[1])
    if not node.is_absolute() or node.name != "node" or not node.is_file():
        raise SystemExit("Expected the trusted node executable")
    source = Path(__file__).resolve().parent
    os.environ.clear()
    block_network()
    with TemporaryDirectory(dir="/tmp", prefix="iris-crew-exec-") as scratch, chdir(scratch):
        os.environ.update(DO_NOT_TRACK="1", KIROCREW_TELEMETRY="0", KIROCREW_TELEMETRY_DISABLED="1",
                          HOME=scratch, TMPDIR=scratch, KIROCREW_HOME=f"{scratch}/crew", KIRO_HOME=f"{scratch}/kiro",
                          PATH="/usr/bin:/bin", GIT_CONFIG_NOSYSTEM="1")
        logging.disable()
        asyncio.run(asyncio.wait_for(probe(Path(scratch), str(node), source), 35))
