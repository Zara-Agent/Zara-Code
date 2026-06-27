#!/usr/bin/env python3
"""Multi-turn memory wiring (no model): the engine must feed each turn's
context["history"] with prior (user, assistant) pairs, and CodingAgent must
rehydrate that history into the run's Session."""
import asyncio, os, sys, types
os.environ.setdefault("AGENT_DATA_DIR", os.path.expanduser("~/.zara-code/agent_data"))
sys.path.insert(0, os.path.expanduser("~/zara-code/engine"))
sys.path.insert(0, os.path.expanduser("~/Desktop/Zara"))
import zara_code.engine as E

async def main():
    eng = E.Engine()
    eng.gateway = object()                     # non-None so chat_send proceeds

    seen = []                                  # history each turn received
    class FakeResult:
        def __init__(self, out): self.output, self.files, self.status = out, [], "success"
    class FakeRhea:
        async def run_task(self, message, context=None, chat_id=0):
            seen.append(list((context or {}).get("history") or []))
            return FakeResult(f"reply to: {message}")
    eng.rhea = FakeRhea()

    await eng.chat_send({"message": "search the code base"})
    await eng.chat_send({"message": "can you improve it?"})

    # Turn 1 saw empty history; turn 2 saw turn 1's user+assistant.
    assert seen[0] == [], seen[0]
    assert seen[1] == [("user", "search the code base"),
                       ("assistant", "reply to: search the code base")], seen[1]
    print("ok: turn 2 received turn 1 as history")

    # /clear (chat.reset) wipes memory.
    eng.reset({})
    assert eng.history == []
    await eng.chat_send({"message": "fresh start"})
    assert seen[2] == [], seen[2]
    print("ok: chat.reset clears memory")

    # ── CodingAgent actually rehydrates history into its Session ──
    from gateway.session import Session
    s = Session(0)
    s.rehydrate([("user", "search the code base"),
                 ("assistant", "found greet.py, strutil.py")])
    turns = s.recent_turns()
    assert any("greet.py" in (t.assistant_text or "") for t in turns), turns
    assert any(t.user_text == "search the code base" for t in turns), turns
    print("ok: Session.rehydrate exposes prior turns to run_turn")

asyncio.run(main())
