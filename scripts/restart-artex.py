#!/usr/bin/env python3
"""Restart ARTEX while preserving its current environment and command line."""
import os
import pathlib
import re
import signal
import subprocess
import time


sockets = subprocess.check_output(["ss", "-ltnp"], text=True, stderr=subprocess.DEVNULL)
match = re.search(r":8787\b.*?pid=(\d+)", sockets)
if not match:
    raise SystemExit("ARTEX process was not found")
pid = int(match.group(1))
proc = pathlib.Path(f"/proc/{pid}")
command = [part.decode() for part in (proc / "cmdline").read_bytes().split(b"\0") if part]
environment = dict(
    item.split(b"=", 1) for item in (proc / "environ").read_bytes().split(b"\0") if b"=" in item
)
environment = {key.decode(): value.decode() for key, value in environment.items()}
cwd = os.readlink(proc / "cwd")

os.kill(pid, signal.SIGTERM)
for _ in range(50):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        break
    time.sleep(0.1)
else:
    os.kill(pid, signal.SIGKILL)

log = open("/tmp/artex-runtime.log", "ab", buffering=0)
child = subprocess.Popen(command, cwd=cwd, env=environment, stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
print(child.pid)
