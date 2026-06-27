// app.js — the zara-code Ink TUI. Claude-Code / opencode-style layout:
//   banner · message history (› you / ⏺ Rhea / ⎿ results) · rounded input · footer.
// Accent = bright white (ANSI whiteBright — renders consistently on any term).
// Drives the Python engine (Rhea) over stdio JSON-RPC. Buildless via htm.
import React, { useState, useEffect, useRef } from 'react';
import { Box, Text, useApp, useInput, useStdout } from 'ink';
import TextInput from 'ink-text-input';
import Spinner from 'ink-spinner';
import os from 'node:os';
import htm from 'htm';
import { Engine } from './engine.js';

const html = htm.bind(React.createElement);

// ── palette (terminal "tokens") ──────────────────────────────────────────────
const AMBER = 'whiteBright';   // accent — bright white (ANSI, renders everywhere)
const DIM = '#9aa0b4';         // secondary text — light muted gray (readable, not dark)
const USER = 'cyan';
const OK = 'green';
const ERR = 'red';
// opencode-style status bar segments: colored-background "pills" along a
// full-width bottom bar (help hint on the left, model badge on the right).
const BAR_BG = '#2a2e3a';      // muted segment background (help / cwd)
const BAR_FG = '#c8cdda';      // segment foreground on BAR_BG
const MODEL_BG = '#454b5e';    // model badge background (a touch brighter)

const short = (p) => p.replace(os.homedir(), '~');

// Whimsical status verbs (à la Claude Code's "Crunching…"). Rotated at random
// while Rhea works so the wait has some personality — the real tool steps still
// scroll above. Two pools: present-tense for the live line, past for the
// "Crunched for 36s" completion footer.
const WORKING_VERBS = [
  'Crunching', 'Cogitating', 'Pondering', 'Noodling', 'Wrangling', 'Conjuring',
  'Percolating', 'Tinkering', 'Brewing', 'Finagling', 'Marinating', 'Summoning',
  'Hatching', 'Untangling', 'Sculpting', 'Whittling', 'Scheming', 'Spelunking',
  'Churning', 'Concocting', 'Simmering', 'Architecting', 'Hammering', 'Vibing',
];
const DONE_VERBS = [
  'Crunched', 'Cooked', 'Brewed', 'Wrangled', 'Conjured', 'Untangled', 'Sculpted',
  'Hatched', 'Concocted', 'Whittled', 'Churned', 'Noodled', 'Pondered', 'Tinkered',
  'Simmered', 'Hammered',
];
const pick = (a) => a[Math.floor(Math.random() * a.length)];

// Permission modes (Claude-Code style), cycled with shift+tab. Each has a
// short label + a color for the status-bar pill.
const MODES = ['normal', 'auto-edits', 'plan', 'bypass'];
const MODE_META = {
  'normal':     { label: 'normal',      color: DIM,    desc: 'ask before edits & commands' },
  'auto-edits': { label: 'auto-edits',  color: OK,     desc: 'auto-apply edits, ask commands' },
  'plan':       { label: 'plan',        color: 'cyan', desc: 'read-only — Rhea only plans' },
  'bypass':     { label: 'bypass',      color: ERR,    desc: 'run everything, no prompts' },
};
const nextMode = (m) => MODES[(MODES.indexOf(m) + 1) % MODES.length];

// Count +/- lines in a unified diff (ignoring the ---/+++ file headers) so the
// sidebar can show opencode-style per-file addition/removal counts.
const diffStats = (preview) => {
  let add = 0, del = 0;
  for (const ln of String(preview || '').split('\n')) {
    if (ln.startsWith('+') && !ln.startsWith('+++')) add++;
    else if (ln.startsWith('-') && !ln.startsWith('---')) del++;
  }
  return { add, del };
};
// Show the last 2 path segments (dir/file) — enough to disambiguate, fits the
// narrow sidebar column.
const tail2 = (p) => short(p).split('/').slice(-2).join('/');

// ── full-screen viewport math ────────────────────────────────────────────────
// In the alt-screen layout the message area is a FIXED-height region, so we
// render only the tail that fits. Ink's overflow="hidden" doesn't produce a
// clean contiguous tail (it samples rows), so we measure + slice ourselves.
const wrapRows = (text, w) =>
  String(text).split('\n')
    .reduce((a, l) => a + Math.max(1, Math.ceil(l.length / Math.max(1, w))), 0);
export function msgRows(m, w) {
  if (m.role === 'rhea') {
    let r = 2;                          // marginY (top + bottom)
    r += wrapRows(m.text || '', w);     // ⏺ body (wrapped)
    if (m.edited && m.edited.length) r += 1;
    if (m.secs != null) r += 1;
    return r;
  }
  return Math.max(1, wrapRows(m.text || '', w));   // user/sys/error: one wrapped line
}
// Pick the most-recent messages whose total height fits `avail` rows (kept in
// chronological order). Always keeps at least the last message.
export function tailToFit(msgs, avail, w) {
  const out = []; let used = 0;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const h = msgRows(msgs[i], w);
    if (used + h > avail && out.length) break;
    out.unshift(msgs[i]); used += h;
  }
  return out;
}

export function Banner({ session, model, cwd }) {
  return html`
    <${Box} flexDirection="column">
      <${Box}>
        <${Text} color=${AMBER} bold>● zara-code</>
        <${Text} color=${DIM}>  ·  Rhea, your local coding agent</>
      <//>
      <${Text} color=${DIM}>  ${session ? session.model : (model || 'starting…')}  ·  ${short(session ? session.cwd : cwd)}</>
    <//>
  `;
}

export function Message({ m }) {
  if (m.role === 'user') {
    return html`<${Box}><${Text} color=${USER} bold>› </><${Text}>${m.text}</><//>`;
  }
  if (m.role === 'sys') {
    return html`<${Box}><${Text} color=${DIM}>  ${m.text}</><//>`;
  }
  if (m.role === 'error') {
    return html`<${Box}><${Text} color=${ERR}>✗ ${m.text}</><//>`;
  }
  // Rhea reply (+ optional edited-files result line)
  return html`
    <${Box} flexDirection="column" marginY=${1}>
      <${Box}>
        <${Text} color=${AMBER} bold>⏺ </>
        <${Box} flexGrow=${1}><${Text}>${m.text}</><//>
      <//>
      ${m.edited && m.edited.length ? html`
        <${Text} color=${OK}>  ⎿ ${m.edited.length} file${m.edited.length > 1 ? 's' : ''} edited · ${m.edited.join(', ')}${m.status && m.status !== 'success' ? `  (${m.status})` : ''}</>
      ` : null}
      ${m.secs != null ? html`
        <${Text} color=${DIM}>  ✻ ${m.doneVerb} for ${m.secs}s</>
      ` : null}
    <//>
  `;
}

// A pending-write confirmation panel (Claude-Code's "apply this edit?" gate).
// Shows the target path + a colored unified diff and the y/a/n choices.
export function ConfirmPanel({ c, maxLines = 24 }) {
  const isCmd = c.kind === 'command' || c.tool === 'run_command';
  const all = String(c.preview || '').split('\n');
  const lines = all.slice(0, maxLines);
  const clipped = all.length - lines.length;
  const colorFor = (ln) => {
    if (isCmd) return AMBER;
    if (ln.startsWith('+') && !ln.startsWith('+++')) return OK;
    if (ln.startsWith('-') && !ln.startsWith('---')) return ERR;
    if (ln.startsWith('@@')) return USER;
    return DIM;
  };
  const prog = isCmd ? String(c.path || '').trim().split(/\s+/)[0] : '';
  const footer = isCmd
    ? `[y] run once   [a] always allow ${prog || 'this'}   [n] deny   (esc denies)`
    : '[y] apply   [a] apply all   [n] skip   (esc skips)';
  return html`
    <${Box} flexDirection="column" marginY=${1} borderStyle="round" borderColor=${AMBER} paddingX=${1}>
      ${isCmd
        ? html`<${Text} color=${AMBER} bold>⌘ run command?</>`
        : html`<${Text} color=${AMBER} bold>✎ apply ${c.tool} → <${Text} color=${USER}>${short(c.path || '?')}</>?</>`}
      <${Box} flexDirection="column" marginY=${1}>
        ${lines.map((ln, i) => html`<${Text} key=${i} color=${colorFor(ln)} wrap="truncate-end">${ln || ' '}</>`)}
        ${clipped > 0 ? html`<${Text} color=${DIM}>… ${clipped} more ${isCmd ? 'lines' : 'diff lines'}</>` : null}
      <//>
      <${Text} color=${DIM}>${footer}</>
    <//>
  `;
}

// opencode-style "Modified Files" sidebar — a bordered right-hand column listing
// the files Rhea has touched this session, each with +adds/-dels (parsed from
// the confirm-diff when known). Pinned to the bottom-right live frame so it
// stays visible while the message history scrolls above it.
// Glyph + color for a todo by status (Claude-Code TodoWrite style).
const TODO_GLYPH = { completed: '✔', in_progress: '◐', pending: '○' };
const todoColor = (s) => (s === 'completed' ? OK : s === 'in_progress' ? 'cyan' : DIM);

export function Sidebar({ files, stats, height, maxItems = 12, todos = [] }) {
  const shown = files.slice(-maxItems);
  const hidden = files.length - shown.length;
  const doneN = todos.filter((t) => t.status === 'completed').length;
  return html`
    <${Box} flexDirection="column" width=${34} height=${height} marginLeft=${2}
      borderStyle="round" borderColor=${DIM} paddingX=${1}>
      ${todos.length ? html`
        <${Box} flexDirection="column" marginBottom=${1}>
          <${Text} color=${AMBER} bold>Tasks (${doneN}/${todos.length})</>
          ${todos.slice(0, 10).map((t, i) => html`
            <${Box} key=${i}>
              <${Text} color=${todoColor(t.status)}>${TODO_GLYPH[t.status] || '○'} </>
              <${Box} flexShrink=${1}><${Text} color=${t.status === 'completed' ? DIM : BAR_FG}
                wrap="truncate-end" strikethrough=${t.status === 'completed'}>${t.content}</><//>
            <//>
          `)}
        <//>
      ` : null}
      <${Text} color=${AMBER} bold>Modified Files${files.length ? ` (${files.length})` : ''}</>
      ${files.length === 0 ? html`<${Text} color=${DIM}>No modified files</>` : null}
      ${shown.map((f, i) => {
        const s = stats[f];
        return html`
          <${Box} key=${i} justifyContent="space-between">
            <${Box} flexShrink=${1}><${Text} color=${BAR_FG} wrap="truncate-start">${tail2(f)}</><//>
            ${s ? html`<${Text}> <${Text} color=${OK}>+${s.add}</> <${Text} color=${ERR}>-${s.del}</><//>` : null}
          <//>`;
      })}
      ${hidden > 0 ? html`<${Text} color=${DIM}>… +${hidden} more</>` : null}
      <${Box} flexGrow=${1} />
    <//>
  `;
}

// opencode-style bottom status bar: full-width, segmented. Left = help hint +
// cwd; right = session edit count, live timer while busy, and the model badge.
// Background-colored "pills" (like opencode's segments) rather than plain text.
export function StatusBar({ session, model, cwd, edits, busy, elapsed, mode = 'normal' }) {
  const modelName = session ? session.model : (model || 'starting…');
  const mm = MODE_META[mode] || MODE_META.normal;
  return html`
    <${Box} justifyContent="space-between">
      <${Box}>
        <${Text} backgroundColor=${BAR_BG} color=${BAR_FG} bold> /help </>
        <${Text} color=${mm.color} bold> ${mm.label} </>
        <${Text} color=${DIM}>⇧⇥  ${short(session ? session.cwd : cwd)} </>
      <//>
      <${Box}>
        ${edits > 0 ? html`<${Text} color=${OK}>✚ ${edits} edited  </>` : null}
        ${busy ? html`<${Text} color=${DIM}>${elapsed}s · esc  </>` : null}
        <${Text} backgroundColor=${MODEL_BG} color=${AMBER} bold> ${modelName} </>
      <//>
    <//>
  `;
}

export function App({ model, cwd }) {
  const { exit } = useApp();
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [status, setStatus] = useState('starting engine…');
  const [busy, setBusy] = useState(true);
  const [steps, setSteps] = useState([]);   // live "Rhea is working" stream
  const [session, setSession] = useState(null);
  const [elapsed, setElapsed] = useState(0);   // seconds on the current task
  const [verb, setVerb] = useState(WORKING_VERBS[0]);
  const [confirm, setConfirm] = useState(null);   // pending write awaiting y/n/a
  const [edited, setEdited] = useState([]);        // cumulative files touched (session)
  const [editStats, setEditStats] = useState({});  // path -> {add,del} (from confirm diffs)
  const [mode, setMode] = useState('normal');      // permission mode (shift+tab)
  const [planPending, setPlanPending] = useState(false);  // a plan awaiting approval
  const [todos, setTodos] = useState([]);          // live task checklist (TodoWrite)
  const engineRef = useRef(null);
  const startRef = useRef(0);

  // Terminal size drives the fixed full-screen layout. Re-measure on resize.
  const { stdout } = useStdout();
  const [dims, setDims] = useState({
    cols: (stdout && stdout.columns) || 80, rows: (stdout && stdout.rows) || 24 });
  useEffect(() => {
    if (!stdout) return;
    const onResize = () => setDims({ cols: stdout.columns || 80, rows: stdout.rows || 24 });
    stdout.on('resize', onResize);
    return () => stdout.off('resize', onResize);
  }, [stdout]);

  const add = (role, text, extra = {}) => setMessages((m) => [...m, { role, text, ...extra }]);

  useEffect(() => {
    const engine = new Engine({ cwd, model });
    engineRef.current = engine;
    engine.on('notify', (method, params) => {
      if (method === 'stream.status') setStatus(params.text || 'working…');
      if (method === 'stream.step') setSteps((s) => [...s, params.text || '']);
      if (method === 'stream.error') add('error', params.message || 'error');
      if (method === 'confirm.request') setConfirm(params);   // {id,tool,path,preview}
      if (method === 'todos.update') setTodos(params.todos || []);   // live checklist
    });
    engine.start()
      .then((res) => { setSession(res); setBusy(false); setStatus('');
        add('sys', `ready — type a task, /help for commands`); })
      .catch((e) => { add('error', `engine failed to start: ${e.message}`); setBusy(false); });
    return () => engine.shutdown();
  }, []);

  useInput((inp, key) => {
    if (key.ctrl && inp === 'c') { engineRef.current?.shutdown(); exit(); return; }
    // A pending write-confirm grabs input first: y apply · a apply-all · n/esc skip.
    if (confirm) {
      const low = (inp || '').toLowerCase();
      let decision = null;
      if (low === 'y') decision = 'yes';
      else if (low === 'a') decision = 'always';
      else if (low === 'n' || key.escape) decision = 'no';
      if (decision) {
        const isCmd = confirm.kind === 'command' || confirm.tool === 'run_command';
        engineRef.current?.confirmRespond(confirm.id, decision);
        const noun = isCmd ? `$ ${confirm.path}` : short(confirm.path || '?');
        const verb = decision === 'no' ? (isCmd ? 'denied' : 'skipped')
          : decision === 'always' ? (isCmd ? 'always-allow (saved)' : 'apply-all') : (isCmd ? 'ran' : 'applied');
        add('sys', `${verb} → ${noun}`);
        if (decision !== 'no' && !isCmd && confirm.path) {   // record the diff in the sidebar
          const p = confirm.path, d = diffStats(confirm.preview);
          setEdited((e) => (e.includes(p) ? e : [...e, p]));
          setEditStats((m) => {
            const s = m[p] || { add: 0, del: 0 };
            return { ...m, [p]: { add: s.add + d.add, del: s.del + d.del } };
          });
        }
        setConfirm(null);
      }
      return;
    }
    // shift+tab cycles the permission mode (normal → auto-edits → plan → bypass).
    if (key.tab && key.shift) {
      const m = nextMode(mode);
      setMode(m);
      engineRef.current?.setMode(m);
      add('sys', `mode: ${m} — ${(MODE_META[m] || {}).desc || ''}`);
      return;
    }
    // esc while Rhea is working = interrupt: abandon the turn, reset the engine.
    if (key.escape && busy && session) {
      const e = engineRef.current;
      e?.interrupt();
      e?.start().then(setSession).catch(() => {});
      setBusy(false); setSteps([]); setStatus('');
      add('sys', `interrupted after ${elapsed}s — engine reset`);
    }
  });

  // While Rhea works on a task, tick the elapsed-seconds counter and rotate
  // the whimsical verb every ~4s. Only runs once the engine is up (session set)
  // — not during startup. The Spinner glyph self-animates separately.
  useEffect(() => {
    if (!busy || !session) return;
    startRef.current = Date.now();
    setElapsed(0);
    setVerb(pick(WORKING_VERBS));
    const id = setInterval(() => {
      const s = Math.floor((Date.now() - startRef.current) / 1000);
      setElapsed(s);
      if (s > 0 && s % 4 === 0) setVerb(pick(WORKING_VERBS));
    }, 1000);
    return () => clearInterval(id);
  }, [busy, session]);

  const handleSlash = (cmd) => {
    const [name, ...rest] = cmd.slice(1).split(' ');
    if (name === 'quit' || name === 'exit' || name === 'q') { engineRef.current?.shutdown(); exit(); return true; }
    if (name === 'clear') { setMessages([]); setEdited([]); setEditStats({}); setTodos([]); engineRef.current?.reset(); add('sys', 'cleared — Rhea forgot the conversation'); return true; }
    if (name === 'model') {
      const tag = rest.join(' ').trim();
      if (!tag) { add('sys', `model: ${session ? session.model : '?'}  ·  usage: /model <tag> (e.g. kimi-k2.5:cloud, qwen2.5-coder:latest)`); return true; }
      add('sys', `switching model → ${tag}…`);
      engineRef.current?.setModel(tag)
        .then((r) => { setSession((s) => ({ ...s, model: r.model })); add('sys', `model is now ${r.model} (applies to your next task)`); })
        .catch((e) => add('error', `model switch failed: ${e.message}`));
      return true;
    }
    if (name === 'allow') {
      const arg = rest.join(' ').trim();
      if (arg === 'clear' || arg.startsWith('clear ')) {
        const prog = arg.slice(5).trim();
        engineRef.current?.clearPerms(prog)
          .then((r) => add('sys', `${prog ? `revoked ${prog}` : 'cleared all rules'} · always-allow now: ${(r.allow_cmds || []).join(', ') || '(none)'}`))
          .catch((e) => add('error', `allow clear failed: ${e.message}`));
      } else {
        engineRef.current?.listPerms()
          .then((r) => add('sys', `always-allow (this project): ${(r.allow_cmds || []).join(', ') || '(none)'}  ·  /allow clear [prog] to revoke`))
          .catch((e) => add('error', `allow failed: ${e.message}`));
      }
      return true;
    }
    if (name === 'help') {
      add('sys', 'commands:  /model <tag>  ·  /allow [clear [prog]]  ·  /clear  ·  /quit');
      add('sys', 'keys:  shift+tab cycles permission mode (normal · auto-edits · plan · bypass)  ·  esc interrupts');
      add('sys', 'confirms:  [y] once  ·  [a] always (persists per project)  ·  [n] deny   ·   plan ready: ⏎ on empty prompt = approve & execute');
      return true;
    }
    add('error', `unknown command: /${name}`);
    return true;
  };

  // Send a task to Rhea. `planMode` is captured so we know whether the reply
  // is a plan awaiting approval.
  const runTask = async (msg, planMode) => {
    add('user', msg);
    setSteps([]);
    setTodos([]);          // fresh checklist per task; the turn repopulates it
    setBusy(true);
    setStatus('thinking…');
    try {
      const r = await engineRef.current.send(msg);
      const secs = Math.floor((Date.now() - startRef.current) / 1000);
      add('rhea', r.text || '(no output)',
        { status: r.status, edited: r.edited || [], secs, doneVerb: pick(DONE_VERBS) });
      if (r.edited && r.edited.length)   // accumulate for the status bar's edit count
        setEdited((e) => [...new Set([...e, ...r.edited])]);
      setPlanPending(!!planMode);        // a plan-mode reply awaits approval
    } catch (e) {
      if (e.message !== 'interrupted') add('error', e.message);  // esc handles its own UI
    } finally { setBusy(false); setStatus(''); setSteps([]); }
  };

  const submit = async () => {
    const msg = input.trim();
    if (busy) return;
    // Enter on an empty prompt with a plan ready = approve & execute: drop to
    // auto-edits and tell Rhea to carry out the plan she just laid out.
    if (!msg) {
      if (planPending) {
        setPlanPending(false);
        setMode('auto-edits');
        engineRef.current?.setMode('auto-edits');
        add('sys', 'plan approved — executing (auto-edits)');
        runTask('Go ahead — execute the plan you just described.', false);
      }
      return;
    }
    setInput('');
    if (msg.startsWith('/')) { handleSlash(msg); return; }
    setPlanPending(false);
    runTask(msg, mode === 'plan');
  };

  // ── fixed full-screen layout ────────────────────────────────────────────────
  // Fill the whole terminal: banner (top) · body row [ message viewport |
  // full-height Modified-Files rail ] · input · status bar. Heights are fixed so
  // nothing pushes the alt-screen into scrolling; the message area renders only
  // the tail that fits (Ink won't reliably clip an overflowing viewport).
  const BANNER_H = 2, INPUT_H = 3, STATUS_H = 1, SIDEBAR_W = 34;
  const bodyH = Math.max(3, dims.rows - BANNER_H - INPUT_H - STATUS_H);
  const leftW = Math.max(20, dims.cols - SIDEBAR_W - 5);   // sidebar + margins + padding
  const liveH = busy ? Math.min(6, steps.length) + 1 : 0;
  const tail = tailToFit(messages, Math.max(1, bodyH - liveH), leftW);

  const liveRegion = html`
    <${Box} flexDirection="column">
      ${steps.slice(-6).map((s, i) => html`
        <${Text} key=${i} color=${DIM}>  ⎿ ${s}</>
      `)}
      <${Box}>
        <${Text} color=${AMBER}><${Spinner} type="star" /> </>
        ${session ? html`
          <${Text} color=${AMBER}>${verb}… </>
          <${Text} color=${DIM}>(${elapsed}s · esc to interrupt)</>
        ` : html`<${Text} color=${DIM}>${status}</>`}
      <//>
    <//>
  `;

  return html`
    <${Box} flexDirection="column" width=${dims.cols} height=${dims.rows} paddingX=${1}>
      <${Banner} session=${session} model=${model} cwd=${cwd} />

      <${Box} flexDirection="row" height=${bodyH}>
        <${Box} flexDirection="column" flexGrow=${1} paddingRight=${1}>
          <${Box} flexGrow=${1} />
          ${confirm
            ? html`<${ConfirmPanel} c=${confirm} maxLines=${Math.max(3, bodyH - 5)} />`
            : html`<${Box} flexDirection="column">
                ${tail.map((m, i) => html`<${Message} key=${messages.length - tail.length + i} m=${m} />`)}
                ${busy ? liveRegion : null}
              <//>`}
        <//>
        <${Sidebar} files=${edited} stats=${editStats} todos=${todos} height=${bodyH}
          maxItems=${Math.max(1, bodyH - 3)} />
      <//>

      <${Box} height=${INPUT_H}>
        <${Box} borderStyle="round" borderColor=${(MODE_META[mode] || {}).color || AMBER} paddingX=${1} flexGrow=${1}>
          <${Text} color=${AMBER}>› </>
          <${TextInput} value=${input} onChange=${setInput} onSubmit=${submit}
            placeholder=${planPending ? '⏎ approve & execute the plan — or type a new task'
              : mode === 'plan' ? 'plan mode — what should Rhea plan? (read-only)'
              : 'describe a coding task…'} />
        <//>
      <//>

      <${StatusBar} session=${session} model=${model} cwd=${cwd} mode=${mode}
        edits=${edited.length} busy=${busy} elapsed=${elapsed} />
    <//>
  `;
}
