# zara-code slash commands — design

**Date:** 2026-06-27
**Status:** approved (design), pending implementation plan

## Goal

Give zara-code's TUI a Claude-Code-style set of `/` commands. Today there are 5
(`/help /clear /model /allow /quit`) handled by a growing if-chain in
`tui/src/app.js::handleSlash`. Add ~19 more, and refactor command handling into a
registry so the chain stops growing and `/help` auto-generates.

Rhea is local (Ollama), so anything money-shaped (`/cost`) reports token
estimates, not dollars.

## Command set

### Existing (keep, migrate into the registry)
`/help` · `/clear` · `/model <tag>` · `/allow [clear [prog]]` · `/quit` (`/exit` `/q`)

### New — TUI-only (no engine change)
| cmd | behaviour |
|---|---|
| `/status` (`/cost`) | model · mode · session edits · last-task time · cwd · rough token estimate |
| `/plan` | toggle plan mode on↔off (calls `engine.setMode`); no shift+tab needed |
| `/retry` | re-run the last task the user submitted |
| `/copy` | last Rhea reply → system clipboard (`wl-copy` → `xclip` → `pbcopy`, first found) |
| `/cwd` | print the working directory |
| `/init` | canned task: "analyse this repo and write a CLAUDE.md" (reuses `runTask`) |
| `/review` | canned task: "review the current working diff for bugs" (reuses `runTask`) |
| `/test` | canned task: "detect and run this project's tests" (through the run_command gate) |
| `/export` | serialize the conversation to `~/.zara-code/exports/<ISO-ts>.md` |
| `/doctor` | health check: engine up · model set · `git` present · clipboard tool present |

### New — each needs one small engine RPC
| cmd | RPC | behaviour |
|---|---|---|
| `/diff` | `git.diff` | `git status -s` + `git diff` in cwd → text |
| `/commit [msg]` | `git.commit` | stage all + commit; msg or a generated one; returns hash + subject |
| `/log` | `git.log` | last ~10 commits (`git log --oneline -10`) |
| `/undo` | `edit.undo` | `rollback_to_backup` on the most recent mutation; pushes the pre-undo (post-change) content onto an in-memory redo stack |
| `/redo` | `edit.redo` | re-apply the top of the redo stack |
| `/compact` | `chat.compact` | summarize history → replace the engine's message buffer with the summary (**the "she forgot context" fix**) |
| `/context` | `chat.context` | report history length + a 1-line summary of what Rhea is currently holding |
| `/tools` | `session.tools` | list Rhea's registered tools + 1-line descriptions |

## Architecture

### TUI — command registry (`tui/src/commands.js`, new)
Exports an array of command descriptors:

```js
// { name, aliases?, args?, help, run(ctx) -> void|Promise }
export const COMMANDS = [ ... ];
export function dispatch(input, ctx) { /* parse, match name/alias, run, or error */ }
```

`run(ctx)` receives a `ctx` bag with everything a command needs — no command
reaches into app internals directly:

```
ctx = {
  args,            // string[] after the command name
  engine,          // engineRef.current
  session,         // {model, cwd}
  add,             // (role, text, extra?) => void   — append a message
  setMessages, setEdited, setTodos,
  setMode, mode,
  setPlanPending, planPending,
  runTask,         // (msg, planMode) => Promise      — for /init /review /test /retry
  lastTask,        // string | null                   — for /retry
  lastReply,       // string | null                   — for /copy
  messages,        // for /export
  exit,            // for /quit
}
```

`app.js::handleSlash` shrinks to: `return dispatch(msg, ctx)`. `/help` renders by
walking `COMMANDS` (name + args + help), so adding a command is one array entry.

### engine.js — thin client methods
One method per new RPC: `gitDiff()`, `gitCommit(msg)`, `gitLog()`, `undo()`,
`redo()`, `compact()`, `context()`, `tools()`. Same `_call(method, params)`
plumbing as the existing methods.

### engine.py — RPC handlers
Add 8 branches to the dispatch in `engine.py` (currently lines ~342–360), each a
small handler:
- `git.diff` / `git.commit` / `git.log` — `subprocess.run(["git", ...], cwd=session_cwd)`, return stdout (and a friendly note if cwd isn't a git repo).
- `edit.undo` — read the MutationLog tail (`gateway.mutation`), capture the target's current bytes onto a module-level `_REDO` stack, then `rollback_to_backup(target)`.
- `edit.redo` — pop `_REDO`, write the bytes back via the guarded `apply_full_write`.
- `chat.compact` — summarize the in-memory history (one model call) and replace the buffer; return the summary length before/after.
- `chat.context` — return `{turns, approx_tokens, summary}` from the current buffer.
- `session.tools` — return `[{name, desc}]` from the registered tool list (the same `_CODING_TOOLS` Rhea exposes).

## Error handling
- Unknown command → `add('error', "unknown command: /x")` (existing behaviour).
- Any engine RPC rejection → caught in the command's `run`, surfaced via `add('error', …)` (same pattern as `/model`).
- Friendly sys notes (not errors) for: `/diff` `/log` outside a git repo; `/undo` with nothing to undo; `/redo` with an empty stack; `/commit` with nothing staged; `/copy` `/doctor` when no clipboard tool is found.

## Testing
- **Engine (pytest, mirrors `engine/_*.test.py`):** `git.diff/commit/log` against a temp repo; `edit.undo` against a logged mutation + `edit.redo` round-trip; `chat.compact`/`chat.context` on a synthetic history; `session.tools` shape.
- **TUI (mirrors `tests/test_confirm_gate.py` style):** `dispatch()` is pure → call each command's `run` with a fake `ctx` (mock engine + recorded `add` calls); assert the right RPC was invoked / the right sys line was added; `/help` lists every registered command; unknown command path.

## Out of scope (YAGNI)
- `/memory`, `/agents`, `/vim`, `/theme`, `/resume` — deferred; not needed for parity now.
- No persistence of the redo stack across engine restarts (in-memory only).
