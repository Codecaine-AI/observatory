"""Run with python3 scripts/untangle/preflight.py [--check]."""

import errno
import json
import re
import shutil
import socket
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
# Names found in source, grouped by their disposition in the capture process.
CLASSES = {
    "path": {"OBSERVATORY_ARCHON_HOME", "OBSERVATORY_REGISTRY_PATH", "CODECAINE_ACTION_LOG"},
    "dead-url": {"API_TARGET", "TRACES_SQL_URL"},
    "disabled-port": {"OBSERVATORY_API_PORT", "PORT", "FRONTEND_PORT"},
    "omit": {"TRACES_SQL_PASSWORD", "TRACES_SQL_USER", "AI_AGENT", "T3CODE_THREAD_ID", "ComSpec", "HOST", "HOSTNAME"},
    "constant": {"OBSERVATORY_MODE", "OBSERVATORY_BLOCK_CACHE_MB", "OBSERVATORY_HOST_TIME_ZONE"},
    "not-env": {"SIGTERM", "SIGINT"},
}


def check_sources():
    files = list((REPO / "src").rglob("*.ts*"))
    files += [p for p in (REPO / "scripts").rglob("*.ts*") if HERE not in p.parents]
    files.append(REPO / "node_modules/@codecaine-ai/action-log/src/log.ts")
    reads = set()
    for path in files:
        source = path.read_text()
        for pattern in (r"\benv\s*\.\s*(\w+)", r"""\benv\s*\[\s*["'](\w+)["']""",
                        r"""\b\w+\s*\(\s*["']([A-Z][A-Z_0-9]*)["']"""):
            reads.update(re.findall(pattern, source))
    unknown = reads - set.union(*CLASSES.values())
    if unknown:
        raise ValueError(f"Unclassified environment names: {sorted(unknown)}")


def validate(root, env):
    for name in CLASSES["path"] | {"HOME", "TMPDIR"}:
        if not Path(env[name]).resolve().is_relative_to(root):
            raise ValueError(f"{name} escapes the capture directory")
    if CLASSES["omit"].intersection(env):
        raise ValueError("The capture environment contains a forbidden setting")
    if any(env[name] != "0" for name in CLASSES["disabled-port"]):
        raise ValueError("The capture cannot use a fixed listener port")
    for endpoint in {env[name] for name in CLASSES["dead-url"]}:
        url = urlsplit(endpoint)
        if (url.scheme != "http" or url.hostname != "127.0.0.1" or not url.port
                or url.username is not None or url.password is not None):
            raise ValueError("Expected an uncredentialed loopback URL")
        with socket.socket() as probe:
            probe.settimeout(2)
            if probe.connect_ex((url.hostname, url.port)) != errno.ECONNREFUSED:
                raise RuntimeError("The capture endpoint did not refuse the connection")


def capture(root):
    bun = shutil.which("bun")
    if not bun:
        raise RuntimeError("bun is required")
    env = {
        "HOME": str(root), "TMPDIR": str(root), "TZ": "UTC",
        "OBSERVATORY_ARCHON_HOME": str(root / "archon"),
        "OBSERVATORY_REGISTRY_PATH": str(root / "registry.json"),
        "CODECAINE_ACTION_LOG": str(root / "actions.sqlite"),
        "OBSERVATORY_MODE": "local", "OBSERVATORY_BLOCK_CACHE_MB": "0",
        "OBSERVATORY_HOST_TIME_ZONE": "UTC",
        **{key: "0" for key in CLASSES["disabled-port"]},
        **{key: "http://127.0.0.1:1" for key in CLASSES["dead-url"]},
    }
    validate(root, env)
    fixture = HERE / "capture-registry.json"
    for project in json.loads(fixture.read_text())["projects"]:
        if set(project) != {"id", "name", "kernelRoot"}:
            raise ValueError("The capture registry only accepts isolated kernel fixtures")
        if not (root / project["kernelRoot"]).resolve().is_relative_to(root):
            raise ValueError("The fixture kernel root escapes the capture directory")
    shutil.copyfile(fixture, env["OBSERVATORY_REGISTRY_PATH"])
    subprocess.run([bun, "--no-env-file", "-e",
                    f'const m = await import({json.dumps((HERE / "capture.ts").as_uri())}); await m.capture()'],
                   cwd=root, env=env, check=True)


if __name__ == "__main__":
    check_sources()
    if sys.argv[1:] == []:
        with tempfile.TemporaryDirectory(prefix="observatory-capture-") as directory:
            capture(Path(directory).resolve())
    elif sys.argv[1:] != ["--check"]:
        sys.exit(__doc__)
