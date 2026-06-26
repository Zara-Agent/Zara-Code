# zara-code

A local-first, Claude-Code-like coding agent. A **JS/Ink TUI** drives a **Python
engine** that reuses the **shared Zara core** (the `gateway` agent loop + the
`agents` team, including **Rhea** the coder) over **stdio JSON-RPC** — running on
a local Ollama model, one at a time.

It's a **separate product**: it only *imports* the shared Zara core; it never
touches `zara-desktop`. The orb/Discord keep working independently.

```
  TUI (JS/Ink)  ──spawn + stdio JSON-RPC──▶  engine (Python)
                                              └─ imports shared zara-core
                                                 gateway · agents (Rhea) · tools
```

## Layout
- `engine/zara_code/engine.py` — JSON-RPC 2.0 stdio server; drives Rhea.
- `engine/smoke_test.py` — exercises the protocol (ping / session.start / shutdown).
- `tui/` — JS/Ink terminal UI (forked from arcl-cli; WIP).

## Engine protocol (one JSON object per line)
- `session.start {model, cwd, agents}` → builds the gateway + Rhea
- `chat.send {message}` → runs Rhea's read→edit→verify loop in `cwd`
- `shutdown`
- notifications: `engine.ready`, `stream.status`, `stream.error`

## Running the engine
The engine runs on the same Python that runs the orb (which has the deps), with
the Zara repo on `PYTHONPATH` (or `pip install -e ../Zara` once `python3-venv` is
installed). It needs Ollama running locally.

```
ZARA_REPO=~/Desktop/Zara PYTHONPATH=$PWD/engine:~/Desktop/Zara \
  python3 -m zara_code.engine
```

## Config (env)
- `ZARA_CODE_MODEL` — coder model (default `qwen2.5-coder:latest`)
- `ZARA_REPO` — path to the Zara repo (the shared core)
- `ZARA_PROJECT_DIR` — set automatically to the session `cwd` (write-jail root)
