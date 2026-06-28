// commands.test.js — the slash-command registry is pure (no Ink): dispatch()
// takes an input string + a ctx bag and either runs a command or reports an
// unknown one. We drive it with a fake ctx that records add() calls and a fake
// engine that records RPC calls. Run: `node --test` from tui/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dispatch, COMMANDS, matchCommands } from '../src/commands.js';

function mkCtx(over = {}) {
  const added = [];
  const calls = [];
  const engine = new Proxy({}, {
    get: (_t, m) => (...a) => { calls.push([m, ...a]); return Promise.resolve(over.ret?.[m] ?? {}); },
  });
  return {
    ctx: {
      args: [],
      engine,
      session: { model: 'qwen2.5-coder:latest', cwd: '/home/x/proj' },
      mode: 'normal',
      edited: ['a.py'],
      messages: [{ role: 'user', text: 'hi' }, { role: 'rhea', text: 'yo' }],
      lastTask: 'add a test',
      lastReply: 'done',
      todos: [{ text: 'wire the parser', status: 'completed' },
              { text: 'add a test', status: 'in_progress' }],
      add: (role, text) => added.push([role, text]),
      setMessages: () => {}, setEdited: () => {}, setTodos: () => {},
      setMode: (m) => { added.push(['_mode', m]); },
      setPlanPending: () => {},
      runTask: (msg) => { calls.push(['runTask', msg]); },
      exit: () => { calls.push(['exit']); },
      ...over.ctx,
    },
    added, calls,
  };
}

test('unknown command reports an error', () => {
  const { ctx, added } = mkCtx();
  dispatch('/nope', ctx);
  assert.equal(added[0][0], 'error');
  assert.match(added[0][1], /unknown command: \/nope/);
});

test('/help lists every registered command', () => {
  const { ctx, added } = mkCtx();
  dispatch('/help', ctx);
  const text = added.map((a) => a[1]).join('\n');
  for (const name of ['diff', 'commit', 'undo', 'compact', 'status', 'plan', 'tools'])
    assert.match(text, new RegExp(`/${name}`), `help should mention /${name}`);
});

test('/status shows model, mode and cwd', () => {
  const { ctx, added } = mkCtx();
  dispatch('/status', ctx);
  const text = added.map((a) => a[1]).join(' ');
  assert.match(text, /qwen2\.5-coder/);
  assert.match(text, /normal/);
  assert.match(text, /proj/);
});

test('/plan toggles plan mode on and back off', () => {
  const a = mkCtx();
  dispatch('/plan', a.ctx);
  assert.deepEqual(a.added.find((x) => x[0] === '_mode'), ['_mode', 'plan']);
  const b = mkCtx({ ctx: { mode: 'plan' } });
  dispatch('/plan', b.ctx);
  assert.deepEqual(b.added.find((x) => x[0] === '_mode'), ['_mode', 'normal']);
});

test('/diff calls engine.gitDiff and prints the result', async () => {
  const { ctx, calls, added } = mkCtx({ ret: { gitDiff: { repo: true, text: '+added line' } } });
  await dispatch('/diff', ctx);
  assert.ok(calls.find((c) => c[0] === 'gitDiff'));
  assert.match(added.map((a) => a[1]).join('\n'), /\+added line/);
});

test('/commit forwards the message to engine.gitCommit', async () => {
  const { ctx, calls } = mkCtx({ ret: { gitCommit: { ok: true, hash: 'abc1234', subject: 'fix bug' } } });
  await dispatch('/commit fix bug', ctx);
  const call = calls.find((c) => c[0] === 'gitCommit');
  assert.ok(call);
  assert.equal(call[1], 'fix bug');   // commands pass a plain message string
});

test('/undo calls engine.undo', async () => {
  const { ctx, calls } = mkCtx({ ret: { undo: { ok: true, text: 'reverted a.py' } } });
  await dispatch('/undo', ctx);
  assert.ok(calls.find((c) => c[0] === 'undo'));
});

test('/tools lists Rhea tools from the engine', async () => {
  const { ctx, calls, added } = mkCtx({ ret: { tools: { tools: [{ name: 'edit_file', desc: 'edit' }] } } });
  await dispatch('/tools', ctx);
  assert.ok(calls.find((c) => c[0] === 'tools'));
  assert.match(added.map((a) => a[1]).join('\n'), /edit_file/);
});

test('/retry re-runs the last task', () => {
  const { ctx, calls } = mkCtx();
  dispatch('/retry', ctx);
  assert.deepEqual(calls.find((c) => c[0] === 'runTask'), ['runTask', 'add a test']);
});

test('/context asks the engine for context', async () => {
  const { ctx, calls } = mkCtx({ ret: { context: { turns: 4, approx_tokens: 100, summary: 'x' } } });
  await dispatch('/context', ctx);
  assert.ok(calls.find((c) => c[0] === 'context'));
});

test('/q is an alias that exits', () => {
  const { ctx, calls } = mkCtx();
  dispatch('/q', ctx);
  assert.ok(calls.find((c) => c[0] === 'exit'));
});

test('/copy with no last reply says nothing to copy', () => {
  const { ctx, added } = mkCtx({ ctx: { lastReply: null } });
  dispatch('/copy', ctx);
  assert.match(added.map((a) => a[1]).join(' '), /nothing to copy/i);
});

test('/resume reloads the saved session into the transcript', async () => {
  let setTo = null;
  const { ctx, calls } = mkCtx({
    ret: { resume: { ok: true, turns: [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'yo' }] } },
    ctx: { setMessages: (m) => { setTo = m; } },
  });
  await dispatch('/resume', ctx);
  assert.ok(calls.find((c) => c[0] === 'resume'));
  assert.ok(setTo && setTo.length >= 2);
  assert.equal(setTo[0].text, 'hi');
  assert.equal(setTo[1].role, 'rhea');          // assistant → rhea in the transcript
});

test('/resume with no saved session says so', async () => {
  const { ctx, added } = mkCtx({ ret: { resume: { ok: false, turns: [], text: 'no saved session for this project' } } });
  await dispatch('/resume', ctx);
  assert.match(added.map((a) => a[1]).join(' '), /no saved session/);
});

// ── new Claude-Code-style commands ────────────────────────────────────────────
test('/models lists installed models and marks the active one', async () => {
  const { ctx, calls, added } = mkCtx({
    ret: { listModels: { active: 'qwen2.5-coder:latest',
                         models: [{ name: 'qwen2.5-coder:latest' }, { name: 'prism-coder:2b' }] } } });
  await dispatch('/models', ctx);
  assert.ok(calls.find((c) => c[0] === 'listModels'));
  const text = added.map((a) => a[1]).join('\n');
  assert.match(text, /prism-coder:2b/);
  assert.match(text, /qwen2\.5-coder/);
});

test('/push pushes the current branch via the engine', async () => {
  const { ctx, calls, added } = mkCtx({ ret: { gitPush: { ok: true, text: 'pushed feature → origin' } } });
  await dispatch('/push', ctx);
  assert.ok(calls.find((c) => c[0] === 'gitPush'));
  assert.match(added.map((a) => a[1]).join('\n'), /pushed/);
});

test('/pr forwards the title to engine.openPr', async () => {
  const { ctx, calls } = mkCtx({ ret: { openPr: { ok: true, url: 'https://github.com/x/y/pull/1' } } });
  await dispatch('/pr add a feature', ctx);
  const call = calls.find((c) => c[0] === 'openPr');
  assert.ok(call);
  assert.equal(call[1], 'add a feature');   // plain title string
});

test('/memory shows the project CLAUDE.md', async () => {
  const { ctx, calls, added } = mkCtx({
    ret: { memory: { exists: true, path: '/home/x/proj/CLAUDE.md', text: 'use pytest' } } });
  await dispatch('/memory', ctx);
  assert.ok(calls.find((c) => c[0] === 'memory'));
  assert.match(added.map((a) => a[1]).join('\n'), /use pytest/);
});

test('/todos prints the current checklist', () => {
  const { ctx, added } = mkCtx();
  dispatch('/todos', ctx);
  const text = added.map((a) => a[1]).join('\n');
  assert.match(text, /wire the parser/);
  assert.match(text, /add a test/);
});

test('/todos with no checklist says so', () => {
  const { ctx, added } = mkCtx({ ctx: { todos: [] } });
  dispatch('/todos', ctx);
  assert.match(added.map((a) => a[1]).join(' '), /no (active )?tasks|nothing/i);
});

test('/config shows model, mode and cwd in one view', async () => {
  const { ctx, added } = mkCtx({ ret: { listPerms: { allow_cmds: ['git', 'ls'] } } });
  await dispatch('/config', ctx);
  const text = added.map((a) => a[1]).join('\n');
  assert.match(text, /qwen2\.5-coder/);
  assert.match(text, /normal/);
  assert.match(text, /proj/);
});

test('/run sends a shell command through Rhea’s gated task path', () => {
  const { ctx, calls } = mkCtx();
  dispatch('/run ls -la', ctx);
  const call = calls.find((c) => c[0] === 'runTask');
  assert.ok(call);
  assert.match(call[1], /ls -la/);
});

test('/run with no command says usage', () => {
  const { ctx, added } = mkCtx();
  dispatch('/run', ctx);
  assert.match(added.map((a) => a[1]).join(' '), /usage|command/i);
});

// ── slash-command autocomplete menu ───────────────────────────────────────────
test('matchCommands lists everything on a bare "/"', () => {
  assert.equal(matchCommands('/').length, COMMANDS.length);
});

test('matchCommands filters by name/alias prefix', () => {
  const names = matchCommands('/re').map((c) => c.name);
  assert.ok(names.includes('resume') && names.includes('retry') && names.includes('redo'));
  assert.ok(!names.includes('diff'));
});

test('matchCommands closes once you are past the command name', () => {
  assert.deepEqual(matchCommands('/diff '), []);   // typed a space → command chosen
  assert.deepEqual(matchCommands('hello'), []);    // not a slash at all
});
