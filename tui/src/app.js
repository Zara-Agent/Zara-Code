// app.js — the zara-code Ink TUI. Claude-Code / opencode-style layout:
//   banner · message history (› you / ⏺ Rhea / ⎿ results) · rounded input · footer.
// Accent = bright white (ANSI whiteBright — renders consistently on any term).
// Drives the Python engine (Rhea) over stdio JSON-RPC. Buildless via htm.
import React, { useState, useEffect, useRef } from 'react';
import { Box, Text, useApp, useInput } from 'ink';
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

const short = (p) => p.replace(os.homedir(), '~');

function Banner({ session, model, cwd }) {
  return html`
    <${Box} flexDirection="column" marginBottom=${1}>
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
  const engineRef = useRef(null);

  const add = (role, text, extra = {}) => setMessages((m) => [...m, { role, text, ...extra }]);

  useEffect(() => {
    const engine = new Engine({ cwd, model });
    engineRef.current = engine;
    engine.on('notify', (method, params) => {
      if (method === 'stream.status') setStatus(params.text || 'working…');
      if (method === 'stream.step') setSteps((s) => [...s, params.text || '']);
      if (method === 'stream.error') add('error', params.message || 'error');
    });
    engine.start()
      .then((res) => { setSession(res); setBusy(false); setStatus('');
        add('sys', `ready — type a task, /help for commands`); })
      .catch((e) => { add('error', `engine failed to start: ${e.message}`); setBusy(false); });
    return () => engine.shutdown();
  }, []);

  useInput((inp, key) => {
    if (key.ctrl && inp === 'c') { engineRef.current?.shutdown(); exit(); }
  });

  const handleSlash = (cmd) => {
    const [name, ...rest] = cmd.slice(1).split(' ');
    if (name === 'quit' || name === 'exit' || name === 'q') { engineRef.current?.shutdown(); exit(); return true; }
    if (name === 'clear') { setMessages([]); return true; }
    if (name === 'help') {
      add('sys', 'commands:  /clear  ·  /quit  ·  (relaunch with --model <tag> to switch coder)');
      return true;
    }
    add('error', `unknown command: /${name}`);
    return true;
  };

  const submit = async () => {
    const msg = input.trim();
    if (!msg || busy) return;
    setInput('');
    if (msg.startsWith('/')) { handleSlash(msg); return; }
    add('user', msg);
    setSteps([]);
    setBusy(true);
    setStatus('thinking…');
    try {
      const r = await engineRef.current.send(msg);
      add('rhea', r.text || '(no output)', { status: r.status, edited: r.edited || [] });
    } catch (e) {
      add('error', e.message);
    } finally { setBusy(false); setStatus(''); setSteps([]); }
  };

  return html`
    <${Box} flexDirection="column" paddingX=${1}>
      <${Banner} session=${session} model=${model} cwd=${cwd} />

      ${messages.map((m, i) => html`<${Message} key=${i} m=${m} />`)}

      ${busy ? html`
        <${Box} flexDirection="column" marginTop=${1}>
          ${steps.slice(0, -1).slice(-6).map((s, i) => html`
            <${Text} key=${i} color=${DIM}>  ⎿ ${s}</>
          `)}
          <${Box}>
            <${Text} color=${AMBER}><${Spinner} type="dots" /> </>
            <${Text}>${steps.length ? steps[steps.length - 1] : status}</>
          <//>
        <//>
      ` : html`
        <${Box} flexDirection="column" marginTop=${1}>
          <${Box} borderStyle="round" borderColor=${AMBER} paddingX=${1}>
            <${Text} color=${AMBER}>› </>
            <${TextInput} value=${input} onChange=${setInput} onSubmit=${submit}
              placeholder="describe a coding task…" />
          <//>
          <${Box} paddingX=${1}>
            <${Text} color=${DIM}>${session ? session.model : ''}  ·  ⏎ send  ·  /help  ·  ^C quit</>
          <//>
        <//>
      `}
    <//>
  `;
}
