# Multi-Provider Model Layer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rhea runs on Anthropic, any OpenAI-compatible endpoint, or local Ollama — switchable mid-session via `provider:model` ids, with keys configured from the TUI via a `/login` wizard.

**Architecture:** A new `engine/zara_code/providers.py` supplies `LLMCallable` adapters (pure chat — the core's prompt-fence tool calling is reused unchanged) plus a `SwitchableLLM` wrapper the engine hands to the Gateway once and re-targets on `/model`. Config lives in `~/.zara-code/providers.json`. The TUI gets grouped `/models`, `provider:model` in `/model`, token counts in `/status`, and a `/login` wizard whose state machine is a pure module (`tui/src/login.js`) tested with `node --test`.

**Tech Stack:** Python 3 (aiohttp, stdlib `unittest`), Node/Ink (htm, ink-text-input), JSON-RPC over stdio.

## Global Constraints

- Zara core (`~/Desktop/Zara`) is NOT modified — adapters live in zara-code only.
- Bare model names (e.g. `qwen2.5-coder:latest`) keep meaning Ollama; note Ollama tags contain `:` so prefix-splitting must fall back to Ollama when the prefix is not a configured provider name or `ollama`.
- The Anthropic adapter must NOT send `temperature`/`top_p`/`top_k` (400 on Opus 4.7+/Sonnet 5) and must never end `messages` with an assistant turn (prefill 400).
- Anthropic endpoint: `POST {base}/v1/messages`, headers `x-api-key`, `anthropic-version: 2023-06-01`. Default models for the anthropic provider: `claude-opus-4-8`, `claude-sonnet-5`, `claude-haiku-4-5`.
- API keys are never echoed back over RPC or printed to the transcript.
- providers.json is written atomically with mode 0600.
- Python tests: `unittest` (no pytest dependency). Run from repo root:
  `PYTHONPATH=engine:$HOME/Desktop/Zara python3 -m unittest discover -s engine/tests -v`
- TUI tests: `cd tui && node --test` (files named `_*.test.mjs` at tui/ root).

---

### Task 1: Provider registry + model-id routing (pure Python)

**Files:**
- Create: `engine/zara_code/providers.py`
- Create: `engine/tests/__init__.py` (empty)
- Test: `engine/tests/test_registry.py`

**Interfaces:**
- Produces: `ProviderError(Exception)`; `CONFIG_PATH: str`; `load_registry(path=None) -> {"providers": dict, "default_model": str}`; `save_provider(name: str, cfg: dict, path=None) -> dict` (merged registry, key stripped in return); `resolve_key(name: str, cfg: dict) -> str`; `split_model_id(model_id: str, registry: dict) -> tuple[str|None, str]` (None = ollama). NOTE: `path=None` resolves to the module attribute `CONFIG_PATH` at CALL time (`path = path or CONFIG_PATH`) — a def-time default would defeat `mock.patch.object(P, "CONFIG_PATH", ...)` in Task 4's tests.

- [ ] **Step 1: Write the failing test**

```python
# engine/tests/test_registry.py
import json, os, tempfile, unittest

from zara_code import providers as P


def write(path, data):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f)


class TestRegistry(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.dir.name, "providers.json")

    def tearDown(self):
        self.dir.cleanup()

    def test_missing_file_gives_empty_registry(self):
        reg = P.load_registry(self.path)
        self.assertEqual(reg, {"providers": {}, "default_model": ""})

    def test_corrupt_file_gives_empty_registry(self):
        with open(self.path, "w") as f:
            f.write("{not json")
        self.assertEqual(P.load_registry(self.path)["providers"], {})

    def test_load_roundtrip(self):
        write(self.path, {"default_model": "anthropic:claude-opus-4-8",
                          "providers": {"anthropic": {"type": "anthropic",
                                                      "key": "sk-x",
                                                      "models": ["claude-opus-4-8"]}}})
        reg = P.load_registry(self.path)
        self.assertEqual(reg["default_model"], "anthropic:claude-opus-4-8")
        self.assertIn("anthropic", reg["providers"])

    def test_save_provider_merges_and_chmods(self):
        write(self.path, {"providers": {"a": {"type": "anthropic", "key": "k1"}}})
        P.save_provider("b", {"type": "openai", "base_url": "https://x/v1",
                              "key": "k2", "models": ["m"]}, path=self.path)
        reg = P.load_registry(self.path)
        self.assertEqual(set(reg["providers"]), {"a", "b"})
        self.assertEqual(oct(os.stat(self.path).st_mode & 0o777), oct(0o600))

    def test_resolve_key_inline_env_and_missing(self):
        self.assertEqual(P.resolve_key("a", {"key": "sk-inline"}), "sk-inline")
        os.environ["ZC_TEST_KEY"] = "sk-env"
        try:
            self.assertEqual(P.resolve_key("a", {"key_env": "ZC_TEST_KEY"}), "sk-env")
        finally:
            del os.environ["ZC_TEST_KEY"]
        with self.assertRaises(P.ProviderError):
            P.resolve_key("anthropic", {"key_env": "ZC_NOPE"})

    def test_split_model_id(self):
        reg = {"providers": {"anthropic": {"type": "anthropic"},
                             "groq": {"type": "openai"}}, "default_model": ""}
        self.assertEqual(P.split_model_id("anthropic:claude-opus-4-8", reg),
                         ("anthropic", "claude-opus-4-8"))
        self.assertEqual(P.split_model_id("groq:llama-3.3-70b", reg),
                         ("groq", "llama-3.3-70b"))
        self.assertEqual(P.split_model_id("ollama:qwen2.5-coder:latest", reg),
                         (None, "qwen2.5-coder:latest"))
        # bare Ollama tags contain ':' — must NOT be treated as a provider prefix
        self.assertEqual(P.split_model_id("qwen2.5-coder:latest", reg),
                         (None, "qwen2.5-coder:latest"))


if __name__ == "__main__":
    unittest.main()
```

- [ ] **Step 2: Run test to verify it fails**

Run: `PYTHONPATH=engine:$HOME/Desktop/Zara python3 -m unittest discover -s engine/tests -v`
Expected: FAIL/ERROR with `No module named 'zara_code.providers'` (create the empty `engine/tests/__init__.py` first so discovery works).

- [ ] **Step 3: Write minimal implementation**

```python
# engine/zara_code/providers.py
"""Model-provider layer for zara-code.

Adapters return the core's LLMCallable (async LLMRequest -> LLMResponse) so
Rhea can run on the Anthropic API, any OpenAI-compatible endpoint, or local
Ollama — the shared Zara core is imported, never modified. Cloud adapters are
PURE CHAT adapters: tool calling stays on the core's prompt-fence path, so no
tool-schema conversion happens here.

Config lives in ~/.zara-code/providers.json (written by the TUI /login flow):
  {"default_model": "anthropic:claude-opus-4-8",
   "providers": {"anthropic": {"type": "anthropic", "key_env": "ANTHROPIC_API_KEY",
                               "models": ["claude-opus-4-8"]},
                 "openrouter": {"type": "openai", "base_url": "https://openrouter.ai/api/v1",
                                "key": "sk-or-...", "models": ["qwen/qwen3-coder"]}}}
Model ids are provider:model; bare names (and ollama:...) mean local Ollama.
"""
from __future__ import annotations

import json
import os
from typing import Any

CONFIG_PATH = os.path.expanduser("~/.zara-code/providers.json")

# Sensible starting set for a fresh anthropic provider (TUI /login pre-fills).
DEFAULT_ANTHROPIC_MODELS = ["claude-opus-4-8", "claude-sonnet-5", "claude-haiku-4-5"]
ANTHROPIC_BASE_URL = "https://api.anthropic.com"


class ProviderError(Exception):
    """A human-readable provider problem (missing key, bad config, API error)."""


def _empty_registry() -> dict:
    return {"providers": {}, "default_model": ""}


def load_registry(path: str | None = None) -> dict:
    """providers.json as {"providers": {...}, "default_model": str}. A missing
    or corrupt file just means no providers configured — never raises.
    `path` defaults to CONFIG_PATH at call time (tests patch the module attr)."""
    path = path or CONFIG_PATH
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except (FileNotFoundError, ValueError, OSError):
        return _empty_registry()
    if not isinstance(data, dict):
        return _empty_registry()
    provs = data.get("providers")
    return {
        "providers": provs if isinstance(provs, dict) else {},
        "default_model": str(data.get("default_model") or ""),
    }


def save_provider(name: str, cfg: dict, path: str | None = None) -> dict:
    """Merge one provider into providers.json (atomic write, chmod 600).
    Returns the merged registry with keys REDACTED (safe to send over RPC)."""
    path = path or CONFIG_PATH
    reg = load_registry(path)
    reg["providers"][name] = {
        "type": str(cfg.get("type") or ""),
        **({"base_url": str(cfg["base_url"])} if cfg.get("base_url") else {}),
        **({"key": str(cfg["key"])} if cfg.get("key") else {}),
        **({"key_env": str(cfg["key_env"])} if cfg.get("key_env") else {}),
        "models": [str(m) for m in (cfg.get("models") or []) if m],
    }
    if cfg.get("default_model"):
        reg["default_model"] = str(cfg["default_model"])
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(reg, f, indent=2)
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)
    return redact(reg)


def redact(reg: dict) -> dict:
    """A copy of the registry with secret keys replaced by has_key flags."""
    out = {"default_model": reg.get("default_model", ""), "providers": {}}
    for name, cfg in (reg.get("providers") or {}).items():
        c = dict(cfg or {})
        has_key = bool((c.pop("key", "") or "").strip()) or bool(
            os.environ.get((c.get("key_env") or "").strip() or "\0"))
        c["has_key"] = has_key
        out["providers"][name] = c
    return out


def resolve_key(name: str, cfg: dict) -> str:
    """Inline `key`, else the `key_env` env var. Missing → friendly error."""
    key = str(cfg.get("key") or "").strip()
    if key:
        return key
    env = str(cfg.get("key_env") or "").strip()
    if env and os.environ.get(env):
        return os.environ[env]
    raise ProviderError(f"no API key for {name} — run /login")


def split_model_id(model_id: str, registry: dict) -> tuple[str | None, str]:
    """(provider_name, bare_model); provider None means local Ollama.
    Ollama tags contain ':' (qwen2.5-coder:latest), so an unknown prefix is
    NOT an error — the whole id is an Ollama tag."""
    model_id = (model_id or "").strip()
    if ":" in model_id:
        prefix, rest = model_id.split(":", 1)
        if prefix == "ollama":
            return None, rest
        if prefix in (registry.get("providers") or {}):
            return prefix, rest
    return None, model_id
```

- [ ] **Step 4: Run test to verify it passes**

Run: `PYTHONPATH=engine:$HOME/Desktop/Zara python3 -m unittest discover -s engine/tests -v`
Expected: all tests PASS.

- [ ] **Step 5: Commit**

```bash
git add engine/zara_code/providers.py engine/tests/
git commit -m "providers: registry, key resolution, provider:model routing"
```

---

### Task 2: Message/response conversion helpers (pure)

**Files:**
- Modify: `engine/zara_code/providers.py` (append)
- Test: `engine/tests/test_convert.py`

**Interfaces:**
- Consumes: `ProviderError` from Task 1.
- Produces: `anthropic_payload(messages: list[dict], model: str, max_tokens: int = 8192) -> dict`; `parse_anthropic_response(data: dict) -> dict` (`{"content", "prompt_tokens", "completion_tokens"}`); `openai_payload(messages, model, temperature=None) -> dict`; `parse_openai_response(data: dict) -> dict` (same shape).

- [ ] **Step 1: Write the failing test**

```python
# engine/tests/test_convert.py
import unittest

from zara_code import providers as P


class TestAnthropicConvert(unittest.TestCase):
    def test_system_extraction_and_roles(self):
        msgs = [
            {"role": "system", "content": "You are Rhea."},
            {"role": "user", "content": "fix the bug"},
            {"role": "assistant", "content": "reading..."},
            # tool results arrive as role=user with extras (name/tool_call_id)
            {"role": "user", "content": "<tool_response>ok</tool_response>",
             "name": "read_file", "tool_call_id": "c1"},
        ]
        p = P.anthropic_payload(msgs, "claude-opus-4-8")
        self.assertEqual(p["system"], "You are Rhea.")
        self.assertEqual(p["model"], "claude-opus-4-8")
        self.assertEqual([m["role"] for m in p["messages"]],
                         ["user", "assistant", "user"])
        # extras must be stripped — anthropic rejects unknown message keys
        self.assertNotIn("name", p["messages"][2])
        self.assertNotIn("temperature", p)          # 400 on opus 4.7+

    def test_never_ends_on_assistant_and_never_starts_on_assistant(self):
        p = P.anthropic_payload([{"role": "assistant", "content": "hi"}], "m")
        self.assertEqual(p["messages"][0]["role"], "user")       # prepended
        self.assertEqual(p["messages"][-1]["role"], "user")      # appended

    def test_empty_messages_get_placeholder(self):
        p = P.anthropic_payload([{"role": "user", "content": ""}], "m")
        self.assertEqual(len(p["messages"]), 1)
        self.assertEqual(p["messages"][0]["role"], "user")

    def test_parse_response(self):
        r = P.parse_anthropic_response({
            "content": [{"type": "thinking", "thinking": ""},
                        {"type": "text", "text": "hello "},
                        {"type": "text", "text": "world"}],
            "stop_reason": "end_turn",
            "usage": {"input_tokens": 10, "output_tokens": 5}})
        self.assertEqual(r["content"], "hello world")
        self.assertEqual(r["prompt_tokens"], 10)
        self.assertEqual(r["completion_tokens"], 5)

    def test_parse_refusal_raises(self):
        with self.assertRaises(P.ProviderError):
            P.parse_anthropic_response({"content": [], "stop_reason": "refusal",
                                        "usage": {}})

    def test_parse_error_body_raises(self):
        with self.assertRaises(P.ProviderError):
            P.parse_anthropic_response({"type": "error",
                                        "error": {"message": "invalid x-api-key"}})


class TestOpenAIConvert(unittest.TestCase):
    def test_payload_passthrough(self):
        p = P.openai_payload([{"role": "system", "content": "s"},
                              {"role": "user", "content": "u", "name": "t"}],
                             "gpt-x", temperature=0.2)
        self.assertEqual(p["model"], "gpt-x")
        self.assertEqual(p["temperature"], 0.2)
        self.assertEqual(p["messages"],
                         [{"role": "system", "content": "s"},
                          {"role": "user", "content": "u"}])

    def test_parse_response(self):
        r = P.parse_openai_response({
            "choices": [{"message": {"role": "assistant", "content": "hey"}}],
            "usage": {"prompt_tokens": 7, "completion_tokens": 3}})
        self.assertEqual(r, {"content": "hey", "prompt_tokens": 7,
                             "completion_tokens": 3})

    def test_parse_error_and_empty_choices_raise(self):
        with self.assertRaises(P.ProviderError):
            P.parse_openai_response({"error": {"message": "bad key"}})
        with self.assertRaises(P.ProviderError):
            P.parse_openai_response({"choices": []})


if __name__ == "__main__":
    unittest.main()
```

- [ ] **Step 2: Run test to verify it fails**

Run: `PYTHONPATH=engine:$HOME/Desktop/Zara python3 -m unittest discover -s engine/tests -v`
Expected: FAIL with `AttributeError: module ... has no attribute 'anthropic_payload'`.

- [ ] **Step 3: Write minimal implementation** (append to `providers.py`)

```python
# ── message/response conversion (pure — unit-tested without HTTP) ────────────

def _clean_chat_messages(messages: list[dict]) -> tuple[list[str], list[dict]]:
    """Split out system text; keep only {role, content} with non-empty content.
    The core emits tool results as role=user already (see protocol.messages),
    so anything that isn't system/assistant becomes user."""
    system_parts: list[str] = []
    out: list[dict] = []
    for m in messages or []:
        content = str((m or {}).get("content") or "")
        if not content.strip():
            continue
        role = (m or {}).get("role")
        if role == "system":
            system_parts.append(content)
        elif role == "assistant":
            out.append({"role": "assistant", "content": content})
        else:
            out.append({"role": "user", "content": content})
    return system_parts, out


def anthropic_payload(messages: list[dict], model: str,
                      max_tokens: int = 8192) -> dict:
    """Messages-API body. No sampling params (Opus 4.7+ rejects temperature),
    no thinking config, and never an assistant prefill (first AND last message
    must be user-side)."""
    system_parts, msgs = _clean_chat_messages(messages)
    if not msgs:
        msgs = [{"role": "user", "content": "(empty prompt)"}]
    if msgs[0]["role"] == "assistant":
        msgs.insert(0, {"role": "user", "content": "(context)"})
    if msgs[-1]["role"] == "assistant":
        msgs.append({"role": "user", "content": "(continue)"})
    payload: dict[str, Any] = {"model": model, "max_tokens": max_tokens,
                               "messages": msgs}
    if system_parts:
        payload["system"] = "\n\n".join(system_parts)
    return payload


def parse_anthropic_response(data: dict) -> dict:
    if not isinstance(data, dict):
        raise ProviderError(f"anthropic: unexpected response: {data!r:.120}")
    if data.get("type") == "error":
        msg = (data.get("error") or {}).get("message") or "request failed"
        raise ProviderError(f"anthropic: {msg}")
    text = "".join(b.get("text", "") for b in (data.get("content") or [])
                   if isinstance(b, dict) and b.get("type") == "text")
    if data.get("stop_reason") == "refusal" and not text.strip():
        raise ProviderError("anthropic declined the request (refusal)")
    usage = data.get("usage") or {}
    return {"content": text,
            "prompt_tokens": int(usage.get("input_tokens") or 0),
            "completion_tokens": int(usage.get("output_tokens") or 0)}


def openai_payload(messages: list[dict], model: str,
                   temperature: float | None = None) -> dict:
    system_parts, msgs = _clean_chat_messages(messages)
    body_msgs = ([{"role": "system", "content": "\n\n".join(system_parts)}]
                 if system_parts else []) + msgs
    payload: dict[str, Any] = {"model": model, "messages": body_msgs}
    if temperature is not None:
        payload["temperature"] = temperature
    return payload


def parse_openai_response(data: dict) -> dict:
    if not isinstance(data, dict):
        raise ProviderError(f"provider: unexpected response: {data!r:.120}")
    if data.get("error"):
        err = data["error"]
        msg = err.get("message") if isinstance(err, dict) else str(err)
        raise ProviderError(f"provider: {msg or 'request failed'}")
    choices = data.get("choices") or []
    if not choices:
        raise ProviderError("provider returned no choices")
    msg = (choices[0] or {}).get("message") or {}
    usage = data.get("usage") or {}
    return {"content": str(msg.get("content") or ""),
            "prompt_tokens": int(usage.get("prompt_tokens") or 0),
            "completion_tokens": int(usage.get("completion_tokens") or 0)}
```

Note: `test_payload_passthrough` expects the system message to stay first in `messages` — the implementation above hoists system parts into one leading system message, which satisfies the asserted list exactly.

- [ ] **Step 4: Run test to verify it passes**

Run: `PYTHONPATH=engine:$HOME/Desktop/Zara python3 -m unittest discover -s engine/tests -v`
Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add engine/zara_code/providers.py engine/tests/test_convert.py
git commit -m "providers: anthropic/openai message + response conversion (pure)"
```

---

### Task 3: HTTP adapters, resolve_llm, SwitchableLLM

**Files:**
- Modify: `engine/zara_code/providers.py` (append)
- Test: `engine/tests/test_adapters.py`

**Interfaces:**
- Consumes: Tasks 1–2; `gateway.agent_loop.LLMRequest/LLMResponse` (from `~/Desktop/Zara`, PYTHONPATH).
- Produces: `anthropic_llm(api_key, base_url=ANTHROPIC_BASE_URL) -> LLMCallable`; `openai_llm(base_url, api_key) -> LLMCallable`; `async resolve_llm(model_id, registry=None) -> (LLMCallable, bare_model)`; `class SwitchableLLM` with `.switch(inner, bare_model)`, `.bare_model`, `.prompt_tokens`, `.completion_tokens`, async `__call__(req)`.

- [ ] **Step 1: Write the failing test**

```python
# engine/tests/test_adapters.py
import asyncio
import unittest

from zara_code import providers as P


def run(coro):
    return asyncio.run(coro)


class TestResolve(unittest.TestCase):
    REG = {"default_model": "",
           "providers": {"anthropic": {"type": "anthropic", "key": "sk-a"},
                         "groq": {"type": "openai",
                                  "base_url": "https://api.groq.com/openai/v1",
                                  "key": "sk-g"},
                         "broken": {"type": "openai", "key": "sk-b"},   # no base_url
                         "weird": {"type": "wat", "key": "k"}}}

    def test_cloud_providers_resolve_to_callables(self):
        llm, bare = run(P.resolve_llm("anthropic:claude-opus-4-8", self.REG))
        self.assertTrue(callable(llm))
        self.assertEqual(bare, "claude-opus-4-8")
        llm, bare = run(P.resolve_llm("groq:llama-3.3-70b", self.REG))
        self.assertTrue(callable(llm))
        self.assertEqual(bare, "llama-3.3-70b")

    def test_missing_key_and_bad_config_raise(self):
        reg = {"providers": {"anthropic": {"type": "anthropic"}}}
        with self.assertRaises(P.ProviderError):
            run(P.resolve_llm("anthropic:claude-opus-4-8", reg))
        with self.assertRaises(P.ProviderError):
            run(P.resolve_llm("broken:m", self.REG))
        with self.assertRaises(P.ProviderError):
            run(P.resolve_llm("weird:m", self.REG))


class TestSwitchable(unittest.TestCase):
    def test_rewrites_model_switches_and_counts_tokens(self):
        from gateway.agent_loop import LLMRequest, LLMResponse

        seen = []

        async def fake_a(req):
            seen.append(("a", req.model))
            return LLMResponse(content="A", prompt_tokens=10, completion_tokens=2)

        async def fake_b(req):
            seen.append(("b", req.model))
            return LLMResponse(content="B", prompt_tokens=5, completion_tokens=1)

        sw = P.SwitchableLLM(fake_a, "model-a")
        req = LLMRequest(model="whatever", messages=[])
        out = run(sw(req))
        self.assertEqual(out.content, "A")
        self.assertEqual(seen[-1], ("a", "model-a"))     # model rewritten

        sw.switch(fake_b, "model-b")
        run(sw(LLMRequest(model="stale", messages=[])))
        self.assertEqual(seen[-1], ("b", "model-b"))
        self.assertEqual(sw.prompt_tokens, 15)
        self.assertEqual(sw.completion_tokens, 3)
        self.assertEqual(sw.bare_model, "model-b")


if __name__ == "__main__":
    unittest.main()
```

- [ ] **Step 2: Run test to verify it fails**

Run: `PYTHONPATH=engine:$HOME/Desktop/Zara python3 -m unittest discover -s engine/tests -v`
Expected: FAIL with `has no attribute 'resolve_llm'`.

- [ ] **Step 3: Write minimal implementation** (append to `providers.py`)

```python
# ── adapters (aiohttp, matching the core's ollama_llm style) ─────────────────

_HTTP_TIMEOUT_S = 600


async def _post_json(url: str, payload: dict, headers: dict) -> dict:
    import aiohttp
    timeout = aiohttp.ClientTimeout(total=_HTTP_TIMEOUT_S)
    try:
        async with aiohttp.ClientSession(timeout=timeout) as s:
            async with s.post(url, json=payload, headers=headers) as r:
                # error bodies are JSON too; parse regardless of status/mime
                return await r.json(content_type=None)
    except ProviderError:
        raise
    except Exception as e:  # noqa: BLE001 — network/DNS/timeout → readable
        raise ProviderError(f"request to {url} failed: {e}") from e


def anthropic_llm(api_key: str, base_url: str = ANTHROPIC_BASE_URL):
    """LLMCallable for the Anthropic Messages API (pure chat, no native tools)."""
    from gateway.agent_loop import LLMResponse
    import time

    url = base_url.rstrip("/") + "/v1/messages"
    headers = {"x-api-key": api_key,
               "anthropic-version": "2023-06-01",
               "content-type": "application/json"}

    async def call(req) -> "LLMResponse":
        t0 = time.time()
        data = await _post_json(url, anthropic_payload(req.messages, req.model),
                                headers)
        parsed = parse_anthropic_response(data)
        return LLMResponse(content=parsed["content"], model=req.model,
                           prompt_tokens=parsed["prompt_tokens"],
                           completion_tokens=parsed["completion_tokens"],
                           duration_ms=int((time.time() - t0) * 1000))

    return call


def openai_llm(base_url: str, api_key: str):
    """LLMCallable for any OpenAI-compatible /chat/completions endpoint."""
    from gateway.agent_loop import LLMResponse
    import time

    url = base_url.rstrip("/") + "/chat/completions"
    headers = {"Authorization": f"Bearer {api_key}",
               "content-type": "application/json"}

    async def call(req) -> "LLMResponse":
        t0 = time.time()
        temp = (req.options or {}).get("temperature")
        data = await _post_json(url, openai_payload(req.messages, req.model,
                                                    temperature=temp), headers)
        parsed = parse_openai_response(data)
        return LLMResponse(content=parsed["content"], model=req.model,
                           prompt_tokens=parsed["prompt_tokens"],
                           completion_tokens=parsed["completion_tokens"],
                           duration_ms=int((time.time() - t0) * 1000))

    return call


async def resolve_llm(model_id: str, registry: dict | None = None):
    """(LLMCallable, bare_model) for a provider:model id. Ollama when the
    prefix isn't a configured provider."""
    registry = registry if registry is not None else load_registry()
    provider, bare = split_model_id(model_id, registry)
    if provider is None:
        from gateway.gateway import ollama_llm
        from core.config import OLLAMA_URL
        return await ollama_llm(OLLAMA_URL), bare
    cfg = registry["providers"][provider]
    key = resolve_key(provider, cfg)
    ptype = str(cfg.get("type") or "")
    if ptype == "anthropic":
        return anthropic_llm(key, str(cfg.get("base_url") or ANTHROPIC_BASE_URL)), bare
    if ptype == "openai":
        base = str(cfg.get("base_url") or "").strip()
        if not base:
            raise ProviderError(f"{provider}: openai-type provider needs a base_url")
        return openai_llm(base, key), bare
    raise ProviderError(f"{provider}: unknown provider type {ptype!r}")


class SwitchableLLM:
    """The one LLMCallable the Gateway holds. `/model` swaps the inner adapter
    without rebuilding the session; every request's model is rewritten to the
    current bare model so stale ids in the loop can't leak through. Also
    accumulates token usage for the TUI /status."""

    def __init__(self, inner, bare_model: str) -> None:
        self._inner = inner
        self.bare_model = bare_model
        self.prompt_tokens = 0
        self.completion_tokens = 0

    def switch(self, inner, bare_model: str) -> None:
        self._inner = inner
        self.bare_model = bare_model

    async def __call__(self, req):
        if hasattr(req, "model"):
            req.model = self.bare_model
        resp = await self._inner(req)
        self.prompt_tokens += int(getattr(resp, "prompt_tokens", 0) or 0)
        self.completion_tokens += int(getattr(resp, "completion_tokens", 0) or 0)
        return resp
```

- [ ] **Step 4: Run test to verify it passes**

Run: `PYTHONPATH=engine:$HOME/Desktop/Zara python3 -m unittest discover -s engine/tests -v`
Expected: all PASS (resolve tests never hit the network — adapters are built, not called).

- [ ] **Step 5: Commit**

```bash
git add engine/zara_code/providers.py engine/tests/test_adapters.py
git commit -m "providers: anthropic/openai adapters, resolve_llm, SwitchableLLM"
```

---

### Task 4: Engine integration (session, /model, /models, providers RPCs)

**Files:**
- Modify: `engine/zara_code/engine.py`
- Test: `engine/tests/test_engine_rpcs.py`

**Interfaces:**
- Consumes: everything from `zara_code.providers`.
- Produces RPCs: `session.start`/`session.set_model` accept `provider:model`; `session.models` result gains `groups: [{provider, models: [full-id...]}]`; new `providers.list` → `{providers: {name: {type, base_url?, models, has_key}}, default_model}`; `providers.save {name, type, base_url?, key?, key_env?, models, default_model?}` → redacted registry; `providers.test {name, model?}` → `{ok, reply?|error?}`; `chat.send` result gains `usage: {prompt_tokens, completion_tokens}`.

- [ ] **Step 1: Write the failing test**

```python
# engine/tests/test_engine_rpcs.py
import asyncio
import os
import tempfile
import unittest
from unittest import mock

# engine.py mutates env/os.chdir at import; import once, use fresh Engines.
from zara_code import engine as E
from zara_code import providers as P


class TestProviderRpcs(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.dir.name, "providers.json")
        self.patch = mock.patch.object(P, "CONFIG_PATH", self.path)
        self.patch.start()
        self.eng = E.Engine()

    def tearDown(self):
        self.patch.stop()
        self.dir.cleanup()

    def test_providers_save_then_list_redacts_key(self):
        out = self.eng.providers_save({"name": "anthropic", "type": "anthropic",
                                       "key": "sk-secret",
                                       "models": ["claude-opus-4-8"]})
        self.assertNotIn("sk-secret", str(out))
        lst = self.eng.providers_list({})
        self.assertTrue(lst["providers"]["anthropic"]["has_key"])
        self.assertNotIn("key", lst["providers"]["anthropic"])

    def test_providers_save_rejects_bad_input(self):
        with self.assertRaises(P.ProviderError):
            self.eng.providers_save({"name": "", "type": "anthropic"})
        with self.assertRaises(P.ProviderError):
            self.eng.providers_save({"name": "x", "type": "nope"})

    def test_set_model_provider_id_swaps_switchable(self):
        self.eng.providers_save({"name": "anthropic", "type": "anthropic",
                                 "key": "sk-x", "models": ["claude-opus-4-8"]})

        async def fake_inner(req):  # pragma: no cover - never called
            raise AssertionError

        self.eng._llm = P.SwitchableLLM(fake_inner, "old")
        r = asyncio.run(self.eng.set_model({"model": "anthropic:claude-opus-4-8"}))
        self.assertEqual(r["model"], "anthropic:claude-opus-4-8")
        self.assertEqual(self.eng._llm.bare_model, "claude-opus-4-8")

    def test_set_model_missing_key_raises_friendly(self):
        self.eng.providers_save({"name": "anthropic", "type": "anthropic",
                                 "key_env": "ZC_NO_SUCH_KEY", "models": ["m"]})
        with self.assertRaises(P.ProviderError):
            asyncio.run(self.eng.set_model({"model": "anthropic:m"}))

    def test_list_models_groups_include_providers(self):
        self.eng.providers_save({"name": "anthropic", "type": "anthropic",
                                 "key": "k", "models": ["claude-opus-4-8"]})
        r = self.eng.list_models({})
        groups = {g["provider"]: g["models"] for g in r["groups"]}
        self.assertIn("ollama", groups)
        self.assertEqual(groups["anthropic"], ["anthropic:claude-opus-4-8"])


if __name__ == "__main__":
    unittest.main()
```

- [ ] **Step 2: Run test to verify it fails**

Run: `PYTHONPATH=engine:$HOME/Desktop/Zara python3 -m unittest discover -s engine/tests -v`
Expected: FAIL with `'Engine' object has no attribute 'providers_save'`.

- [ ] **Step 3: Implement the engine changes**

3a. In `Engine.__init__` (after `self.model = _CODE_MODEL`, ~line 89) add:

```python
        # The one LLMCallable the gateway holds; /model re-targets it in place.
        self._llm = None
```

3b. Replace the body of `session_start` LLM construction (lines 146–155). The full new `session_start` tail:

```python
        from gateway.gateway import Gateway, GatewayConfig
        from agents.coding_agent import CodingAgent
        from zara_code import providers as prov

        # Fall back to providers.json default_model when neither the TUI nor
        # ZARA_CODE_MODEL picked one.
        reg = prov.load_registry()
        if not params.get("model") and not os.environ.get("ZARA_CODE_MODEL") \
                and reg["default_model"]:
            self.model = reg["default_model"]

        llm, bare = await prov.resolve_llm(self.model, reg)
        self._llm = prov.SwitchableLLM(llm, bare)
        os.environ["CODING_MODEL"] = bare

        cfg = GatewayConfig(
            model=bare, temperature=0.2,
            num_ctx=int(os.environ.get("ZARA_CODE_NUM_CTX", "32768")),
            max_tool_rounds=14, owner="Owner")
        self.gateway = Gateway(cfg, self._llm)
        self.rhea = CodingAgent()           # ships by default; same system prompt
        return {"session_id": self.session_id, "model": self.model,
                "agent": "Rhea", "cwd": self.cwd}
```

(Keep the earlier part of `session_start` — cwd, ZARA_PROJECT_DIR, allow rules — unchanged. Note `self.model` may now be a full `provider:model` id; `CODING_MODEL` env gets the bare name.)

3c. Replace `set_model` with an async version:

```python
    async def set_model(self, params: dict) -> dict:
        """Switch the coder model mid-session (TUI /model). Accepts
        provider:model ids; re-targets the SwitchableLLM so the next turn uses
        the new provider — no session rebuild. Raises ProviderError (surfaced
        as a JSON-RPC error → TUI 'model switch failed: …') on missing keys."""
        from zara_code import providers as prov
        m = (params.get("model") or "").strip()
        if not m:
            return {"model": self.model}
        llm, bare = await prov.resolve_llm(m)
        if self._llm is not None:
            self._llm.switch(llm, bare)
        else:                     # no session yet — remember for session_start
            self._llm = prov.SwitchableLLM(llm, bare)
        self.model = m
        os.environ["CODING_MODEL"] = bare
        return {"model": self.model}
```

Also: `chat_send` passes `"model": self.model` into the context (line 324); change it to the bare name so the loop's LLMRequest carries something sane even before the Switchable rewrite: `"model": (self._llm.bare_model if self._llm else self.model)`.

3d. Extend `list_models` — after building the Ollama `models` list, add:

```python
        from zara_code import providers as prov
        reg = prov.load_registry()
        groups = [{"provider": "ollama",
                   "models": [m["name"] for m in models]}]
        for name, cfg in reg["providers"].items():
            groups.append({"provider": name,
                           "models": [f"{name}:{m}"
                                      for m in (cfg.get("models") or [])]})
        return {"models": models, "groups": groups, "active": self.model}
```

3e. Add the provider RPC methods to `Engine`:

```python
    # ── provider config (TUI /login, /models) ─────────────────────────────────
    _PROVIDER_TYPES = ("anthropic", "openai")

    def providers_list(self, params: dict) -> dict:
        from zara_code import providers as prov
        reg = prov.redact(prov.load_registry())
        return {"providers": reg["providers"],
                "default_model": reg["default_model"]}

    def providers_save(self, params: dict) -> dict:
        from zara_code import providers as prov
        name = (params.get("name") or "").strip()
        ptype = (params.get("type") or "").strip()
        if not name or not name.isidentifier():
            raise prov.ProviderError(f"bad provider name: {name!r}")
        if ptype not in self._PROVIDER_TYPES:
            raise prov.ProviderError(
                f"type must be one of {self._PROVIDER_TYPES}, got {ptype!r}")
        if ptype == "openai" and not (params.get("base_url") or "").strip():
            raise prov.ProviderError("openai-type provider needs a base_url")
        reg = prov.save_provider(name, {
            "type": ptype,
            "base_url": (params.get("base_url") or "").strip(),
            "key": (params.get("key") or "").strip(),
            "key_env": (params.get("key_env") or "").strip(),
            "models": params.get("models") or [],
            "default_model": (params.get("default_model") or "").strip(),
        })
        return {"ok": True, "providers": reg["providers"]}

    async def providers_test(self, params: dict) -> dict:
        """One tiny completion to validate a provider's key/endpoint."""
        from zara_code import providers as prov
        from gateway.agent_loop import LLMRequest
        name = (params.get("name") or "").strip()
        reg = prov.load_registry()
        cfg = reg["providers"].get(name)
        if cfg is None:
            return {"ok": False, "error": f"unknown provider: {name}"}
        model = (params.get("model") or "").strip() \
            or ((cfg.get("models") or [None])[0] or "")
        if not model:
            return {"ok": False, "error": f"{name}: no models configured"}
        try:
            llm, bare = await prov.resolve_llm(f"{name}:{model}", reg)
            resp = await llm(LLMRequest(model=bare, messages=[
                {"role": "user", "content": "Reply with the single word: ok"}]))
            return {"ok": True, "model": model,
                    "reply": (resp.content or "").strip()[:60]}
        except prov.ProviderError as e:
            return {"ok": False, "error": str(e)}
        except Exception as e:  # noqa: BLE001
            return {"ok": False, "error": f"{type(e).__name__}: {e}"}
```

3f. Wire dispatch (in `_dispatch`): change the `session.set_model` branch to `_result(req_id, await engine.set_model(params))`, and add:

```python
        elif method == "providers.list":
            _result(req_id, engine.providers_list(params))
        elif method == "providers.save":
            _result(req_id, engine.providers_save(params))
        elif method == "providers.test":
            _result(req_id, await engine.providers_test(params))
```

3g. In `chat_send`'s return dict add usage:

```python
        usage = ({"prompt_tokens": self._llm.prompt_tokens,
                  "completion_tokens": self._llm.completion_tokens}
                 if self._llm is not None else {})
        return {"text": text, "status": status, "edited": files,
                "edits": self._turn_edits(_t0), "usage": usage}
```

- [ ] **Step 4: Run tests**

Run: `PYTHONPATH=engine:$HOME/Desktop/Zara python3 -m unittest discover -s engine/tests -v`
Expected: all PASS (including Tasks 1–3 suites).

- [ ] **Step 5: Commit**

```bash
git add engine/zara_code/engine.py engine/tests/test_engine_rpcs.py
git commit -m "engine: provider:model sessions, switchable /model, providers.* RPCs, usage"
```

---

### Task 5: TUI plumbing — engine.js RPCs, grouped /models, /status usage

**Files:**
- Modify: `tui/src/engine.js` (add RPC helpers)
- Modify: `tui/src/commands.js` (`/models`, `/status`)
- Modify: `tui/src/app.js` (store last usage, pass to ctx)
- Test: `tui/_models.test.mjs`

**Interfaces:**
- Consumes: engine RPCs from Task 4.
- Produces: `engine.listProviders()`, `engine.saveProvider(p)`, `engine.testProvider(name, model)`; `formatModelGroups(r)` exported from commands.js returning `string[]` lines; ctx gains `usage` (`{prompt_tokens, completion_tokens}` or null).

- [ ] **Step 1: Write the failing test**

```js
// tui/_models.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatModelGroups } from './src/commands.js';

test('groups render with active marker and provider headers', () => {
  const lines = formatModelGroups({
    active: 'anthropic:claude-opus-4-8',
    groups: [
      { provider: 'ollama', models: ['qwen2.5-coder:latest'] },
      { provider: 'anthropic', models: ['anthropic:claude-opus-4-8'] },
    ],
  });
  const text = lines.join('\n');
  assert.match(text, /ollama:/);
  assert.match(text, /anthropic:/);
  assert.match(text, /● anthropic:claude-opus-4-8/);
  assert.match(text, /  qwen2\.5-coder:latest/);
});

test('falls back to flat models list when groups missing', () => {
  const lines = formatModelGroups({ active: 'a', models: [{ name: 'a' }, { name: 'b' }] });
  assert.match(lines.join('\n'), /● a/);
});

test('empty everything explains itself', () => {
  const lines = formatModelGroups({ active: '', groups: [], models: [] });
  assert.match(lines.join('\n'), /no models/i);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd tui && node --test`
Expected: FAIL — `formatModelGroups` is not exported.

- [ ] **Step 3: Implement**

3a. `tui/src/engine.js` — add below `listModels()`:

```js
  // Provider config (TUI /login + /models).
  listProviders() { return this._call('providers.list', {}); }
  saveProvider(p) { return this._call('providers.save', p); }
  testProvider(name, model) { return this._call('providers.test', { name, model }); }
```

3b. `tui/src/commands.js` — export the formatter and rewrite `/models`:

```js
// Render session.models output as transcript lines. Grouped by provider when
// the engine sends groups (ollama + each /login'd provider); flat otherwise.
export function formatModelGroups(r) {
  const active = r?.active || '';
  const groups = (r?.groups || []).filter((g) => (g.models || []).length);
  const lines = [];
  if (groups.length) {
    for (const g of groups) {
      lines.push(`${g.provider}:`);
      for (const m of g.models) lines.push(`  ${m === active ? '●' : ' '} ${m}`);
    }
  } else {
    const models = r?.models || [];
    if (!models.length) return ['no models found (is Ollama running? /login adds cloud providers)'];
    for (const m of models) lines.push(`  ${m.name === active ? '●' : ' '} ${m.name}`);
  }
  lines.push('/model <id> to switch · /login to add a provider');
  return lines;
}
```

Replace the `/models` command's `.then` body with:

```js
    run: (ctx) => ctx.engine.listModels()
      .then((r) => formatModelGroups(r).forEach((ln) => ctx.add('sys', ln)))
      .catch((e) => ctx.add('error', `models failed: ${e.message}`)),
```

and update its `help` to `'list models — ollama + configured providers (● active)'`.

3c. `/status` — append usage when known:

```js
    run: (ctx) => {
      const u = ctx.usage;
      const tok = u ? ` · tokens: ${u.prompt_tokens || 0} in / ${u.completion_tokens || 0} out` : '';
      ctx.add('sys',
        `model: ${ctx.session?.model || '?'} · mode: ${ctx.mode} · edits: ${(ctx.edited || []).length} · cwd: ${short(ctx.session?.cwd)}${tok}`);
    },
```

3d. `tui/src/app.js` — track usage. Add state near the other useState calls:

```js
  const [usage, setUsage] = useState(null);    // cumulative tokens (from chat.send)
```

In `runTask`, after `const r = await engineRef.current.send(msg);` add:

```js
      if (r.usage && (r.usage.prompt_tokens || r.usage.completion_tokens)) setUsage(r.usage);
```

And pass `usage` into the `handleSlash` ctx bag (alongside `session, mode, edited, ...`).

- [ ] **Step 4: Run tests**

Run: `cd tui && node --test`
Expected: all tui tests PASS (including pre-existing `_confirm/_sidebar/_v` suites).

- [ ] **Step 5: Commit**

```bash
git add tui/src/engine.js tui/src/commands.js tui/src/app.js tui/_models.test.mjs
git commit -m "tui: grouped /models, provider RPC client, token usage in /status"
```

---

### Task 6: /login wizard (pure state machine + Ink integration)

**Files:**
- Create: `tui/src/login.js`
- Modify: `tui/src/commands.js` (`/login` command)
- Modify: `tui/src/app.js` (wizard state, masked input, submit routing)
- Test: `tui/_login.test.mjs`

**Interfaces:**
- Produces (login.js): `createLogin() -> state`; `loginPrompt(state) -> {label, placeholder, mask}`; `loginStep(state, value) -> {state, done?: providerObject, error?: string}` where `providerObject = {name, type, base_url?, key, models: string[], default_model?}`.
- app.js ctx gains `startLogin()`; while a login is active the prompt drives the wizard, `esc` cancels, and the key step renders `mask="*"` on TextInput.

- [ ] **Step 1: Write the failing test**

```js
// tui/_login.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLogin, loginPrompt, loginStep } from './src/login.js';

test('anthropic happy path: type → key → models(default) → done', () => {
  let s = createLogin();
  assert.match(loginPrompt(s).label, /provider/i);

  let r = loginStep(s, 'anthropic');                 // pick type
  s = r.state;
  assert.equal(loginPrompt(s).mask, '*');            // key step is masked

  r = loginStep(s, 'sk-ant-test');                   // paste key
  s = r.state;
  assert.match(loginPrompt(s).label, /models/i);
  assert.match(loginPrompt(s).placeholder, /claude-opus-4-8/);

  r = loginStep(s, '');                              // accept default models
  assert.ok(r.done);
  assert.equal(r.done.name, 'anthropic');
  assert.equal(r.done.type, 'anthropic');
  assert.equal(r.done.key, 'sk-ant-test');
  assert.ok(r.done.models.includes('claude-opus-4-8'));
});

test('openai path asks name, base_url, key, models', () => {
  let s = createLogin();
  s = loginStep(s, 'openai').state;
  assert.match(loginPrompt(s).label, /name/i);
  s = loginStep(s, 'openrouter').state;
  assert.match(loginPrompt(s).label, /base.?url/i);
  s = loginStep(s, 'https://openrouter.ai/api/v1').state;
  s = loginStep(s, 'sk-or-abc').state;
  const r = loginStep(s, 'qwen/qwen3-coder, deepseek/deepseek-v3');
  assert.ok(r.done);
  assert.deepEqual(r.done.models, ['qwen/qwen3-coder', 'deepseek/deepseek-v3']);
  assert.equal(r.done.base_url, 'https://openrouter.ai/api/v1');
});

test('validation: bad type, empty key, bad url re-ask with error', () => {
  let s = createLogin();
  let r = loginStep(s, 'gemini');
  assert.ok(r.error);
  assert.match(loginPrompt(r.state).label, /provider/i);   // still on step 1

  s = loginStep(createLogin(), 'anthropic').state;
  r = loginStep(s, '   ');
  assert.ok(r.error);                                       // empty key re-asks

  s = loginStep(createLogin(), 'openai').state;
  s = loginStep(s, 'groq').state;
  r = loginStep(s, 'not-a-url');
  assert.ok(r.error);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd tui && node --test`
Expected: FAIL — `./src/login.js` does not exist.

- [ ] **Step 3: Implement `tui/src/login.js`**

```js
// login.js — the /login wizard as a PURE state machine (no Ink imports) so it
// unit-tests with node --test. app.js renders loginPrompt() above the input
// and feeds each submitted line to loginStep(); `done` carries the provider
// object to save via providers.save.
const ANTHROPIC_MODELS = ['claude-opus-4-8', 'claude-sonnet-5', 'claude-haiku-4-5'];

export function createLogin() {
  return { step: 'type', data: {} };
}

export function loginPrompt(state) {
  switch (state.step) {
    case 'type':
      return { label: 'provider type — anthropic or openai (openai = any OpenAI-compatible API: OpenRouter, Groq, DeepSeek…)', placeholder: 'anthropic', mask: undefined };
    case 'name':
      return { label: 'provider name (how it shows in /models, e.g. openrouter)', placeholder: 'openrouter', mask: undefined };
    case 'base_url':
      return { label: 'base URL of the OpenAI-compatible API', placeholder: 'https://openrouter.ai/api/v1', mask: undefined };
    case 'key':
      return { label: `API key for ${state.data.name} (stored in ~/.zara-code/providers.json, chmod 600)`, placeholder: 'paste key…', mask: '*' };
    case 'models':
      return {
        label: 'models (comma-separated) — ⏎ accepts the default',
        placeholder: state.data.type === 'anthropic' ? ANTHROPIC_MODELS.join(', ') : 'model-a, model-b',
        mask: undefined,
      };
    default:
      return { label: '?', placeholder: '', mask: undefined };
  }
}

export function loginStep(state, value) {
  const v = String(value || '').trim();
  const d = { ...state.data };
  switch (state.step) {
    case 'type': {
      const t = v.toLowerCase() || 'anthropic';
      if (t !== 'anthropic' && t !== 'openai')
        return { state, error: `unknown type "${t}" — use anthropic or openai` };
      d.type = t;
      if (t === 'anthropic') { d.name = 'anthropic'; return { state: { step: 'key', data: d } }; }
      return { state: { step: 'name', data: d } };
    }
    case 'name': {
      if (!/^[a-z][a-z0-9_]*$/i.test(v))
        return { state, error: 'name must be a simple identifier (letters/digits/_)' };
      d.name = v.toLowerCase();
      return { state: { step: 'base_url', data: d } };
    }
    case 'base_url': {
      if (!/^https?:\/\/.+/i.test(v))
        return { state, error: 'base URL must start with http(s)://' };
      d.base_url = v.replace(/\/$/, '');
      return { state: { step: 'key', data: d } };
    }
    case 'key': {
      if (!v) return { state, error: 'key is required (esc cancels)' };
      d.key = v;
      return { state: { step: 'models', data: d } };
    }
    case 'models': {
      const models = (v || (d.type === 'anthropic' ? ANTHROPIC_MODELS.join(',') : ''))
        .split(',').map((m) => m.trim()).filter(Boolean);
      if (!models.length) return { state, error: 'list at least one model id' };
      const done = { name: d.name, type: d.type, key: d.key, models };
      if (d.base_url) done.base_url = d.base_url;
      done.default_model = `${d.name}:${models[0]}`;
      return { state: { step: 'done', data: d }, done };
    }
    default:
      return { state };
  }
}
```

- [ ] **Step 4: Run test to verify the state machine passes**

Run: `cd tui && node --test`
Expected: `_login.test.mjs` PASS.

- [ ] **Step 5: Wire into commands.js and app.js**

5a. `tui/src/commands.js` — add to `COMMANDS` (near `/model`):

```js
  {
    name: 'login', args: '[provider]', help: 'add a cloud provider (anthropic / any openai-compatible)',
    run: (ctx) => {
      if (!ctx.startLogin) { ctx.add('error', 'login unavailable'); return; }
      ctx.startLogin(ctx.args[0] || '');
    },
  },
```

5b. `tui/src/app.js` — integrate the wizard.

Imports:

```js
import { createLogin, loginPrompt, loginStep } from './login.js';
```

State (near other useState):

```js
  const [login, setLogin] = useState(null);   // active /login wizard state
```

`startLogin` (near `handleSlash`), pre-answering the type step when the user typed `/login anthropic`:

```js
  const startLogin = (preset) => {
    let st = createLogin();
    if (preset) {
      const r = loginStep(st, preset);
      if (r.error) { add('error', r.error); return; }
      st = r.state;
    }
    add('sys', 'login — add a model provider (esc cancels)');
    setLogin(st);
  };
```

Pass `startLogin` into the `handleSlash` ctx bag.

Submit routing — at the top of `submit()`, before the empty-prompt/plan logic:

```js
    if (login) {
      const val = input;
      setInput('');
      const r = loginStep(login, val);
      if (r.error) { add('error', r.error); setLogin(r.state); return; }
      if (!r.done) { setLogin(r.state); return; }
      setLogin(null);
      const p = r.done;
      add('sys', `saving provider ${p.name}…`);
      try {
        await engineRef.current.saveProvider(p);
        add('sys', `testing ${p.name} (${p.models[0]})…`);
        const t = await engineRef.current.testProvider(p.name, p.models[0]);
        add(t.ok ? 'sys' : 'error', t.ok
          ? `✓ ${p.name} works — replied “${t.reply}” · /model ${p.name}:${p.models[0]} to use it`
          : `provider saved but the test call failed: ${t.error}`);
      } catch (e) { add('error', `login failed: ${e.message}`); }
      return;
    }
```

Esc-cancels — in `useInput`, before the busy-interrupt branch:

```js
    if (key.escape && login) { setLogin(null); add('sys', 'login cancelled'); return; }
```

Render — the wizard prompt above the input box (next to where `CommandMenu` renders):

```js
        ${login ? html`
          <${Box} borderStyle="round" borderColor=${USER} paddingX=${1}>
            <${Text} color=${USER}>${loginPrompt(login).label}</>
          <//>
        ` : null}
```

TextInput — mask the key step and adjust the placeholder. Replace the `TextInput` props:

```js
          <${TextInput} value=${input} onChange=${setInput} onSubmit=${submit}
            focus=${!confirm}
            mask=${login ? loginPrompt(login).mask : undefined}
            placeholder=${login ? loginPrompt(login).placeholder
              : confirm ? (/* ...existing confirm placeholder chain unchanged... */)
              : planPending ? '⏎ approve & execute the plan — or type a new task'
              : mode === 'plan' ? 'plan mode — what should Rhea plan? (read-only)'
              : 'describe a coding task…'} />
```

Also disable the slash menu while a login is active: change the `menu` computation to `(!busy && !confirm && !login) ? matchCommands(input) : []`.

- [ ] **Step 6: Run all TUI tests + syntax check**

Run: `cd tui && node --test && node --check src/app.js && node --check src/commands.js`
Expected: PASS, no syntax errors.

- [ ] **Step 7: Commit**

```bash
git add tui/src/login.js tui/src/commands.js tui/src/app.js tui/_login.test.mjs
git commit -m "tui: /login wizard — add anthropic/openai-compatible providers from the prompt"
```

---

### Task 7: Docs + end-to-end smoke

**Files:**
- Modify: `README.md` (config section)

- [ ] **Step 1: Document the model layer in README.md**

Append to the `## Config (env)` section:

```markdown
## Cloud models (optional)
Rhea can also run on the Anthropic API or any OpenAI-compatible endpoint
(OpenRouter, Groq, DeepSeek…). Run `/login` in the TUI to add a provider —
keys land in `~/.zara-code/providers.json` (chmod 600, or reference an env
var via `key_env`). Model ids are `provider:model`:

```
/login                       # wizard: type → key → models
/model anthropic:claude-opus-4-8
/models                      # grouped: ollama + each provider (● active)
```

Bare names (`qwen2.5-coder:latest`) still mean local Ollama. `/status` shows
cumulative token usage for the session.
```

- [ ] **Step 2: Full test sweep**

Run: `PYTHONPATH=engine:$HOME/Desktop/Zara python3 -m unittest discover -s engine/tests -v && cd tui && node --test`
Expected: everything PASS.

- [ ] **Step 3: Manual smoke (engine protocol, no TUI)**

Run (uses a temp HOME so the real providers.json is untouched):

```bash
HOME=$(mktemp -d) PYTHONPATH=engine:$HOME_REAL/Desktop/Zara python3 - <<'EOF'
import asyncio, json, os
os.environ.setdefault("ZARA_REPO", os.path.expanduser("~/Desktop/Zara"))
from zara_code.engine import Engine
e = Engine()
print(json.dumps(e.providers_save({"name": "anthropic", "type": "anthropic",
                                   "key": "sk-not-real",
                                   "models": ["claude-opus-4-8"]})))
print(json.dumps(e.providers_list({})))
print(json.dumps(e.list_models({})["groups"]))
print(json.dumps(asyncio.run(e.providers_test({"name": "anthropic"}))))
EOF
```

Expected: save/list/groups succeed; `providers_test` returns `{"ok": false, "error": "anthropic: ..."}` (invalid key → readable error, no crash). If the user has a real `ANTHROPIC_API_KEY`, re-run with `"key_env": "ANTHROPIC_API_KEY"` and expect `{"ok": true, "reply": "ok"}`.

- [ ] **Step 4: Commit**

```bash
git add README.md
git commit -m "docs: cloud model providers (/login, provider:model ids)"
```
