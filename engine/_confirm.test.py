#!/usr/bin/env python3
"""Unit-test the engine's confirm machinery in-process (no model, no subprocess):
prove a declined PATH is not re-asked within a turn, and 'always' auto-approves."""
import asyncio, os, sys
os.environ.setdefault("AGENT_DATA_DIR", os.path.expanduser("~/.zara-code/agent_data"))
sys.path.insert(0, os.path.expanduser("~/zara-code/engine"))
sys.path.insert(0, os.path.expanduser("~/Desktop/Zara"))
import zara_code.engine as E

requests = []
E._notify = lambda method, params: requests.append((method, params)) if method == "confirm.request" else None

async def main():
    eng = E.Engine()
    eng._declined_paths = set()  # fresh turn

    # 1) decline a path → confirm() returns False; a SECOND confirm() for the
    #    same path must NOT emit a new request (auto-declined).
    async def decline_then_check():
        # first ask
        t1 = asyncio.create_task(eng.confirm("write_file", "a.py", "diff"))
        await asyncio.sleep(0.05)
        assert len(requests) == 1, requests
        cid = requests[0][1]["id"]
        eng.confirm_respond({"id": cid, "decision": "no"})
        assert (await t1) is False
        # second ask, same path → no new request, immediate False
        r2 = await eng.confirm("write_file", "a.py", "diff")
        assert r2 is False
        assert len(requests) == 1, f"re-asked! {requests}"
    await decline_then_check()

    # 2) 'always' → auto_approve, later confirm() returns True with no request.
    requests.clear()
    eng._auto_approve = False
    t = asyncio.create_task(eng.confirm("write_file", "b.py", "diff"))
    await asyncio.sleep(0.05)
    eng.confirm_respond({"id": requests[0][1]["id"], "decision": "always"})
    assert (await t) is True
    n_before = len(requests)
    assert (await eng.confirm("write_file", "c.py", "diff")) is True
    assert len(requests) == n_before, "always should not prompt again"

    print("ok: declined path asked exactly once; 'always' auto-approves rest")

asyncio.run(main())
