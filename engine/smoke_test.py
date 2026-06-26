#!/usr/bin/env python3
"""Smoke-test the zara-code engine over real stdio JSON-RPC.

Spawns `python -m zara_code.engine` and exchanges JSON-RPC lines: engine.ready
notification, ping, session.start (builds the gateway + Rhea), shutdown. Does
NOT run a full chat turn (that hits the LLM and is slow) — that's tested live.
"""
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ZARA_REPO = os.environ.get("ZARA_REPO", os.path.expanduser("~/Desktop/Zara"))


def main() -> int:
    env = dict(os.environ)
    env["PYTHONPATH"] = HERE + os.pathsep + ZARA_REPO + os.pathsep + env.get("PYTHONPATH", "")
    env["ZARA_REPO"] = ZARA_REPO
    env.setdefault("AGENT_DATA_DIR", os.path.expanduser("~/.zara-code/agent_data"))

    proc = subprocess.Popen(
        [sys.executable, "-m", "zara_code.engine"],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        env=env, text=True, bufsize=1)

    def send(obj):
        proc.stdin.write(json.dumps(obj) + "\n")
        proc.stdin.flush()

    def read_until_id(want_id, timeout=60):
        """Read lines until we get the response with id==want_id (skipping
        notifications, which have no id)."""
        deadline = time.time() + timeout
        while time.time() < deadline:
            line = proc.stdout.readline()
            if not line:
                break
            line = line.strip()
            if not line:
                continue
            msg = json.loads(line)
            if msg.get("id") == want_id:
                return msg
            print(f"  · notify: {msg.get('method')} {msg.get('params', {})}")
        raise TimeoutError(f"no response for id={want_id}")

    ok = True
    try:
        send({"jsonrpc": "2.0", "id": 1, "method": "ping"})
        r = read_until_id(1, timeout=10)
        assert r.get("result", {}).get("pong") is True, r
        print("✓ ping → pong")

        send({"jsonrpc": "2.0", "id": 2, "method": "session.start",
              "params": {"model": "prism-coder:2b", "cwd": HERE}})
        r = read_until_id(2, timeout=60)
        res = r.get("result") or {}
        assert res.get("agent") == "Rhea", r
        print(f"✓ session.start → agent={res.get('agent')} model={res.get('model')} cwd={res.get('cwd')}")

        send({"jsonrpc": "2.0", "id": 3, "method": "shutdown"})
        r = read_until_id(3, timeout=10)
        assert r.get("result", {}).get("ok") is True, r
        print("✓ shutdown → ok")
    except Exception as e:  # noqa: BLE001
        ok = False
        print(f"✗ FAILED: {e}")
        err = proc.stderr.read()
        if err:
            print("--- engine stderr ---\n" + err[-1500:])
    finally:
        try:
            proc.terminate()
        except Exception:  # noqa: BLE001
            pass

    print("\nSMOKE TEST:", "PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
