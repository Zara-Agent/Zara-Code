// engine.js — JSON-RPC 2.0 client over stdio for the zara-code Python engine.
// Spawns `python3 -m zara_code.engine`, frames line-delimited JSON, routes
// responses by id and notifications by method. No deps; pure Node.
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_DIR = path.resolve(__dirname, '..', '..', 'engine'); // ~/zara-code/engine
const ZARA_REPO = process.env.ZARA_REPO || path.join(os.homedir(), 'Desktop', 'Zara');

export class Engine extends EventEmitter {
  constructor({ cwd = process.cwd(), model } = {}) {
    super();
    this.cwd = cwd;
    this.model = model;
    this._id = 0;
    this._pending = new Map();
    this._buf = '';
    this._spawn();
  }

  _spawn() {
    const env = {
      ...process.env,
      PYTHONPATH: [ENGINE_DIR, ZARA_REPO, process.env.PYTHONPATH || ''].join(path.delimiter),
      ZARA_REPO,
      AGENT_DATA_DIR: process.env.AGENT_DATA_DIR || path.join(os.homedir(), '.zara-code', 'agent_data'),
    };
    const python = process.env.ZARA_PYTHON || 'python3';
    this._buf = '';
    this.proc = spawn(python, ['-m', 'zara_code.engine'], { cwd: this.cwd, env });

    this.proc.stdout.on('data', (chunk) => this._onData(chunk));
    this.proc.stderr.on('data', (d) => this.emit('log', d.toString()));
    this.proc.on('exit', (code) => this.emit('exit', code));
    // If python3 can't be spawned (not on PATH, etc.) the child emits 'error';
    // unhandled it would crash the whole TUI. Reject pending calls instead.
    this.proc.on('error', (err) => {
      this.emit('log', `[spawn error] ${err.message}\n`);
      for (const { reject } of this._pending.values()) reject(err);
      this._pending.clear();
    });
  }

  // Abandon the in-flight turn. The Python turn can't be cancelled mid-await,
  // so reject pending calls and respawn a fresh engine process; the caller
  // re-establishes the session with start(). Honest "esc to interrupt".
  interrupt() {
    for (const { reject } of this._pending.values()) reject(new Error('interrupted'));
    this._pending.clear();
    try { this.proc.removeAllListeners(); this.proc.kill('SIGKILL'); } catch { /* ignore */ }
    this._spawn();
  }

  _onData(chunk) {
    this._buf += chunk.toString();
    let nl;
    while ((nl = this._buf.indexOf('\n')) >= 0) {
      const line = this._buf.slice(0, nl).trim();
      this._buf = this._buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && this._pending.has(msg.id)) {
        const { resolve, reject } = this._pending.get(msg.id);
        this._pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method) {
        this.emit('notify', msg.method, msg.params || {});
      }
    }
  }

  _call(method, params) {
    const id = ++this._id;
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  start() { return this._call('session.start', { model: this.model, cwd: this.cwd }); }
  send(message) { return this._call('chat.send', { message }); }
  async setModel(tag) { const r = await this._call('session.set_model', { model: tag }); this.model = r.model; return r; }
  // Permission mode: normal | auto-edits | plan | bypass (TUI shift+tab cycle).
  async setMode(mode) { return this._call('session.set_mode', { mode }); }
  // Answer a confirm.request (decision: 'yes' | 'no' | 'always'). Fire-and-
  // forget — the engine resolves the awaiting write; we don't block the UI.
  confirmRespond(id, decision) { this._call('confirm.respond', { id, decision }).catch(() => {}); }
  // Clear Rhea's conversation memory (paired with the TUI /clear).
  reset() { return this._call('chat.reset', {}).catch(() => {}); }
  // Reload this project's saved conversation (TUI /resume).
  resume() { return this._call('chat.resume', {}); }
  // Persisted "always allow" command rules for this project.
  listPerms() { return this._call('permissions.list', {}); }
  clearPerms(program) { return this._call('permissions.clear', program ? { program } : {}); }
  // Slash-command RPCs (TUI /diff /commit /log /undo /redo /compact /context /tools).
  gitDiff() { return this._call('git.diff', {}); }
  gitCommit(message) { return this._call('git.commit', { message }); }
  gitLog() { return this._call('git.log', {}); }
  undo() { return this._call('edit.undo', {}); }
  redo() { return this._call('edit.redo', {}); }
  compact() { return this._call('chat.compact', {}); }
  context() { return this._call('chat.context', {}); }
  tools() { return this._call('session.tools', {}); }
  gitPush() { return this._call('git.push', {}); }
  openPr(title) { return this._call('git.pr', { title }); }
  listModels() { return this._call('session.models', {}); }
  memory() { return this._call('chat.memory', {}); }
  async shutdown() {
    try { await this._call('shutdown', {}); } catch { /* ignore */ }
    try { this.proc.kill(); } catch { /* ignore */ }
  }
}
