#!/usr/bin/env python3
"""Permission modes + command approval (no model, in-process)."""
import asyncio, os, sys
os.environ.setdefault("AGENT_DATA_DIR", os.path.expanduser("~/.zara-code/agent_data"))
sys.path.insert(0, os.path.expanduser("~/zara-code/engine"))
sys.path.insert(0, os.path.expanduser("~/Desktop/Zara"))
import zara_code.engine as E

reqs = []
E._notify = lambda m, p: reqs.append((m, p)) if m == "confirm.request" else None


async def ask(eng, name, target):
    """Drive one confirm() and return (approved, was_prompted)."""
    reqs.clear()
    task = asyncio.create_task(eng.confirm(name, target, "preview"))
    await asyncio.sleep(0.02)
    prompted = len(reqs) == 1
    return task, prompted


async def main():
    import tempfile
    eng = E.Engine()
    eng._perms_path = tempfile.mktemp(suffix="-perms.json")   # don't touch real ~/.zara-code

    # set_mode validates.
    assert eng.set_mode({"mode": "bogus"})["mode"] == "normal"
    assert eng.set_mode({"mode": "bypass"})["mode"] == "bypass"

    # bypass: nothing prompts.
    t, p = await ask(eng, "edit_file", "a.py"); assert (await t) is True and not p
    t, p = await ask(eng, "run_command", "pytest -q"); assert (await t) is True and not p

    # normal: both prompt.
    eng.set_mode({"mode": "normal"})
    t, p = await ask(eng, "edit_file", "a.py"); assert p, "edit should prompt"
    eng.confirm_respond({"id": reqs[0][1]["id"], "decision": "yes"}); assert (await t) is True
    t, p = await ask(eng, "run_command", "ls"); assert p, "command should prompt"
    eng.confirm_respond({"id": reqs[0][1]["id"], "decision": "no"}); assert (await t) is False
    print("ok: bypass skips, normal prompts both")

    # auto-edits: edits auto-approve, commands still prompt.
    eng.set_mode({"mode": "auto-edits"})
    t, p = await ask(eng, "edit_file", "b.py"); assert (await t) is True and not p, "edit auto in auto-edits"
    t, p = await ask(eng, "run_command", "pytest"); assert p, "command still prompts in auto-edits"
    eng.confirm_respond({"id": reqs[0][1]["id"], "decision": "yes"}); assert (await t) is True
    print("ok: auto-edits auto-approves edits, still asks commands")

    # command 'always' → sticky allow by program; next same-prog auto-approves.
    eng.set_mode({"mode": "normal"})
    t, p = await ask(eng, "run_command", "pytest tests/x.py -q"); assert p
    eng.confirm_respond({"id": reqs[0][1]["id"], "decision": "always"}); assert (await t) is True
    assert "pytest" in eng.allow_cmds
    t, p = await ask(eng, "run_command", "pytest other.py"); assert (await t) is True and not p, "same prog auto"
    t, p = await ask(eng, "run_command", "rm -rf /"); assert p, "different prog still prompts"
    eng.confirm_respond({"id": reqs[0][1]["id"], "decision": "no"}); assert (await t) is False
    print("ok: command 'always' sticks per-program")

    # plan mode flag flows into chat_send context.
    seen = {}
    class FakeRes:  output, files, status = "plan: do X", [], "success"
    class FakeRhea:
        async def run_task(self, m, context=None, chat_id=0):
            seen.update(context or {}); return FakeRes()
    eng.rhea = FakeRhea(); eng.gateway = object()
    eng.set_mode({"mode": "plan"})
    await eng.chat_send({"message": "add a feature"})
    assert seen.get("plan_mode") is True, "plan_mode must reach run_task"
    eng.set_mode({"mode": "normal"})
    await eng.chat_send({"message": "again"})
    assert seen.get("plan_mode") is False
    print("ok: plan mode flows to run_task context")

asyncio.run(main())
