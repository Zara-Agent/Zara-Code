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
import { dispatch, matchCommands } from './commands.js';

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

// Colour a unified-diff line (shared by the edit log + confirm panel).
const diffLineColor = (ln) => {
  if (ln.startsWith('+') && !ln.startsWith('+++')) return OK;
  if (ln.startsWith('-') && !ln.startsWith('---')) return ERR;
  if (ln.startsWith('@@')) return USER;
  return DIM;
};
const editVerb = (k) => (k === 'delete_file' ? 'Delete' : k === 'write_file' ? 'Create' : 'Update');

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
  // Rhea reply: prose + a PERSISTENT action log (what she actually did — the
  // tool steps, kept in the transcript Claude-Code-style instead of vanishing)
  // + optional edited-files line + timing.
  return html`
    <${Box} flexDirection="column" marginY=${1}>
      <${Box}>
        <${Text} color=${AMBER} bold>⏺ </>
        <${Box} flexGrow=${1}><${Text}>${m.text}</><//>
      <//>
      ${m.steps && m.steps.length ? html`
        <${Box} flexDirection="column">
          ${m.steps.map((s, i) => html`<${Text} key=${i} color=${DIM}>  ⎿ ${s}</>`)}
        <//>
      ` : null}
      ${m.edits && m.edits.length ? html`
        <${Box} flexDirection="column">
          ${m.edits.map((e, i) => html`
            <${Box} key=${i} flexDirection="column">
              <${Box}>
                <${Text} color=${USER}>  ✎ ${editVerb(e.kind)}(${short(e.path || '?')})  </>
                <${Text} color=${OK}>+${e.added || 0} </>
                <${Text} color=${ERR}>-${e.removed || 0}</>
              <//>
              ${String(e.diff || '').split('\n').slice(0, 14).map((ln, j) =>
                html`<${Text} key=${j} color=${diffLineColor(ln)} wrap="truncate-end">    ${ln || ' '}</>`)}
            <//>
          `)}
        <//>
      ` : null}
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
  const isDel = c.tool === 'delete_file';
  const isPush = c.tool === 'git_push';
  const isPr = c.tool === 'open_pr';
  const isGit = isPush || isPr;
  const all = String(c.preview || '').split('\n');
  const lines = all.slice(0, maxLines);
  const clipped = all.length - lines.length;
  const colorFor = (ln) => {
    if (isCmd || isGit) return AMBER;
    if (isDel) return ERR;
    if (ln.startsWith('+') && !ln.startsWith('+++')) return OK;
    if (ln.startsWith('-') && !ln.startsWith('---')) return ERR;
    if (ln.startsWith('@@')) return USER;
    return DIM;
  };
  const prog = isCmd ? String(c.path || '').trim().split(/\s+/)[0] : '';
  const footer = isCmd
    ? `[y] run once   [a] always allow ${prog || 'this'}   [n] deny   (esc denies)`
    : isDel
    ? '[y] delete   [a] delete all   [n] keep   (esc keeps)'
    : isGit
    ? `[y] ${isPush ? 'push' : 'open PR'}   [n] cancel   (esc cancels)`
    : '[y] apply   [a] apply all   [n] skip   (esc skips)';
  const header = isCmd
    ? html`<${Text} color=${AMBER} bold>⌘ run command?</>`
    : isDel
    ? html`<${Text} color=${AMBER} bold>🗑  delete file → <${Text} color=${ERR}>${short(c.path || '?')}</>?</>`
    : isPush
    ? html`<${Text} color=${AMBER} bold>⇡ push branch to remote?</>`
    : isPr
    ? html`<${Text} color=${AMBER} bold>⇪ open a pull request?</>`
    : html`<${Text} color=${AMBER} bold>✎ apply ${c.tool} → <${Text} color=${USER}>${short(c.path || '?')}</>?</>`;
  return html`
    <${Box} flexDirection="column" marginY=${1} borderStyle="round" borderColor=${AMBER} paddingX=${1}>
      ${header}
      <${Box} flexDirection="column" marginY=${1}>
        ${lines.map((ln, i) => html`<${Text} key=${i} color=${colorFor(ln)} wrap="truncate-end">${ln || ' '}</>`)}
        ${clipped > 0 ? html`<${Text} color=${DIM}>… ${clipped} more ${isCmd ? 'lines' : 'diff lines'}</>` : null}
      <//>
      <${Text} color=${DIM}>${footer}</>
    <//>
  `;
}

// Live task checklist (Claude-Code TodoWrite style). Renders inline in the
// conversation column — not a sidebar — so it reads like Claude Code's todo block.
const TODO_GLYPH = { completed: '✔', in_progress: '◐', pending: '○' };
const todoColor = (s) => (s === 'completed' ? OK : s === 'in_progress' ? 'cyan' : DIM);

export function TodoList({ todos }) {
  const doneN = todos.filter((t) => t.status === 'completed').length;
  return html`
    <${Box} flexDirection="column" marginY=${1}>
      <${Text} color=${AMBER} bold>Tasks (${doneN}/${todos.length})</>
      ${todos.map((t, i) => html`
        <${Box} key=${i}>
          <${Text} color=${todoColor(t.status)}>  ${TODO_GLYPH[t.status] || '○'} </>
          <${Box} flexGrow=${1}><${Text} color=${t.status === 'completed' ? DIM : BAR_FG}
            strikethrough=${t.status === 'completed'}>${t.content}</><//>
        <//>
      `)}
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

// Slash-command autocomplete (Claude-Code style): type "/" and a filtered list
// of commands pops up above the input. ↑/↓ move the highlight, Tab completes.
export function CommandMenu({ matches, sel }) {
  if (!matches || !matches.length) return null;
  const N = 8;
  // Window the list so the highlighted item is always visible (scrolls with ↑↓).
  const start = matches.length > N
    ? Math.min(Math.max(0, sel - Math.floor(N / 2)), matches.length - N) : 0;
  const shown = matches.slice(start, start + N);
  const hidden = matches.length - shown.length;
  return html`
    <${Box} flexDirection="column" borderStyle="round" borderColor=${DIM} paddingX=${1}>
      ${shown.map((c, i) => {
        const idx = start + i;
        return html`
        <${Box} key=${idx}>
          <${Text} color=${idx === sel ? AMBER : USER} bold=${idx === sel}>${idx === sel ? '› ' : '  '}/${c.name}</>
          <${Text} color=${DIM}>${c.args ? ' ' + c.args : ''}  — ${c.help}</>
        <//>`;
      })}
      ${hidden > 0
        ? html`<${Text} color=${DIM}>  …${hidden} more · ↑↓ select · ⇥ complete · ⏎ run</>`
        : html`<${Text} color=${DIM}>  ↑↓ select · ⇥ complete · ⏎ run</>`}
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
  const [mode, setMode] = useState('normal');      // permission mode (shift+tab)
  const [planPending, setPlanPending] = useState(false);  // a plan awaiting approval
  const [todos, setTodos] = useState([]);          // live task checklist (TodoWrite)
  const [menuSel, setMenuSel] = useState(0);       // highlighted item in the slash menu
  const { stdout } = useStdout();
  const [rows, setRows] = useState((stdout && stdout.rows) || 24);  // viewport height
  const engineRef = useRef(null);
  const startRef = useRef(0);
  const lastTaskRef = useRef(null);    // last task submitted (for /retry)
  const lastReplyRef = useRef(null);   // Rhea's last reply text (for /copy)
  const stepsRef = useRef([]);         // actions taken this task (persisted on the reply)

  const add = (role, text, extra = {}) => setMessages((m) => [...m, { role, text, ...extra }]);

  // The live slash-command menu: open while the prompt is a "/word" (no space
  // yet) and Rhea isn't busy / no confirm is pending. Reset the highlight as
  // the filter changes so it never points past the list.
  const menu = (!busy && !confirm) ? matchCommands(input) : [];
  useEffect(() => { setMenuSel(0); }, [input]);

  // Track the terminal height so the layout can fill the viewport and pin the
  // input to the bottom (Claude-Code style). Re-render on resize.
  useEffect(() => {
    if (!stdout) return;
    const onResize = () => setRows(stdout.rows || 24);
    onResize();
    stdout.on('resize', onResize);
    return () => stdout.off('resize', onResize);
  }, [stdout]);

  useEffect(() => {
    const engine = new Engine({ cwd, model });
    engineRef.current = engine;
    engine.on('notify', (method, params) => {
      if (method === 'stream.status') setStatus(params.text || 'working…');
      if (method === 'stream.step') {
        stepsRef.current.push(params.text || '');   // keep for the persisted action log
        setSteps((s) => [...s, params.text || '']);
      }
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
        const isDel = confirm.tool === 'delete_file';
        const isPush = confirm.tool === 'git_push';
        const isPr = confirm.tool === 'open_pr';
        const isGit = isPush || isPr;
        engineRef.current?.confirmRespond(confirm.id, decision);
        const noun = isCmd ? `$ ${confirm.path}` : short(confirm.path || '?');
        const verb = decision === 'no'
            ? (isCmd ? 'denied' : isDel ? 'kept' : isGit ? 'cancelled' : 'skipped')
          : decision === 'always'
            ? (isCmd ? 'always-allow (saved)' : isDel ? 'delete-all' : isGit ? (isPush ? 'pushed' : 'opened PR') : 'apply-all')
            : (isCmd ? 'ran' : isDel ? 'deleted' : isPush ? 'pushed' : isPr ? 'opened PR' : 'applied');
        add('sys', `${verb} → ${noun}`);
        // Count edits toward the status bar — a delete/push/PR isn't an edited file.
        if (decision !== 'no' && !isCmd && !isDel && !isGit && confirm.path) {
          const p = confirm.path;
          setEdited((e) => (e.includes(p) ? e : [...e, p]));
        }
        setConfirm(null);
      }
      return;
    }
    // slash-command menu navigation: ↑/↓ move the highlight, Tab completes the
    // selected command into the prompt. (ink-text-input ignores up/down/tab on a
    // single line, so these don't fight the cursor.)
    if (menu.length) {
      if (key.downArrow) { setMenuSel((s) => (s + 1) % menu.length); return; }
      if (key.upArrow) { setMenuSel((s) => (s - 1 + menu.length) % menu.length); return; }
      if (key.tab && !key.shift) {
        const c = menu[Math.min(menuSel, menu.length - 1)];
        setInput(`/${c.name} `);
        setMenuSel(0);
        return;
      }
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

  // Slash commands live in the registry (commands.js). handleSlash is a thin
  // adapter: hand the registry a ctx bag of the engine + state setters it needs.
  const handleSlash = (cmd) => dispatch(cmd, {
    engine: engineRef.current,
    session, mode, edited, messages, todos,
    lastTask: lastTaskRef.current,
    lastReply: lastReplyRef.current,
    add, setMessages, setEdited, setTodos, setSession, setMode,
    setPlanPending, runTask, exit,
  });

  // Send a task to Rhea. `planMode` is captured so we know whether the reply
  // is a plan awaiting approval.
  const runTask = async (msg, planMode) => {
    add('user', msg);
    lastTaskRef.current = msg;          // remember for /retry
    setSteps([]);
    stepsRef.current = [];              // fresh action log for this task
    setTodos([]);          // fresh checklist per task; the turn repopulates it
    setBusy(true);
    setStatus('thinking…');
    try {
      const r = await engineRef.current.send(msg);
      const secs = Math.floor((Date.now() - startRef.current) / 1000);
      lastReplyRef.current = r.text || '';   // remember for /copy
      // Persist the action log onto the reply (collapse consecutive dupes so a
      // repeated 'using run_command…' doesn't spam the transcript).
      const steps = stepsRef.current.filter((s, i, a) => s && s !== a[i - 1]);
      add('rhea', r.text || '(no output)',
        { status: r.status, edited: r.edited || [], edits: r.edits || [],
          secs, steps, doneVerb: pick(DONE_VERBS) });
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
    if (msg.startsWith('/')) {
      // If the autocomplete menu is open, ⏎ runs the HIGHLIGHTED command
      // (so "/re" ⏎ runs /resume, not an unknown-command error).
      if (menu.length) {
        const c = menu[Math.min(menuSel, menu.length - 1)];
        handleSlash(msg.slice(1) === c.name ? msg : `/${c.name}`);
      } else {
        handleSlash(msg);
      }
      return;
    }
    setPlanPending(false);
    runTask(msg, mode === 'plan');
  };

  // ── viewport-filling layout (Claude-Code style) ─────────────────────────────
  // The whole column fills the terminal height (minHeight=rows) so the input is
  // PINNED TO THE BOTTOM, not glued under the banner: banner + message history +
  // todos live in a flexGrow top region that pushes everything else down; the
  // confirm/working spinner, full-width input and status line sit at the bottom.
  // As history overflows the viewport the column grows past it and the terminal
  // scrolls naturally (no alt-screen — that ghosted prior scrollback).
  const inputColor = (MODE_META[mode] || {}).color || AMBER;
  return html`
    <${Box} flexDirection="column" minHeight=${rows - 1} paddingX=${1}>
      <${Box} flexDirection="column" flexGrow=${1}>
        <${Banner} session=${session} model=${model} cwd=${cwd} />

        ${messages.map((m, i) => html`<${Message} key=${i} m=${m} />`)}

        ${todos.length ? html`<${TodoList} todos=${todos} />` : null}
      <//>

      <${Box} flexDirection="column">
        ${confirm ? html`<${ConfirmPanel} c=${confirm} />` : null}

        ${busy ? html`
          <${Box} flexDirection="column" marginBottom=${1}>
            ${steps.slice(-6).map((s, i) => html`<${Text} key=${i} color=${DIM}>  ⎿ ${s}</>`)}
            <${Box}>
              <${Text} color=${AMBER}><${Spinner} type="star" /> </>
              ${session ? html`<${Box}>
                <${Text} color=${AMBER}>${verb}… </>
                <${Text} color=${DIM}>(${elapsed}s · esc to interrupt)</>
              <//>` : html`<${Text} color=${DIM}>${status}</>`}
            <//>
          <//>
        ` : null}

        ${menu.length ? html`<${CommandMenu} matches=${menu} sel=${menuSel} />` : null}

        <${Box} borderStyle="round" borderColor=${inputColor} paddingX=${1}>
          <${Text} color=${AMBER}>› </>
          <${TextInput} value=${input} onChange=${setInput} onSubmit=${submit}
            focus=${!confirm}
            placeholder=${confirm ? (confirm.kind === 'command' || confirm.tool === 'run_command'
                ? '[y] run · [a] always · [n] deny'
                : confirm.tool === 'delete_file' ? '[y] delete · [a] delete all · [n] keep'
                : confirm.tool === 'git_push' ? '[y] push · [n] cancel'
                : confirm.tool === 'open_pr' ? '[y] open PR · [n] cancel'
                : '[y] apply · [a] apply all · [n] skip')
              : planPending ? '⏎ approve & execute the plan — or type a new task'
              : mode === 'plan' ? 'plan mode — what should Rhea plan? (read-only)'
              : 'describe a coding task…'} />
        <//>

        <${StatusBar} session=${session} model=${model} cwd=${cwd} mode=${mode}
          edits=${edited.length} busy=${busy} elapsed=${elapsed} />
      <//>
    <//>
  `;
}
