#!/usr/bin/env python3
"""Per-turn edit diffs: chat.send surfaces WHAT changed (file + unified diff +
±counts) so the TUI can show every edit Claude-Code-style. Drives the real
gateway.mutation log; no model."""
import os
import sys
import tempfile
import time
from pathlib import Path

proj = tempfile.mkdtemp(prefix="edits-proj-")
os.environ["AGENT_DATA_DIR"] = proj
os.environ["ZARA_WRITE_ALLOW_OUTSIDE"] = "1"

sys.path.insert(0, os.path.expanduser("~/zara-code/engine"))
sys.path.insert(0, os.path.expanduser("~/Desktop/Zara"))
import zara_code.engine as E  # noqa: E402
from gateway.mutation import MutationLog, apply_full_write  # noqa: E402

E._notify = lambda *a, **k: None


def main():
    log = MutationLog(os.path.join(proj, "mutations.jsonl"))
    target = Path(proj) / "a.py"
    target.write_text("x = 1\n", encoding="utf-8")

    t0 = time.time()
    ok, msg = apply_full_write(target, "x = 2\ny = 3\n", log=log, actor="t", summary="edit")
    assert ok, msg

    eng = E.Engine()
    eng.gateway = None
    edits = eng._turn_edits(t0)

    assert len(edits) == 1, edits
    e = edits[0]
    assert e["path"].endswith("a.py"), e
    assert e["added"] >= 1 and e["removed"] >= 1, e
    assert "x = 2" in e["diff"] and "x = 1" in e["diff"], e
    print("ok: _turn_edits surfaces the file + diff + ±counts")

    # edits BEFORE this turn's cutoff are ignored
    later = time.time() + 1
    assert eng._turn_edits(later) == [], "future cutoff must yield no edits"
    print("ok: _turn_edits respects the turn cutoff")

    print("\nall edit-diff tests passed")


main()
