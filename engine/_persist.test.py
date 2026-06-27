#!/usr/bin/env python3
"""Persisted per-project allow-rules survive a 'new session' and are scoped
per project. No model, in-process."""
import asyncio, os, sys, tempfile
os.environ.setdefault("AGENT_DATA_DIR", os.path.expanduser("~/.zara-code/agent_data"))
sys.path.insert(0, os.path.expanduser("~/zara-code/engine"))
sys.path.insert(0, os.path.expanduser("~/Desktop/Zara"))
import zara_code.engine as E
E._notify = lambda *a, **k: None

perms_file = tempfile.mktemp(suffix="-perms.json")
projA = tempfile.mkdtemp(prefix="projA-")
projB = tempfile.mkdtemp(prefix="projB-")


def new_engine(cwd):
    eng = E.Engine()
    eng._perms_path = perms_file          # isolate from the real ~/.zara-code
    eng.cwd = cwd
    eng.allow_cmds = set(eng._load_project_allow())
    return eng


async def allow_cmd(eng, cmd):
    """Drive a command confirm with decision='always'."""
    reqs = []
    E._notify = lambda m, p: reqs.append(p) if m == "confirm.request" else None
    eng.set_mode({"mode": "normal"})
    t = asyncio.create_task(eng.confirm("run_command", cmd, "preview"))
    await asyncio.sleep(0.02)
    eng.confirm_respond({"id": reqs[0]["id"], "decision": "always"})
    assert (await t) is True


async def main():
    # Session 1 in project A: always-allow pytest.
    e1 = new_engine(projA)
    await allow_cmd(e1, "pytest tests/x.py -q")
    assert "pytest" in e1.allow_cmds

    # Session 2 (fresh Engine) in project A: pytest is remembered from disk.
    e2 = new_engine(projA)
    assert "pytest" in e2.allow_cmds, e2.allow_cmds
    # …and a remembered command auto-approves with NO prompt.
    reqs = []
    E._notify = lambda m, p: reqs.append(p) if m == "confirm.request" else None
    ok = await e2.confirm("run_command", "pytest again", "preview")
    assert ok is True and reqs == [], "remembered command must not prompt"
    print("ok: allow-rule persists across sessions (same project)")

    # Project B does NOT inherit project A's rules.
    e3 = new_engine(projB)
    assert "pytest" not in e3.allow_cmds, e3.allow_cmds
    print("ok: rules are scoped per project")

    # Clear revokes in memory AND on disk.
    e2.clear_perms({"program": "pytest"})
    assert "pytest" not in e2.allow_cmds
    e4 = new_engine(projA)
    assert "pytest" not in e4.allow_cmds, "revoke must persist"
    print("ok: clear revokes and persists")

    # mode is NOT persisted (safety).
    e2.set_mode({"mode": "bypass"})
    e5 = new_engine(projA)
    assert e5.mode == "normal", "mode must reset each session"
    print("ok: permission mode is not persisted (resets to normal)")

asyncio.run(main())
