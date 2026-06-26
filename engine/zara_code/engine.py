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

    async def chat_send(self, params: dict) -> dict:
        message = (params.get("message") or "").strip()
        if not message:
            return {"text": "", "status": "empty"}
        if self.rhea is None or self.gateway is None:
            await self.session_start({})
        _notify("stream.status", {"state": "working", "text": "thinking…"})
        # Live step stream: the coding agent calls this for every action it
        # takes ("reading X…", "edited Y", "ran pytest"). Forward each as a
        # stream.step notification so the TUI can show Rhea working in realtime.
        def _on_progress(step: str) -> None:
            _notify("stream.step", {"text": str(step)})
        result = await self.rhea.run_task(
            message,
            context={"gateway": self.gateway, "on_progress": _on_progress,
                     "model": self.model},
            chat_id=0)
        text = (getattr(result, "output", None) or "").strip()
        files = list(getattr(result, "files", None) or [])
        status = getattr(result, "status", "success")
        return {"text": text, "status": status, "edited": files}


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
        try:
            await _dispatch(engine, msg)
        except SystemExit:
            break


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
