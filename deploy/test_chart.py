import subprocess
import unittest
from pathlib import Path

import yaml


def render(*options):
    chart = Path(__file__).parent / "helm" / "iris"
    return subprocess.run(
        [
            "helm", "template", "iris", chart, "--namespace", "iris-system",
            "--set-string", "ownerID=12345", "--set-string", "image.digest=sha256:" + "a" * 64,
            *options,
        ],
        capture_output=True,
        text=True,
    )


class ChartTest(unittest.TestCase):
    def test_controller(self):
        for runtime, gitea in ((None, False), ("", True), ("kata", False), ("kata.test-v2", True)):
            with self.subTest(runtime=runtime, gitea=gitea):
                options = []
                if runtime is not None:
                    options.extend(["--set-string", f"sandbox.runtimeClassName={runtime}"])
                if gitea:
                    options.extend(["--set-string", "gitea.url=https://gitea.invalid,gitea.secretName=iris-test"])
                result = render(*options)
                self.assertEqual(result.returncode, 0, result.stderr)
                docs = {
                    (d["kind"], d["metadata"]["name"]): d["spec"]
                    for d in yaml.safe_load_all(result.stdout) if d and "spec" in d
                }
                flag = "--sandbox-runtime-class"
                for name in ("iris-controller", "iris-api"):
                    pod = docs["Deployment", name]["template"]["spec"]
                    self.assertNotIn("runtimeClassName", pod)
                    args = pod["containers"][0]["args"]
                    expected = [f"{flag}={runtime}"] if runtime and name == "iris-controller" else []
                    self.assertEqual([arg for arg in args if arg.startswith(flag)], expected)

                controller = docs["Deployment", "iris-controller"]["template"]["spec"]["containers"][0]
                ports = {p["name"]: p["containerPort"] for p in controller["ports"]}
                for probe, path in (("readinessProbe", "/readyz"), ("livenessProbe", "/healthz")):
                    http = controller[probe]["httpGet"]
                    self.assertEqual(http["path"], path)
                    self.assertEqual(ports[http["port"]], 8081)
                self.assertEqual(docs["NetworkPolicy", "iris-controller"]["ingress"], [])

    def test_invalid_runtime_class(self):
        for value in ("Kata", "-kata", "kata-", "a..b", "a.-b", "a_.b", "a b", "a" * 254, "false", "0"):
            with self.subTest(value=value):
                result = render("--set", "sandbox.runtimeClassName=" + value)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("runtimeClassName", result.stderr)


if __name__ == "__main__":
    unittest.main()
