# Multi-provider model layer — design

Date: 2026-07-03
Status: approved (user: "implement them")

## Goal

Rhea can run on the Anthropic API, any OpenAI-compatible endpoint
(OpenRouter, Groq, DeepSeek, …), or local Ollama — switchable
mid-session — with API keys set up from inside the TUI via `/login`.
Local Ollama stays the zero-config default; nothing existing breaks.

## Model IDs

- `provider:model` form: `anthropic:claude-sonnet-5`,
  `openrouter:qwen/qwen3-coder`.
- Bare names (`qwen2.5-coder:latest`) keep meaning Ollama — full
  backward compatibility for `session.start`, `/model`, env defaults.
- `ollama:` prefix is also accepted and equivalent to bare.

## Provider config — `~/.zara-code/providers.json`

Written by the engine (chmod 600), edited via the TUI `/login` flow:

```json
{
  "default_model": "qwen2.5-coder:latest",
  "providers": {
    "anthropic": {
      "type": "anthropic",
      "key_env": "ANTHROPIC_API_KEY",
      "models": ["claude-sonnet-5", "claude-haiku-4-5"]
    },
    "openrouter": {
      "type": "openai",
      "base_url": "https://openrouter.ai/api/v1",
      "key": "sk-or-…",
      "models": ["qwen/qwen3-coder"]
    }
  }
}
```

- `type`: `anthropic` | `openai` (openai = any OpenAI-compatible
  `/chat/completions` endpoint).
- Key resolution: `key` inline, else `key_env` env var. Missing key →
  friendly error, never a crash.
- `models`: static list shown by `/models`; no live catalog fetch
  (YAGNI).
- `default_model` overrides the built-in default for new sessions;
  `ZARA_CODE_MODEL` env still wins if set.

## Adapters — new `engine/zara_code/providers.py` (core untouched)

Each adapter returns the core's `LLMCallable`
(`async (LLMRequest) -> LLMResponse`, from `gateway.agent_loop`).

- `openai_llm(base_url, api_key) -> LLMCallable` — near-passthrough:
  core messages/tools are already OpenAI-shaped. POST
  `{base_url}/chat/completions`; map `choices[0].message.content` and
  `.tool_calls` (JSON-decode each `function.arguments` string) into
  `LLMResponse` with Ollama-shaped `tool_calls_raw`
  (`{"function": {"name", "arguments": dict}}`); map `usage` tokens.
- `anthropic_llm(api_key, base_url=api.anthropic.com) -> LLMCallable` —
  Messages API conversion:
  - system message → top-level `system` param
  - tool specs `{"function": {name, description, parameters}}` →
    `{name, description, input_schema}`
  - assistant tool calls in history → `tool_use` content blocks;
    tool-result messages (`role: tool`) → `user` message with
    `tool_result` blocks
  - response `tool_use` blocks → Ollama-shaped `tool_calls_raw`;
    text blocks concatenated → `content`; `usage.input/output_tokens`
    → prompt/completion tokens. `max_tokens` required — default 8192.
- `resolve_llm(model_id, registry) -> (LLMCallable, bare_model)` —
  splits the prefix, looks up the provider, builds the adapter.
  Unknown prefix or missing key → `ProviderError` with a
  human-readable message.
- Tool mode: cloud adapters run with native tool calls (the loop's
  native path already exists); Ollama keeps prompt-fence mode
  (`OLLAMA_NATIVE_TOOLS=0`). The switchable wrapper decides per
  current provider.

## Mid-session switching

The Gateway takes its `LLMCallable` once at construction, so the
engine wraps it: a `SwitchableLLM` callable holds the current inner
adapter + bare model name; `model.set` swaps the inner target.
`/model anthropic:claude-sonnet-5` takes effect next turn, no session
rebuild.

## Engine RPCs

- `session.start {model}` — accepts `provider:model`; builds the
  switchable LLM via `resolve_llm`.
- `model.set {model}` — same resolution; swaps the inner adapter.
- `models.list` — returns groups: live Ollama tags + each configured
  provider's static model list; `active` is the full `provider:model`
  id (bare for Ollama).
- New: `providers.list` (names/types/base_urls/model lists — never
  keys), `providers.save {name, type, base_url?, key?, key_env?,
  models}` (merge + write providers.json, chmod 600),
  `providers.test {name}` (one-shot tiny completion; returns
  ok/error message).

## TUI

- `/login` — interactive wizard in the prompt area: pick provider
  type (anthropic / openai-compatible), paste key (masked input),
  base URL if openai, comma-separated model list (anthropic gets a
  sensible pre-filled default), then `providers.test` and
  `providers.save`; reports result.
- `/models` — grouped list (`ollama`, then each provider), active
  marked ●.
- `/model <id>` — unchanged UX, now accepts `provider:model`.
- `/status` — gains last-turn token counts when the engine reports
  them.

## Errors

- Missing key: "no API key for anthropic — run /login" via
  `stream.error`; the turn aborts cleanly.
- HTTP 401/4xx/5xx and network failures: adapter raises
  `ProviderError(readable message)`; engine surfaces it through the
  existing `stream.error` path.

## Testing

- Python unit tests (mocked HTTP, no real keys):
  anthropic message/tool conversion both directions; openai
  tool_calls decode; registry parse + key resolution (inline,
  key_env, missing); `resolve_llm` prefix routing; SwitchableLLM
  swap semantics.
- Engine smoke: `models.list`, `providers.save`/`list`/`test`
  against a temp HOME.
- TUI: command-registry tests for `/login` and updated `/models`.

## Out of scope (later sub-projects)

Dollar-cost tracking, streaming tokens, Gemini-native adapter,
live model catalogs, agent-loop hardening, memory/compaction.
