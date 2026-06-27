#!/usr/bin/env python3
"""chat.resume: each turn persists the conversation per-project; /resume reloads
it into a fresh engine (survives a restart). No model, in-process."""
import os
import sys
import tempfile

os.environ.setdefault("AGENT_DATA_DIR", os.path.expanduser("~/.zara-code/agent_data"))
sys.path.insert(0, os.path.expanduser("~/zara-code/engine"))
sys.path.insert(0, os.path.expanduser("~/Desktop/Zara"))
import zara_code.engine as E  # noqa: E402

E._notify = lambda *a, **k: None


def new_engine(cwd, sess_dir):
    eng = E.Engine()
    eng.cwd = cwd
    eng._sessions_dir = sess_dir      # isolate from the real ~/.zara-code
    return eng


def main():
    sess = tempfile.mkdtemp(prefix="zc-sessions-")
    projA = tempfile.mkdtemp(prefix="projA-")
    projB = tempfile.mkdtemp(prefix="projB-")

    # Session 1 in project A: build some history + persist it.
    e1 = new_engine(projA, sess)
    e1.history = [("user", "search the codebase"), ("assistant", "found 3 modules")]
    e1._save_session()

    # Session 2 (fresh engine) in project A: /resume restores it.
    e2 = new_engine(projA, sess)
    assert e2.history == []                     # fresh — not loaded automatically
    r = e2.chat_resume({})
    assert r["ok"] is True, r
    assert len(r["turns"]) == 2, r
    assert r["turns"][0] == {"role": "user", "text": "search the codebase"}, r
    assert e2.history == [("user", "search the codebase"),
                          ("assistant", "found 3 modules")], e2.history
    print("ok: chat.resume restores the saved conversation")

    # Project B has no saved session → graceful.
    e3 = new_engine(projB, sess)
    r2 = e3.chat_resume({})
    assert r2["ok"] is False and not r2["turns"], r2
    print("ok: chat.resume with no saved session is graceful")

    # Sessions are scoped per project (A's history doesn't leak to B).
    e3.history = [("user", "b only")]
    e3._save_session()
    assert new_engine(projA, sess).chat_resume({})["turns"][0]["text"] == "search the codebase"
    print("ok: saved sessions are scoped per project")

    print("\nall resume tests passed")


main()
