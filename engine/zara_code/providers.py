# providers.py — the model-provider layer for zara-code.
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
