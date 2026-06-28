#!/usr/bin/env python3
"""zara-code engine — a JSON-RPC 2.0 server over stdio.

The JS/Ink TUI spawns this process and talks line-delimited JSON-RPC over
stdin/stdout (the same transport Claude Code uses for local MCP servers). The
engine reuses the **shared Zara core** (gateway + agents) in-process: it drives
**Rhea** (the `CodingAgent`, same system prompt as on Discord) to do real
read→edit→verify coding work, on a local Ollama model — one model at a time.

zara-code stays a SEPARATE product: it only *imports* the shared core; it never
touches zara-desktop. The core is reused, not copied.

Protocol (one JSON object per line):
  → {"jsonrpc":"2.0","id":1,"method":"session.start","params":{"model":..,"cwd":..,"agents":false}}
  ← {"jsonrpc":"2.0","id":1,"result":{"session_id":"..","model":"..","agent":"Rhea"}}
  → {"jsonrpc":"2.0","id":2,"method":"chat.send","params":{"message":".."}}
  ← {"jsonrpc":"2.0","method":"stream.status","params":{"state":"working","text":".."}}   (notification)
  ← {"jsonrpc":"2.0","id":2,"result":{"text":"..","status":"success","edited":[..]}}
  → {"jsonrpc":"2.0","id":3,"method":"shutdown"}
"""
from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
import traceback

# ── locate + configure the shared Zara core BEFORE importing it ───────────────
ZARA_REPO = os.environ.get("ZARA_REPO", os.path.expanduser("~/Desktop/Zara"))
if os.path.isdir(ZARA_REPO) and ZARA_REPO not in sys.path:
    sys.path.insert(0, ZARA_REPO)

# zara-code gets its OWN data dir (don't share the orb's) and its own default
# coding model — Rhea reads CODING_MODEL from core.config, so set it here to a
# local coder. Override with ZARA_CODE_MODEL.
os.environ.setdefault("AGENT_DATA_DIR", os.path.expanduser("~/.zara-code/agent_data"))
# Prompt-based tool calls only (no native Ollama `tools`). Small coder models
# like qwen2.5-coder DON'T reliably trigger Ollama's native tool-call parsing —
# they emit the call as plain JSON in `content` (tool_calls=null). Worse, when
# native tool specs AND the Hermes prompt are both present the formats conflict
# and the model emits malformed JSON (extra braces) + a hallucinated
# <tool_response>, so the parser fires NOTHING and no edits happen. Hermes-
# prompt-only makes the same model emit a clean ```json fence the parser
# handles. This is the engine's own process, so it never touches the orb.
os.environ.setdefault("OLLAMA_NATIVE_TOOLS", "0")
# Let Rhea install packages she needs (e.g. pytest) via run_command's
# `pip install …`. safe_exec adds --user --break-system-packages on PEP-668
# systems so it stays isolated in ~/.local. zara-code edits real projects, so
# this is expected; the orb (separate process) keeps installs OFF by default.
os.environ.setdefault("ZARA_EXEC_ALLOW_INSTALL", "1")
# Default coder model: qwen2.5-coder converges Rhea's verify loop cleanly.
# prism-coder:2b is faster but over-loops on the multi-step coding loop.
# Override with ZARA_CODE_MODEL (or per-session via session.start {model}).
_CODE_MODEL = os.environ.get("ZARA_CODE_MODEL", "qwen2.5-coder:latest")
os.environ["CODING_MODEL"] = _CODE_MODEL


# ── JSON-RPC plumbing (line-delimited JSON on stdout) ─────────────────────────
_OUT_LOCK = asyncio.Lock()


def _write(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def _result(req_id, result) -> None:
    _write({"jsonrpc": "2.0", "id": req_id, "result": result})


def _error(req_id, code: int, message: str, data=None) -> None:
    err = {"code": code, "message": message}
    if data is not None:
        err["data"] = data
    _write({"jsonrpc": "2.0", "id": req_id, "error": err})


def _notify(method: str, params: dict) -> None:
    _write({"jsonrpc": "2.0", "method": method, "params": params})


# ── engine state ──────────────────────────────────────────────────────────────
class Engine:
    def __init__(self) -> None:
        self.gateway = None
        self.rhea = None
        self.model = _CODE_MODEL
        self.cwd = os.getcwd()
        self.session_id = "zc-1"
        # Permission/confirm state. Each pending action (edit or command) gets
        # an id mapped to a Future the run_task coroutine awaits; the TUI answers
        # via confirm.respond. "always" flips auto_approve (edits) or adds the
        # program to allow_cmds (commands) so the rest of the session/turn runs
        # without asking.
        self._confirms: dict[int, asyncio.Future] = {}
        self._confirm_meta: dict[int, tuple[str, str]] = {}   # id -> (tool, target)
        self._declined_paths: set[str] = set()
        self._confirm_id = 0
        self._auto_approve = False
        # Permission MODE (Claude-Code style, cycled via shift+tab in the TUI):
        #   normal     — ask before edits AND commands
        #   auto-edits — auto-approve edits, still ask before commands
        #   plan       — read-only: edits/commands are blocked, Rhea only plans
        #   bypass     — approve everything, no prompts (YOLO)
        self.mode = "normal"
        # Sticky "always allow" command programs (first token): e.g. once you
        # allow `pytest`, future `pytest …` runs don't re-ask. Persisted to disk
        # PER PROJECT (so allowing `rm` in one repo doesn't leak to another) and
        # reloaded on session_start. The MODE is deliberately NOT persisted — a
        # sticky `bypass` across launches would be a footgun.
        self.allow_cmds: set[str] = set()
        self._perms_path = os.path.join(
            os.path.expanduser("~/.zara-code"), "permissions.json")
        # Per-project saved conversations (TUI /resume). One file per project,
        # keyed by a hash of the cwd; written each turn, reloaded on /resume.
        self._sessions_dir = os.path.join(
            os.path.expanduser("~/.zara-code"), "sessions")
        # Multi-turn memory: a clean (role, text) transcript of prior turns,
        # rehydrated into Rhea each turn so she remembers the conversation
        # ("search the codebase" → "now improve it"). Internal verify/nudge
        # turns are NOT recorded here — only the user msg + final reply.
        self.history: list[tuple[str, str]] = []
        self._history_cap = 24          # ~12 turns; Session trims further
        # Redo stack for /undo → /redo: each /undo captures the reverted file's
        # post-edit content (path, bytes) so /redo can write it back. In-memory
        # only — not persisted across engine restarts.
        self._redo: list[tuple[str, bytes]] = []

    async def session_start(self, params: dict) -> dict:
        self.model = params.get("model") or self.model
        os.environ["CODING_MODEL"] = self.model
        self.cwd = params.get("cwd") or self.cwd
        try:
            os.chdir(self.cwd)
        except OSError:
            pass
        # Anchor the write-jail to the USER's project, not the Zara repo. Must be
        # set BEFORE the core imports below (safe_exec reads PROJECT_DIR at import
        # time). One project per engine process — the TUI spawns one per repo.
        os.environ["ZARA_PROJECT_DIR"] = self.cwd
        # Load this project's persisted "always allow" command rules.
        self.allow_cmds = set(self._load_project_allow())

        from gateway.gateway import Gateway, GatewayConfig, ollama_llm
        from agents.coding_agent import CodingAgent
        from core.config import OLLAMA_URL

        cfg = GatewayConfig(
            model=self.model, temperature=0.2,
            num_ctx=int(os.environ.get("ZARA_CODE_NUM_CTX", "32768")),
            max_tool_rounds=14, owner="Owner")
        llm = await ollama_llm(OLLAMA_URL)
        self.gateway = Gateway(cfg, llm)
        self.rhea = CodingAgent()           # ships by default; same system prompt
        return {"session_id": self.session_id, "model": self.model,
                "agent": "Rhea", "cwd": self.cwd}

    def set_model(self, params: dict) -> dict:
        """Switch the coder model mid-session (TUI /model). Takes effect on the
        next task — run_task reads the model from context each turn, so no
        rebuild needed."""
        m = (params.get("model") or "").strip()
        if m:
            self.model = m
            os.environ["CODING_MODEL"] = m
        return {"model": self.model}

    _MODES = ("normal", "auto-edits", "plan", "bypass")

    def set_mode(self, params: dict) -> dict:
        """Set the permission mode (TUI shift+tab). Returns the active mode."""
        m = (params.get("mode") or "").strip().lower()
        if m in self._MODES:
            self.mode = m
        return {"mode": self.mode}

    @staticmethod
    def _prog(cmd: str) -> str:
        """The program a command runs — its first token (e.g. 'pytest')."""
        parts = (cmd or "").strip().split()
        return parts[0] if parts else ""

    # ── persisted per-project allow-rules ─────────────────────────────────────
    def _project_key(self) -> str:
        try:
            return os.path.realpath(self.cwd)
        except Exception:  # noqa: BLE001
            return self.cwd

    def _read_perms(self) -> dict:
        """The whole permissions file ({"projects": {path: {allow_cmds: [...]}}}).
        Best-effort — a missing/corrupt file just means no saved rules."""
        try:
            with open(self._perms_path, encoding="utf-8") as f:
                data = json.load(f)
            return data if isinstance(data, dict) else {}
        except (FileNotFoundError, ValueError, OSError):
            return {}

    def _load_project_allow(self) -> list:
        proj = self._read_perms().get("projects", {}).get(self._project_key(), {})
        cmds = proj.get("allow_cmds", []) if isinstance(proj, dict) else []
        return [str(c) for c in cmds if c]

    def _persist_allow(self) -> None:
        """Write this project's allow_cmds back to disk (atomic). Other projects'
        rules are preserved."""
        data = self._read_perms()
        projects = data.setdefault("projects", {})
        if not isinstance(projects, dict):
            projects = data["projects"] = {}
        projects[self._project_key()] = {"allow_cmds": sorted(self.allow_cmds)}
        try:
            os.makedirs(os.path.dirname(self._perms_path), exist_ok=True)
            tmp = self._perms_path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(data, f, indent=2)
            os.replace(tmp, self._perms_path)
        except OSError:
            pass  # persistence is best-effort; the in-memory rule still holds

    def list_perms(self, params: dict) -> dict:
        """Return the active always-allow command programs for this project."""
        return {"allow_cmds": sorted(self.allow_cmds), "project": self._project_key()}

    def clear_perms(self, params: dict) -> dict:
        """Revoke a specific allowed program (params['program']) or all of them,
        in memory AND on disk."""
        prog = (params.get("program") or "").strip()
        if prog:
            self.allow_cmds.discard(prog)
        else:
            self.allow_cmds = set()
        self._persist_allow()
        return {"allow_cmds": sorted(self.allow_cmds)}

    async def confirm(self, name: str, target: str, preview: str) -> bool:
        """Permission gate for a pending action (edit or run_command). Honors
        the current mode and sticky allow-rules; otherwise emits a
        confirm.request and awaits the TUI's confirm.respond.

          bypass     → always allow
          edits in auto-edits / after a turn 'always' → allow without asking
          commands whose program is in allow_cmds → allow without asking
          a path declined this turn → stay denied (don't re-ask)
        """
        if self.mode == "bypass":
            return True
        is_cmd = (name == "run_command")
        if is_cmd:
            if self._prog(target) in self.allow_cmds:
                return True
        else:
            if self.mode == "auto-edits" or self._auto_approve:
                return True
            if target and target in self._declined_paths:
                return False
        self._confirm_id += 1
        cid = self._confirm_id
        fut: asyncio.Future = asyncio.get_event_loop().create_future()
        self._confirms[cid] = fut
        self._confirm_meta[cid] = (name, target)
        _notify("confirm.request",
                {"id": cid, "tool": name, "path": target, "preview": preview,
                 "kind": "command" if is_cmd else "edit"})
        try:
            return bool(await fut)
        finally:
            self._confirms.pop(cid, None)
            self._confirm_meta.pop(cid, None)

    def confirm_respond(self, params: dict) -> dict:
        """Answer a confirm.request: 'yes' | 'no' | 'always'. 'always' on an
        edit auto-approves the rest of the turn; on a command it adds that
        program to the session allow-list so it never re-asks."""
        cid = params.get("id")
        decision = (params.get("decision") or "").strip().lower()
        tool, target = self._confirm_meta.get(cid, ("", ""))
        if decision in ("always", "all", "a"):
            approve = True
            if tool == "run_command":
                prog = self._prog(target)
                if prog:
                    self.allow_cmds.add(prog)
                    self._persist_allow()      # remember across sessions
            else:
                self._auto_approve = True
        else:
            approve = decision in ("yes", "y", "approve", "apply", "true")
            if not approve and tool != "run_command" and target:
                self._declined_paths.add(target)   # don't re-ask this file this turn
        fut = self._confirms.get(cid)
        if fut is not None and not fut.done():
            fut.set_result(approve)
        return {"ok": True}

    async def chat_send(self, params: dict) -> dict:
        message = (params.get("message") or "").strip()
        if not message:
            return {"text": "", "status": "empty"}
        if self.rhea is None or self.gateway is None:
            await self.session_start({})
        # Fresh approval state per turn — "always" and per-file declines
        # shouldn't leak across tasks.
        self._auto_approve = False
        self._declined_paths = set()
        _notify("stream.status", {"state": "working", "text": "thinking…"})
        import time as _time
        _t0 = _time.time()          # cutoff for collecting THIS turn's edit diffs
        # Live step stream: the coding agent calls this for every action it
        # takes ("reading X…", "edited Y", "ran pytest"). Forward each as a
        # stream.step notification so the TUI can show Rhea working in realtime.
        def _on_progress(step: str) -> None:
            _notify("stream.step", {"text": str(step)})
        # Live task checklist: Rhea's update_todos tool pushes its list here;
        # forward it to the TUI as a todos.update notification.
        def _on_todos(todos) -> None:
            _notify("todos.update", {"todos": todos})
        result = await self.rhea.run_task(
            message,
            context={"gateway": self.gateway, "on_progress": _on_progress,
                     "model": self.model, "confirm": self.confirm,
                     "history": list(self.history),
                     "plan_mode": self.mode == "plan",
                     "on_todos": _on_todos},
            chat_id=0)
        text = (getattr(result, "output", None) or "").strip()
        files = list(getattr(result, "files", None) or [])
        status = getattr(result, "status", "success")
        # Record this turn so the next one has context. Keep it clean: the
        # user's message + Rhea's final reply only (no internal nudges).
        self.history.append(("user", message))
        if text:
            self.history.append(("assistant", text))
        if len(self.history) > self._history_cap:
            self.history = self.history[-self._history_cap:]
        self._save_session()        # persist so /resume can restore it
        return {"text": text, "status": status, "edited": files,
                "edits": self._turn_edits(_t0)}   # per-file diffs for the TUI

    def reset(self, params: dict) -> dict:
        """Clear the conversation memory (TUI /clear). Rhea starts fresh."""
        self.history = []
        return {"ok": True}

    # ── session persistence (TUI /resume) ──────────────────────────────────────
    def _session_path(self) -> str:
        import hashlib
        h = hashlib.sha1(self._project_key().encode("utf-8")).hexdigest()[:16]
        return os.path.join(self._sessions_dir, f"{h}.json")

    def _save_session(self) -> None:
        """Persist this project's conversation so /resume can restore it later.
        Best-effort — a failed write just means /resume finds nothing."""
        try:
            os.makedirs(self._sessions_dir, exist_ok=True)
            with open(self._session_path(), "w", encoding="utf-8") as f:
                json.dump({"cwd": self.cwd, "history": self.history}, f)
        except OSError:
            pass

    def chat_resume(self, params: dict) -> dict:
        """Reload the saved conversation for this project (TUI /resume)."""
        try:
            with open(self._session_path(), encoding="utf-8") as f:
                data = json.load(f)
        except (FileNotFoundError, ValueError, OSError):
            return {"ok": False, "turns": [], "text": "no saved session for this project"}
        hist = [(str(r), str(t)) for r, t in (data.get("history") or []) if t]
        self.history = hist[-self._history_cap:]
        return {"ok": True,
                "turns": [{"role": r, "text": t} for r, t in self.history]}

    # ── git RPCs (TUI /diff, /commit, /log) ────────────────────────────────────
    def _is_git_repo(self) -> bool:
        r = subprocess.run(["git", "rev-parse", "--is-inside-work-tree"],
                           cwd=self.cwd, capture_output=True, text=True)
        return r.returncode == 0 and r.stdout.strip() == "true"

    def git_diff(self, params: dict) -> dict:
        """`git status -s` + `git diff` in the session cwd (TUI /diff)."""
        if not self._is_git_repo():
            return {"repo": False, "text": "(not a git repository)"}
        status = subprocess.run(["git", "status", "-s"], cwd=self.cwd,
                                capture_output=True, text=True).stdout
        diff = subprocess.run(["git", "diff"], cwd=self.cwd,
                              capture_output=True, text=True).stdout
        parts = [p.rstrip() for p in (status, diff) if p.strip()]
        return {"repo": True, "text": "\n".join(parts) or "(working tree clean)"}

    def git_commit(self, params: dict) -> dict:
        """Stage everything and commit (TUI /commit [msg])."""
        if not self._is_git_repo():
            return {"ok": False, "text": "(not a git repository)"}
        msg = (params.get("message") or "").strip() or "zara-code: snapshot"
        subprocess.run(["git", "add", "-A"], cwd=self.cwd,
                       capture_output=True, text=True)
        if subprocess.run(["git", "diff", "--cached", "--quiet"],
                          cwd=self.cwd).returncode == 0:
            return {"ok": False, "text": "nothing to commit (working tree clean)"}
        c = subprocess.run(["git", "commit", "-m", msg], cwd=self.cwd,
                           capture_output=True, text=True)
        if c.returncode != 0:
            return {"ok": False, "text": (c.stderr or c.stdout).strip()}
        h = subprocess.run(["git", "rev-parse", "--short", "HEAD"], cwd=self.cwd,
                           capture_output=True, text=True).stdout.strip()
        return {"ok": True, "hash": h, "subject": msg}

    def git_log(self, params: dict) -> dict:
        """Recent commits, newest first (TUI /log)."""
        if not self._is_git_repo():
            return {"repo": False, "text": "(not a git repository)"}
        n = int(params.get("n") or 10)
        out = subprocess.run(["git", "log", f"-{n}", "--oneline"], cwd=self.cwd,
                             capture_output=True, text=True).stdout
        return {"repo": True, "text": out.rstrip() or "(no commits yet)"}

    def git_push(self, params: dict) -> dict:
        """Push the current branch, setting upstream on first push (TUI /push)."""
        if not self._is_git_repo():
            return {"ok": False, "text": "(not a git repository)"}
        branch = subprocess.run(["git", "rev-parse", "--abbrev-ref", "HEAD"],
                                cwd=self.cwd, capture_output=True, text=True).stdout.strip()
        # -u origin HEAD works whether or not an upstream is set yet.
        p = subprocess.run(["git", "push", "-u", "origin", "HEAD"], cwd=self.cwd,
                           capture_output=True, text=True)
        if p.returncode != 0:
            return {"ok": False, "text": (p.stderr or p.stdout).strip()
                    or "git push failed"}
        return {"ok": True, "text": f"pushed {branch} → origin\n"
                + (p.stderr or p.stdout).strip()}

    def open_pr(self, params: dict) -> dict:
        """Open a PR for the current branch via the gh CLI (TUI /pr [title])."""
        if not self._is_git_repo():
            return {"ok": False, "text": "(not a git repository)"}
        title = (params.get("title") or "").strip()
        cmd = ["gh", "pr", "create", "--fill"]
        if title:
            cmd = ["gh", "pr", "create", "--title", title, "--body", ""]
        try:
            p = subprocess.run(cmd, cwd=self.cwd, capture_output=True, text=True)
        except FileNotFoundError:
            return {"ok": False, "text": "gh CLI not installed (https://cli.github.com)"}
        if p.returncode != 0:
            return {"ok": False, "text": (p.stderr or p.stdout).strip()
                    or "gh pr create failed"}
        url = (p.stdout or "").strip().splitlines()[-1] if p.stdout.strip() else ""
        return {"ok": True, "url": url, "text": url or "PR opened"}

    def list_models(self, params: dict) -> dict:
        """Installed Ollama models + the active one (TUI /models). Never raises:
        if Ollama is unreachable the list is just empty."""
        models: list[dict] = []
        try:
            import requests
            from core.config import OLLAMA_URL
            r = requests.get(f"{OLLAMA_URL.rstrip('/')}/api/tags", timeout=5)
            if r.status_code == 200:
                models = [{"name": m.get("name", "")}
                          for m in (r.json().get("models") or [])]
        except Exception:  # noqa: BLE001
            models = []
        return {"models": models, "active": self.model}

    def memory(self, params: dict) -> dict:
        """The project's CLAUDE.md — content + path (TUI /memory). When absent,
        report the path it would live at so the TUI can offer to create it."""
        from pathlib import Path
        path = Path(self.cwd) / "CLAUDE.md"
        if path.exists():
            try:
                text = path.read_text(encoding="utf-8", errors="replace")
            except OSError as e:
                return {"exists": True, "path": str(path), "text": f"(unreadable: {e})"}
            return {"exists": True, "path": str(path), "text": text}
        return {"exists": False, "path": str(path), "text": ""}

    # ── edit undo/redo (TUI /undo, /redo) ──────────────────────────────────────
    def _mutation_log(self):
        """The same append-only mutation log the gateway's edit tools write to.
        Falls back to AGENT_DATA_DIR/mutations.jsonl when no gateway is built."""
        from gateway.mutation import MutationLog
        if self.gateway is not None and getattr(self.gateway, "mutation_log", None):
            return self.gateway.mutation_log
        data_dir = os.environ.get(
            "AGENT_DATA_DIR", os.path.expanduser("~/.zara-code/agent_data"))
        return MutationLog(os.path.join(data_dir, "mutations.jsonl"))

    @staticmethod
    def _last_undoable(log) -> dict | None:
        """Newest successful file mutation that still has a backup on disk —
        skipping rollback records (so repeated /undo walks back, not in circles)."""
        from pathlib import Path
        cands = []
        for rec in log.recent(limit=1000):
            if str(rec.get("kind", "")).startswith("rollback"):
                continue
            if not rec.get("success"):
                continue
            backup = rec.get("backup")
            if not backup or not Path(backup).exists():
                continue
            cands.append(rec)
        if not cands:
            return None
        cands.sort(key=lambda r: r.get("ts", 0), reverse=True)
        return cands[0]

    def _turn_edits(self, since_ts: float) -> list[dict]:
        """Per-file diffs for edits made since `since_ts` (one turn). Net change
        per file: earliest backup (pre-turn original) vs current content — so the
        TUI can show every edit with a diff + ±counts, Claude-Code style."""
        import difflib
        from pathlib import Path
        try:
            log = self._mutation_log()
            recs = [r for r in log.recent(limit=80)
                    if r.get("ts", 0) >= since_ts and r.get("success")
                    and r.get("kind") in ("edit_file", "write_file", "delete_file")]
        except Exception:  # noqa: BLE001
            return []
        first_backup: dict[str, str] = {}
        kind_of: dict[str, str] = {}
        for r in sorted(recs, key=lambda r: r.get("ts", 0)):
            p = r.get("path", "")
            if not p:
                continue
            first_backup.setdefault(p, r.get("backup"))
            kind_of[p] = r.get("kind", "edit_file")
        out = []
        for p, backup in first_backup.items():
            try:
                old = (Path(backup).read_text(encoding="utf-8", errors="replace")
                       if backup and Path(backup).exists() else "")
            except OSError:
                old = ""
            try:
                new = (Path(p).read_text(encoding="utf-8", errors="replace")
                       if Path(p).exists() else "")
            except OSError:
                new = ""
            if old == new:
                continue
            diff = list(difflib.unified_diff(
                old.splitlines(), new.splitlines(),
                fromfile="a/" + os.path.basename(p),
                tofile="b/" + os.path.basename(p), lineterm=""))
            added = sum(1 for ln in diff if ln.startswith("+") and not ln.startswith("+++"))
            removed = sum(1 for ln in diff if ln.startswith("-") and not ln.startswith("---"))
            out.append({"path": p, "kind": kind_of.get(p, "edit_file"),
                        "added": added, "removed": removed,
                        "diff": "\n".join(diff[:60])})
        return out

    def edit_undo(self, params: dict) -> dict:
        """Revert Rhea's most recent file edit (TUI /undo). Captures the current
        content first so /redo can re-apply it."""
        from pathlib import Path
        from gateway.mutation import rollback_to_backup
        log = self._mutation_log()
        rec = self._last_undoable(log)
        if rec is None:
            return {"ok": False, "text": "nothing to undo"}
        target = rec["path"]
        try:
            current = Path(target).read_bytes() if Path(target).exists() else b""
        except OSError:
            current = b""
        ok, msg = rollback_to_backup(
            target, log, actor="zara-code", summary="TUI /undo")
        if not ok:
            return {"ok": False, "text": msg}
        self._redo.append((target, current))
        return {"ok": True, "path": target,
                "text": f"reverted {os.path.basename(target)}"}

    def edit_redo(self, params: dict) -> dict:
        """Re-apply the edit /undo just reverted (TUI /redo)."""
        from pathlib import Path
        from gateway.mutation import apply_full_write
        if not self._redo:
            return {"ok": False, "text": "nothing to redo"}
        target, content = self._redo.pop()
        ok, msg = apply_full_write(
            Path(target), content.decode("utf-8", "replace"),
            log=self._mutation_log(), actor="zara-code", summary="TUI /redo")
        if not ok:
            self._redo.append((target, content))   # leave the stack intact
            return {"ok": False, "text": msg}
        return {"ok": True, "path": target,
                "text": f"re-applied {os.path.basename(target)}"}

    # ── context inspection + compaction (TUI /context, /compact) ───────────────
    def chat_context(self, params: dict) -> dict:
        """What Rhea is currently holding: turn count, a rough token estimate,
        and the most recent task (TUI /context)."""
        turns = len(self.history)
        chars = sum(len(t) for _, t in self.history)
        last_user = next((t for r, t in reversed(self.history) if r == "user"), "")
        summary = (last_user[:80] + "…") if len(last_user) > 80 else last_user
        return {"turns": turns, "approx_tokens": chars // 4,
                "summary": summary or "(empty)"}

    async def _summarize(self, turns: list[tuple[str, str]]) -> str:
        """A compact digest of older turns — model-written when a gateway is up,
        else a mechanical marker (deterministic, no model)."""
        if self.gateway is not None and getattr(self.gateway, "llm", None):
            joined = "\n".join(f"{r}: {t}" for r, t in turns)
            try:
                msgs = [
                    {"role": "system", "content": "Summarize this coding "
                     "conversation in 2-3 sentences. Keep decisions, file names, "
                     "and open threads. Be terse."},
                    {"role": "user", "content": joined},
                ]
                out = await self.gateway.llm(msgs)
                text = (out if isinstance(out, str) else getattr(out, "content", "")) or ""
                if text.strip():
                    return text.strip()
            except Exception:  # noqa: BLE001 — fall back to the mechanical digest
                pass
        return f"[earlier conversation summarized: {len(turns)} messages]"

    async def chat_compact(self, params: dict) -> dict:
        """Collapse older history into a summary, keeping the last `keep`
        messages verbatim (TUI /compact). Fights context bloat / 'forgot the
        conversation'."""
        before = len(self.history)
        keep = int(params.get("keep") or 6)
        if before <= keep:
            return {"before": before, "after": before, "summary": "", "changed": False}
        older, recent = self.history[:-keep], self.history[-keep:]
        summary = await self._summarize(older)
        self.history = ([("assistant", summary)] if summary else []) + recent
        return {"before": before, "after": len(self.history),
                "summary": summary, "changed": True}

    def session_tools(self, params: dict) -> dict:
        """Rhea's registered tools + a one-line description each (TUI /tools)."""
        from agents.coding_agent import _CODING_TOOLS
        reg = getattr(self.gateway, "skills", {}) if self.gateway is not None else {}
        tools = []
        for name in _CODING_TOOLS:
            skill = reg.get(name) if isinstance(reg, dict) else None
            desc = (getattr(skill, "description", "") or getattr(skill, "desc", "")) if skill else ""
            tools.append({"name": name, "desc": desc})
        return {"tools": tools}


# ── dispatch loop ─────────────────────────────────────────────────────────────
async def _dispatch(engine: Engine, msg: dict) -> None:
    req_id = msg.get("id")
    method = msg.get("method")
    params = msg.get("params") or {}
    try:
        if method == "session.start":
            _result(req_id, await engine.session_start(params))
        elif method == "chat.send":
            _result(req_id, await engine.chat_send(params))
        elif method == "session.set_model":
            _result(req_id, engine.set_model(params))
        elif method == "session.set_mode":
            _result(req_id, engine.set_mode(params))
        elif method == "permissions.list":
            _result(req_id, engine.list_perms(params))
        elif method == "permissions.clear":
            _result(req_id, engine.clear_perms(params))
        elif method == "confirm.respond":
            _result(req_id, engine.confirm_respond(params))
        elif method == "chat.reset":
            _result(req_id, engine.reset(params))
        elif method == "chat.resume":
            _result(req_id, engine.chat_resume(params))
        elif method == "git.diff":
            _result(req_id, engine.git_diff(params))
        elif method == "git.commit":
            _result(req_id, engine.git_commit(params))
        elif method == "git.log":
            _result(req_id, engine.git_log(params))
        elif method == "git.push":
            _result(req_id, engine.git_push(params))
        elif method == "git.pr":
            _result(req_id, engine.open_pr(params))
        elif method == "session.models":
            _result(req_id, engine.list_models(params))
        elif method == "chat.memory":
            _result(req_id, engine.memory(params))
        elif method == "edit.undo":
            _result(req_id, engine.edit_undo(params))
        elif method == "edit.redo":
            _result(req_id, engine.edit_redo(params))
        elif method == "chat.context":
            _result(req_id, engine.chat_context(params))
        elif method == "chat.compact":
            _result(req_id, await engine.chat_compact(params))
        elif method == "session.tools":
            _result(req_id, engine.session_tools(params))
        elif method == "ping":
            _result(req_id, {"pong": True})
        elif method == "shutdown":
            _result(req_id, {"ok": True})
            raise SystemExit(0)
        else:
            if req_id is not None:
                _error(req_id, -32601, f"method not found: {method}")
    except SystemExit:
        raise
    except Exception as e:  # noqa: BLE001
        if req_id is not None:
            _error(req_id, -32000, f"{type(e).__name__}: {e}",
                   data=traceback.format_exc()[-800:])
        else:
            _notify("stream.error", {"message": str(e)})


async def main() -> None:
    engine = Engine()
    _notify("engine.ready", {"pid": os.getpid(), "model": engine.model})
    loop = asyncio.get_event_loop()
    reader = asyncio.StreamReader()
    await loop.connect_read_pipe(
        lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
    # Dispatch concurrently: a long chat.send must NOT block confirm.respond
    # (the confirm-before-write round-trip happens WHILE chat.send awaits).
    # Fire each request as a task; only shutdown ends the loop.
    tasks: set[asyncio.Task] = set()
    while True:
        line = await reader.readline()
        if not line:
            break
        line = line.decode("utf-8", "replace").strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            _notify("stream.error", {"message": f"bad json: {line[:120]}"})
            continue
        if msg.get("method") == "shutdown":
            _result(msg.get("id"), {"ok": True})
            break
        t = asyncio.ensure_future(_dispatch(engine, msg))
        tasks.add(t)
        t.add_done_callback(tasks.discard)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
