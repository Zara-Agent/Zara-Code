// app.js — the Ink TUI. Claude-Code-like: chat history, live status spinner,
// input box. Drives the Python engine (Rhea) over stdio JSON-RPC.
import React, { useState, useEffect, useRef } from 'react';
import { Box, Text, useApp, useInput } from 'ink';
import TextInput from 'ink-text-input';
import Spinner from 'ink-spinner';
import htm from 'htm';
import { Engine } from './engine.js';

const html = htm.bind(React.createElement);

export function App({ model, cwd }) {
  const { exit } = useApp();
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [status, setStatus] = useState('starting…');
  const [busy, setBusy] = useState(true);
  const [session, setSession] = useState(null);
  const engineRef = useRef(null);
  const errBuf = useRef('');

  const add = (role, text, extra = {}) =>
    setMessages((m) => [...m, { role, text, ...extra }]);

  useEffect(() => {
    const engine = new Engine({ cwd, model });
    engineRef.current = engine;
    engine.on('notify', (method, params) => {
      if (method === 'stream.status') setStatus(params.text || 'working…');
      if (method === 'stream.error') add('error', params.message || 'error');
    });
    engine.on('log', (d) => { errBuf.current = (errBuf.current + d).slice(-4000); });
    engine.start()
      .then((res) => {
        setSession(res);
        setStatus('');
        setBusy(false);
        add('sys', `Rhea ready · ${res.model} · ${res.cwd}`);
      })
      .catch((e) => { add('error', `engine failed to start: ${e.message}`); setBusy(false); });
    return () => engine.shutdown();
  }, []);

  useInput((inp, key) => {
    if (key.ctrl && inp === 'c') { engineRef.current?.shutdown(); exit(); }
  });

  const submit = async () => {
    const msg = input.trim();
    if (!msg || busy) return;
    setInput('');
    add('user', msg);
    setBusy(true);
    setStatus('Rhea is thinking…');
    try {
      const r = await engineRef.current.send(msg);
      const edited = (r.edited || []);
      add('rhea', r.text || '(no output)', { status: r.status, edited });
    } catch (e) {
      add('error', e.message);
    } finally {
      setBusy(false);
      setStatus('');
    }
  };

  const color = { user: 'cyan', rhea: 'white', sys: 'gray', error: 'red' };
  const label = { user: 'you', rhea: 'Rhea', sys: '·', error: '✗' };

  return html`
    <${Box} flexDirection="column">
      <${Box} marginBottom=${1}>
        <${Text} color="yellow" bold>zara-code </>
        <${Text} color="gray">· ${session ? session.agent : 'Rhea'} · ${session ? session.model : model}</>
      <//>
      ${messages.map((m, i) => html`
        <${Box} key=${i} flexDirection="column" marginBottom=${m.role === 'rhea' ? 1 : 0}>
          <${Box}>
            <${Text} color=${color[m.role] || 'white'} bold>${label[m.role] || m.role}  </>
            <${Text} color=${color[m.role] || 'white'}>${m.text}</>
          <//>
          ${m.edited && m.edited.length ? html`
            <${Text} color="green">   ✎ edited: ${m.edited.join(', ')}${m.status && m.status !== 'success' ? `  [${m.status}]` : ''}</>
          ` : null}
        <//>
      `)}
      ${busy ? html`
        <${Box}>
          <${Text} color="yellow"><${Spinner} type="dots" /> </>
          <${Text} color="gray">${status}</>
        <//>
      ` : html`
        <${Box}>
          <${Text} color="cyan">› </>
          <${TextInput} value=${input} onChange=${setInput} onSubmit=${submit}
            placeholder="describe a coding task… (Ctrl+C to quit)" />
        <//>
      `}
    <//>
  `;
}
