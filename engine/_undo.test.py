#!/usr/bin/env python3
"""edit.undo / edit.redo RPCs: revert Rhea's last file edit and re-apply it.
No model. Drives the REAL gateway.mutation log (AGENT_DATA_DIR/mutations.jsonl)
so the engine's own log resolution is exercised, not mocked."""
import os
import sys
import tempfile
from pathlib import Path

proj = tempfile.mkdtemp(prefix="undo-proj-")
# Isolate the mutation log here, and let the guarded writer touch a temp file
# that lives outside any project dir.
os.environ["AGENT_DATA_DIR"] = proj
os.environ["ZARA_WRITE_ALLOW_OUTSIDE"] = "1"

sys.path.insert(0, os.path.expanduser("~/zara-code/engine"))
sys.path.insert(0, os.path.expanduser("~/Desktop/Zara"))
import zara_code.engine as E  # noqa: E402
from gateway.mutation import MutationLog, apply_full_write  # noqa: E402

E._notify = lambda *a, **k: None


def main():
    log = MutationLog(os.path.join(proj, "mutations.jsonl"))
    target = Path(proj) / "a.txt"
    target.write_text("v1\n", encoding="utf-8")

    # An edit through the guarded writer → backs up "v1", logs the mutation.
    ok, msg = apply_full_write(target, "v2\n", log=log, actor="test", summary="edit")
    assert ok, msg
    assert target.read_text() == "v2\n"

    eng = E.Engine()
    eng.gateway = None       # no real gateway → _mutation_log falls back to AGENT_DATA_DIR

    # /undo → back to v1; v2 captured onto the redo stack
    r = eng.edit_undo({})
    assert r["ok"] is True, r
    assert target.read_text() == "v1\n", target.read_text()
    print("ok: edit.undo reverts the last edit")

    # /redo → back to v2
    r2 = eng.edit_redo({})
    assert r2["ok"] is True, r2
    assert target.read_text() == "v2\n", target.read_text()
    print("ok: edit.redo re-applies it")

    # nothing left to redo
    r3 = eng.edit_redo({})
    assert r3["ok"] is False and "nothing" in r3["text"].lower(), r3
    print("ok: edit.redo on an empty stack is graceful")

    # /undo with an empty log → graceful, not a crash
    empty_dir = tempfile.mkdtemp(prefix="undo-empty-")
    os.environ["AGENT_DATA_DIR"] = empty_dir
    eng2 = E.Engine()
    eng2.gateway = None
    assert eng2.edit_undo({})["ok"] is False
    print("ok: edit.undo with nothing to undo is graceful")

    print("\nall undo/redo RPC tests passed")


main()
