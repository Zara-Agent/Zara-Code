#!/usr/bin/env python3
"""New server-side RPCs for the extra slash commands: git.push, git.pr (open a
PR via gh), session.models (installed Ollama models), and chat.memory (the
project's CLAUDE.md). All in-process, no model. Each asserts the happy path
where cheap and the graceful fallback when a tool/remote/file is missing — the
TUI must never see a raw crash."""
import os
import subprocess
import sys
import tempfile

os.environ.setdefault("AGENT_DATA_DIR", os.path.expanduser("~/.zara-code/agent_data"))
sys.path.insert(0, os.path.expanduser("~/zara-code/engine"))
sys.path.insert(0, os.path.expanduser("~/Desktop/Zara"))
import zara_code.engine as E  # noqa: E402

E._notify = lambda *a, **k: None


def g(d, *a):
    subprocess.run(["git", *a], cwd=d, check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def write(d, name, text):
    with open(os.path.join(d, name), "w", encoding="utf-8") as f:
        f.write(text)


def new_repo():
    d = tempfile.mkdtemp(prefix="srv-rpc-")
    g(d, "init", "-q")
    g(d, "config", "user.email", "t@t.com")
    g(d, "config", "user.name", "t")
    write(d, "a.txt", "one\n")
    g(d, "add", "-A")
    g(d, "commit", "-qm", "first")
    return d


def main():
    eng = E.Engine()

    # ── git.push ───────────────────────────────────────────────────────────────
    # No remote configured → graceful failure with a message, not an exception.
    eng.cwd = new_repo()
    res = eng.git_push({})
    assert res["ok"] is False, res
    assert res.get("text"), res                     # carries the git error
    print("ok: git.push with no remote is graceful")

    # Outside a repo → friendly note.
    eng.cwd = tempfile.mkdtemp(prefix="notrepo-")
    res = eng.git_push({})
    assert res["ok"] is False and "repo" in res["text"].lower(), res
    print("ok: git.push outside a repo is graceful")

    # ── git.pr (open a PR via gh) ───────────────────────────────────────────────
    # Outside a repo → friendly note (no crash even before gh is consulted).
    res = eng.open_pr({"title": "x"})
    assert res["ok"] is False and "repo" in res["text"].lower(), res
    print("ok: git.pr outside a repo is graceful")

    # In a repo but with gh unavailable/unauthed → ok:False, never raises.
    eng.cwd = new_repo()
    res = eng.open_pr({"title": "add feature"})
    assert res["ok"] is False and res.get("text"), res
    print("ok: git.pr without gh is graceful")

    # ── session.models ──────────────────────────────────────────────────────────
    # Ollama may be down here → must return a dict with a models list and mark
    # the active model, never raise.
    res = eng.list_models({})
    assert isinstance(res.get("models"), list), res
    assert res.get("active") == eng.model, res
    print("ok: session.models returns a (possibly empty) list + active model")

    # ── chat.memory ─────────────────────────────────────────────────────────────
    # A CLAUDE.md in cwd is surfaced with its content + path.
    d = tempfile.mkdtemp(prefix="mem-")
    write(d, "CLAUDE.md", "# Project\nuse pytest\n")
    eng.cwd = d
    res = eng.memory({})
    assert res["exists"] is True, res
    assert "use pytest" in res["text"], res
    assert res["path"].endswith("CLAUDE.md"), res
    print("ok: chat.memory surfaces CLAUDE.md")

    # No CLAUDE.md → exists:False + the path it would live at (so the TUI can
    # offer to create it).
    eng.cwd = tempfile.mkdtemp(prefix="mem-none-")
    res = eng.memory({})
    assert res["exists"] is False, res
    assert res["path"].endswith("CLAUDE.md"), res
    print("ok: chat.memory reports a missing CLAUDE.md")

    print("\nall server-side RPC tests passed")


main()
