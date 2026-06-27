#!/usr/bin/env python3
"""git.diff / git.commit / git.log RPCs operate on the session cwd. No model,
in-process. Exercises the happy path against a throwaway repo plus the
graceful no-repo fallback."""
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
    d = tempfile.mkdtemp(prefix="git-rpc-")
    g(d, "init", "-q")
    g(d, "config", "user.email", "t@t.com")
    g(d, "config", "user.name", "t")
    write(d, "a.txt", "one\n")
    g(d, "add", "-A")
    g(d, "commit", "-qm", "first")
    return d


def main():
    d = new_repo()
    eng = E.Engine()
    eng.cwd = d

    # a working change shows in /diff
    write(d, "a.txt", "one\ntwo\n")
    out = eng.git_diff({})
    assert out["repo"] is True, out
    assert "two" in out["text"], out
    print("ok: git.diff shows working changes")

    # /commit stages all + commits, returns hash + subject
    res = eng.git_commit({"message": "add two"})
    assert res["ok"] is True and res.get("hash"), res
    assert res["subject"] == "add two", res
    print("ok: git.commit commits staged changes")

    # a clean tree → ok:False with a friendly note (not a crash)
    res2 = eng.git_commit({"message": "noop"})
    assert res2["ok"] is False and "nothing" in res2["text"].lower(), res2
    print("ok: git.commit reports a clean tree")

    # /log lists commits, both subjects present
    log = eng.git_log({})
    assert log["repo"] is True, log
    assert "add two" in log["text"] and "first" in log["text"], log
    print("ok: git.log lists recent commits")

    # non-repo cwd → friendly, not a crash
    eng.cwd = tempfile.mkdtemp(prefix="notrepo-")
    nd = eng.git_diff({})
    assert nd["repo"] is False, nd
    print("ok: git.diff outside a repo is graceful")

    print("\nall git RPC tests passed")


main()
