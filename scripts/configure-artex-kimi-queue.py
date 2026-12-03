#!/usr/bin/env python3
"""Point a running ARTEX instance at the shared Kimi serial queue."""
import argparse
import json
import os
import pathlib
import re
import subprocess
import urllib.request


def request(base, method, path, body=None, token=None):
    data = None if body is None else json.dumps(body).encode()
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(base + path, data=data, method=method, headers=headers)
    with urllib.request.urlopen(req, timeout=15) as response:
        raw = response.read()
    return json.loads(raw or b"{}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--artex", default="http://127.0.0.1:8787")
    parser.add_argument("--queue", required=True)
    parser.add_argument("--username", default="APAGENT")
    args = parser.parse_args()
    password = os.environ.get("APAGENT_CONTROL_PASSWORD")
    if not password:
        raise SystemExit("APAGENT_CONTROL_PASSWORD is required")

    auth = request(args.artex, "POST", "/api/auth/login", {"username": args.username, "password": password})
    token = auth["token"]
    current = request(args.artex, "GET", "/api/llm", token=token)

    sockets = subprocess.check_output(["ss", "-ltnp"], text=True, stderr=subprocess.DEVNULL)
    match = re.search(r":8787\b.*?pid=(\d+)", sockets)
    if not match:
        raise SystemExit("ARTEX process was not found")
    environ = pathlib.Path(f"/proc/{match.group(1)}/environ").read_bytes().split(b"\0")
    env = dict(item.split(b"=", 1) for item in environ if b"=" in item)
    api_key = env.get(b"OPENAI_API_KEY", b"").decode()
    if not api_key:
        raise SystemExit("ARTEX OPENAI_API_KEY was not found")

    body = {
        "provider": current.get("provider", "openai"),
        "model": current.get("model", "k3"),
        "base_url": args.queue,
        "api_key": api_key,
        "proxy": current.get("proxy") or "",
        "rate_per_second": current.get("rate_per_second") or 0,
        "rate_per_minute": current.get("rate_per_minute") or 0,
        "context_window_k": current.get("context_window_k") or 256,
        "thinking_type": current.get("thinking_type") or "",
        "reasoning_effort": current.get("reasoning_effort") or "",
    }
    request(args.artex, "POST", "/api/llm", body, token)
    after = request(args.artex, "GET", "/api/llm", token=token)
    print(json.dumps({
        "configured": after.get("configured"),
        "provider": after.get("provider"),
        "model": after.get("model"),
        "base_url": after.get("base_url"),
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
