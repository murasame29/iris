"""Drive the installed kirocrew run console script with its own scripted ACP engine."""
import asyncio
from contextlib import chdir, redirect_stderr, redirect_stdout
import hashlib
from importlib.metadata import version
import json
import os
from pathlib import Path
import runpy
import signal
import sys
from tempfile import TemporaryDirectory

SOURCE = Path(__file__).resolve().parent
PIN = "0.66.179-iris-offline"
ANSWER = "IRIS_SUBTRACTION_ONLY"


class Policy(asyncio.DefaultEventLoopPolicy):
    # As in crew-exec.py, keep asyncio responsive to thread-pool wakeups on WSL.
    def new_event_loop(self):
        loop = super().new_event_loop()

        def tick():
            loop.call_later(0.02, tick)

        tick()
        return loop


def probe(root):
    assert version("kirocrew") == "0.17.0"
    fixture = (SOURCE.parents[1] / "fixtures/add/add.js").read_bytes()
    assert hashlib.sha256(fixture).hexdigest() == "75cfacb7faac086c50b23ac4b29a709eb8680999e6756f620ca76d42aba07cab"
    (root / "add.js").write_bytes(fixture)
    spec = root / "task.yaml"
    spec.write_text("agents:\n  inspect:\n    prompt: Inspect add.js and name the incorrect operator only. "
                    "Do not edit anything. " + fixture.decode().strip().replace("\n", " ") + "\n")
    script = root / "replies.json"
    script.write_text(json.dumps({"replies": [
        {"when": "You are a review agent", "text": '{"ok":true}'},
        {"when": "Inspect add.js", "text": ANSWER},
        {"text": "IRIS_IGNORED"}
    ]}))
    os.environ.update(HOME=str(root), TMPDIR=str(root), KIRO_HOME=str(root / "kiro"),
                      KIROCREW_HOME=str(root / "crew"), PATH="/usr/bin:/bin", PYTHONDONTWRITEBYTECODE="1",
                      DO_NOT_TRACK="1", KIROCREW_TELEMETRY_DISABLED="1", KIROCREW_TELEMETRY="0",
                      GIT_CONFIG_NOSYSTEM="1", KIROCREW_KAS_VERSION=PIN, KIROCREW_FAKE_ACP_SCRIPT=str(script))
    from kiro_crew.testing.fake_kas_engine import fake_kas_engine_env
    from kiro_crew.acp.kas_bundle import installed_bundle
    from kiro_crew.subprocess_pool.executor import _CHILD_SOURCE
    from kiro_crew.sandbox_probe import _PROBE_SHIM_CODE
    from kiro_crew.sandbox_rlimit import _SPAWN_SHIM_CODE

    staging = root / "fake"
    os.environ.update(fake_kas_engine_env(staging))
    bundle = installed_bundle()
    assert bundle and bundle.bundled and not bundle.packaged and bundle.root == staging / PIN
    assert bundle.node_bin == staging / PIN / "node" and bundle.acp_server == staging / PIN / "acp-server.js"
    launches = 0

    def guard(event, args):
        nonlocal launches
        if event == "subprocess.Popen":
            exe, argv, _, _ = args
            # Crew's resolver and its Linux user-namespace capability check.
            if (Path(exe).resolve() == Path(sys.executable).resolve() and argv[1:4] == ["-I", "-S", "-c"]
                    and len(argv) == 5 and argv[4] in (_PROBE_SHIM_CODE, _CHILD_SOURCE)):
                return
            # Validate the actual executable inside Crew's resource-limit and sandbox wrappers.
            if exe == "/proc/self/exe" and argv[1:5] == ["-I", "-S", "-c", _SPAWN_SHIM_CODE] and "--" in argv:
                command = argv[argv.index("--") + 1:]
                if (len(command) >= 8 and Path(command[0]).resolve() == Path(sys.executable).resolve()
                        and command[1:3] == ["-I", "-S"] and Path(command[3]).resolve().is_relative_to(root)
                        and command[4] == str(bundle.node_bin) and str(bundle.acp_server) in command
                        and "--transport=stdio" in command):
                    launches += 1
                    return
            raise PermissionError("only the scripted ACP backend is allowed")
        if event in {"os.exec", "os.posix_spawn", "os.system", "os.spawn", "os.fork"}:
            raise PermissionError("extra process denied")

    sys.addaudithook(guard)
    asyncio.set_event_loop_policy(Policy())
    cli = Path(sys.executable).with_name("kirocrew")
    sys.argv = [str(cli), "run", str(spec), "--fresh", "--no-test", "--timeout", "12"]
    with (root / "cli.log").open("w+") as log, redirect_stdout(log), redirect_stderr(log):
        try:
            runpy.run_path(str(cli), run_name="__main__")
        except SystemExit as exit_status:
            assert exit_status.code in (None, 0)
        log.seek(0)
        assert "Task completed — Task (1 steps)" in log.read()
    assert launches and (root / "TASK_PROGRESS.md").is_file() and (root / "add.js").read_bytes() == fixture
    for pattern in ("runs-*.json", "taskrunner_run_task.jsonl"):
        assert any(ANSWER.encode() in file.read_bytes() for file in root.rglob(pattern))
    print(json.dumps({"cli": "kirocrew run 0.17.0", "engine": "scripted ACP", "steps": 1,
                      "status": "completed", "recordedReply": True, "fixtureUnchanged": True}))


if __name__ == "__main__":
    if not sys.flags.isolated or not sys.dont_write_bytecode or not __debug__ or len(sys.argv) != 1:
        raise SystemExit("Use the Crew interpreter with -I -B")
    os.environ.clear()
    runpy.run_path(str(SOURCE / "crew-exec.py"))["block_network"]()
    with TemporaryDirectory(dir="/tmp", prefix="iris-crew-cli-") as scratch, chdir(scratch):
        signal.signal(signal.SIGALRM, lambda *_: sys.exit("Crew CLI timed out"))
        signal.alarm(45)
        try:
            probe(Path(scratch))
        except Exception:
            raise SystemExit("Crew CLI probe failed. Check version, user namespaces and scripted engine.") from None
        finally:
            signal.alarm(0)
