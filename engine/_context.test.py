#!/usr/bin/env python3
"""chat.context / chat.compact / session.tools RPCs. No model — compact uses
its mechanical (no-gateway) fallback; context + tools are pure."""
import asyncio
import os
import sys

os.environ.setdefault("AGENT_DATA_DIR", os.path.expanduser("~/.zara-code/agent_data"))
sys.path.insert(0, os.path.expanduser("~/zara-code/engine"))
sys.path.insert(0, os.path.expanduser("~/Desktop/Zara"))
import zara_code.engine as E  # noqa: E402

E._notify = lambda *a, **k: None


def main():
    eng = E.Engine()
    eng.gateway = None

    # chat.context on an empty session
    c0 = eng.chat_context({})
    assert c0["turns"] == 0, c0
    print("ok: chat.context on an empty session")

    # populate a fake conversation (5 turns)
    eng.history = []
    for i in range(5):
        eng.history.append(("user", f"task {i}"))
        eng.history.append(("assistant", f"reply {i} " + "x" * 40))
    c = eng.chat_context({})
    assert c["turns"] == 10, c
    assert c["approx_tokens"] > 0, c
    assert "task 4" in c["summary"], c          # newest user msg surfaces
    print("ok: chat.context reports turns/tokens/last-task")

    # chat.compact keeps the last `keep` verbatim, collapses the rest
    before = len(eng.history)
    r = asyncio.run(eng.chat_compact({"keep": 4}))
    assert r["changed"] is True, r
    assert r["after"] < before, r
    assert len(eng.history) == r["after"], eng.history
    assert eng.history[-1] == ("assistant", "reply 4 " + "x" * 40), eng.history[-1]
    print("ok: chat.compact shrinks history, keeps recent turns")

    # compact on a short history is a no-op
    eng.history = [("user", "hi"), ("assistant", "yo")]
    r2 = asyncio.run(eng.chat_compact({"keep": 6}))
    assert r2["changed"] is False and r2["before"] == r2["after"], r2
    print("ok: chat.compact no-ops a short history")

    # session.tools lists Rhea's real tools
    t = eng.session_tools({})
    names = {x["name"] for x in t["tools"]}
    for want in ("edit_file", "write_file", "run_command", "delete_file", "git_push"):
        assert want in names, (want, names)
    print("ok: session.tools lists Rhea's tools")

    print("\nall context/compact/tools RPC tests passed")


main()
