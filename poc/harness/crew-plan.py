"""Check the installed Kiro Crew planner without starting its runner."""

import os
import sys
from contextlib import chdir
from importlib.metadata import version
from pathlib import Path
from tempfile import TemporaryDirectory


def offline(event, args):
    if event.startswith("socket.") or event in {"subprocess.Popen", "os.system", "os.exec", "os.posix_spawn"}:
        raise PermissionError("network and subprocesses disabled for this probe")


def check(spec):
    if version("kirocrew") != "0.17.0":
        raise SystemExit("Kiro Crew 0.17.0 required")
    from kiro_crew.task_planner import decompose_yaml, group_parallel_tasks

    tasks = decompose_yaml(spec)
    groups = [[t.index for t in group] for group in group_parallel_tasks(tasks)]
    if groups != [[1], [2]] or [t.depends_on for t in tasks] != [[], [1]]:
        raise SystemExit("unexpected dependency order")
    fix, verify = tasks
    if not all(t.force_approval for t in tasks):
        raise SystemExit("missing approval gate")
    if "add.js" not in fix.description or "node --test add.test.js" not in verify.description:
        raise SystemExit("unexpected task instructions")

    for bad_spec, reason in (
        ("agents: {verify: {depends_on: [missing]}}", "depends on unknown agent"),
        ("agents: {a: {depends_on: [b]}, b: {depends_on: [a]}}", "Cycle detected"),
    ):
        try:
            decompose_yaml(bad_spec)
        except ValueError as error:
            if reason in str(error):
                continue
        raise SystemExit("invalid dependency not rejected as expected")
    print("Kiro Crew 0.17.0 | fix -> verify | force_approval=2 | unknown=refused | cycle=refused")


if __name__ == "__main__":
    if not sys.flags.isolated or not sys.dont_write_bytecode:
        raise SystemExit("Run with the Kiro Crew interpreter and -I -B")
    spec = Path(__file__).with_name("crew-task.yaml").read_text(encoding="utf-8")
    os.environ.clear()
    sys.addaudithook(offline)
    with TemporaryDirectory(dir="/tmp") as root, chdir(root):
        os.environ.update(HOME=root, KIROCREW_HOME=f"{root}/crew")
        check(spec)
