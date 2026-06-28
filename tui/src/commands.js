// commands.js — zara-code's slash-command registry (Claude-Code-style /commands).
// Pure: no Ink/React imports, so it unit-tests with plain `node --test`. Each
// command is { name, aliases?, args?, help, run(ctx) }. `dispatch(input, ctx)`
// parses the line, finds the command, and runs it with a ctx bag (engine +
// state setters). `/help` auto-generates from this array, so adding a command
// is one entry. Async commands return their promise so the caller can await.
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const short = (p) => (p || '').replace(os.homedir(), '~');

// Write text to the system clipboard via the first tool that's installed.
function toClipboard(text) {
  const tools = [['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['pbcopy', []]];
  for (const [bin, args] of tools) {
    const r = spawnSync(bin, args, { input: text });
    if (!r.error && r.status === 0) return bin;
  }
  return null;
}

const have = (bin, args = ['--version']) => !spawnSync(bin, args).error;

export const COMMANDS = [
  // ── existing (migrated from the old handleSlash if-chain) ──
  {
    name: 'help', aliases: ['h', '?'], help: 'show this list',
    run: (ctx) => {
      ctx.add('sys', 'commands:');
      for (const c of COMMANDS)
        ctx.add('sys', `  /${c.name}${c.args ? ' ' + c.args : ''}  — ${c.help}`);
      ctx.add('sys', 'keys: shift+tab cycles mode · esc interrupts · ⏎ on empty prompt approves a pending plan');
    },
  },
  {
    name: 'clear', aliases: ['new'], help: 'wipe the conversation (Rhea forgets)',
    run: (ctx) => {
      ctx.setMessages([]); ctx.setEdited([]); ctx.setTodos([]);
      ctx.engine?.reset();
      ctx.add('sys', 'cleared — Rhea forgot the conversation');
    },
  },
  {
    name: 'model', args: '<tag>', help: 'switch the coder model',
    run: (ctx) => {
      const tag = ctx.args.join(' ').trim();
      if (!tag) { ctx.add('sys', `model: ${ctx.session?.model || '?'} · usage: /model <tag>`); return; }
      ctx.add('sys', `switching model → ${tag}…`);
      return ctx.engine.setModel(tag)
        .then((r) => { ctx.setSession?.((s) => ({ ...s, model: r.model })); ctx.add('sys', `model is now ${r.model} (applies to your next task)`); })
        .catch((e) => ctx.add('error', `model switch failed: ${e.message}`));
    },
  },
  {
    name: 'allow', args: '[clear [prog]]', help: 'list / revoke always-allow command rules',
    run: (ctx) => {
      const arg = ctx.args.join(' ').trim();
      if (arg === 'clear' || arg.startsWith('clear ')) {
        const prog = arg.slice(5).trim();
        return ctx.engine.clearPerms(prog)
          .then((r) => ctx.add('sys', `${prog ? `revoked ${prog}` : 'cleared all rules'} · now: ${(r.allow_cmds || []).join(', ') || '(none)'}`))
          .catch((e) => ctx.add('error', `allow clear failed: ${e.message}`));
      }
      return ctx.engine.listPerms()
        .then((r) => ctx.add('sys', `always-allow: ${(r.allow_cmds || []).join(', ') || '(none)'} · /allow clear [prog] to revoke`))
        .catch((e) => ctx.add('error', `allow failed: ${e.message}`));
    },
  },
  {
    name: 'quit', aliases: ['exit', 'q'], help: 'exit zara-code',
    run: (ctx) => { ctx.engine?.shutdown(); ctx.exit(); },
  },
  {
    name: 'resume', help: 'reload the previous conversation for this project',
    run: (ctx) => ctx.engine.resume()
      .then((r) => {
        if (!r.ok) { ctx.add('sys', r.text || 'nothing to resume'); return; }
        const msgs = (r.turns || []).map((t) => ({
          role: t.role === 'assistant' ? 'rhea' : t.role, text: t.text,
        }));
        ctx.setMessages(msgs.concat([{ role: 'sys',
          text: `resumed ${msgs.length} message(s) from your last session` }]));
      })
      .catch((e) => ctx.add('error', `resume failed: ${e.message}`)),
  },

  // ── session / context ──
  {
    name: 'status', aliases: ['cost'], help: 'model · mode · edits · cwd',
    run: (ctx) => ctx.add('sys',
      `model: ${ctx.session?.model || '?'} · mode: ${ctx.mode} · edits: ${(ctx.edited || []).length} · cwd: ${short(ctx.session?.cwd)}`),
  },
  {
    name: 'plan', help: 'toggle plan mode (read-only) on/off',
    run: (ctx) => {
      const next = ctx.mode === 'plan' ? 'normal' : 'plan';
      ctx.setMode(next); ctx.engine?.setMode(next);
      ctx.add('sys', `mode: ${next}${next === 'plan' ? ' — read-only, Rhea only plans' : ''}`);
    },
  },
  {
    name: 'retry', aliases: ['r'], help: 're-run your last task',
    run: (ctx) => {
      if (!ctx.lastTask) { ctx.add('sys', 'nothing to retry yet'); return; }
      ctx.add('sys', `retrying: ${ctx.lastTask}`);
      ctx.runTask(ctx.lastTask, ctx.mode === 'plan');
    },
  },
  {
    name: 'copy', aliases: ['cp'], help: 'copy Rhea’s last reply to the clipboard',
    run: (ctx) => {
      if (!ctx.lastReply) { ctx.add('sys', 'nothing to copy yet'); return; }
      const bin = toClipboard(ctx.lastReply);
      ctx.add('sys', bin ? `copied last reply (${bin})` : 'no clipboard tool found (install wl-clipboard / xclip)');
    },
  },
  {
    name: 'cwd', help: 'print the working directory',
    run: (ctx) => ctx.add('sys', `cwd: ${ctx.session?.cwd || process.cwd()}`),
  },
  {
    name: 'context', aliases: ['ctx'], help: 'what Rhea currently remembers',
    run: (ctx) => ctx.engine.context()
      .then((r) => ctx.add('sys', `context: ${r.turns} msgs · ~${r.approx_tokens} tokens · last: ${r.summary}`))
      .catch((e) => ctx.add('error', `context failed: ${e.message}`)),
  },
  {
    name: 'compact', help: 'summarize history to free up context',
    run: (ctx) => ctx.engine.compact()
      .then((r) => ctx.add('sys', r.changed ? `compacted ${r.before} → ${r.after} msgs` : 'history already compact'))
      .catch((e) => ctx.add('error', `compact failed: ${e.message}`)),
  },
  {
    name: 'tools', help: 'list Rhea’s tools',
    run: (ctx) => ctx.engine.tools()
      .then((r) => { ctx.add('sys', 'tools:'); (r.tools || []).forEach((t) => ctx.add('sys', `  ${t.name}${t.desc ? ' — ' + t.desc : ''}`)); })
      .catch((e) => ctx.add('error', `tools failed: ${e.message}`)),
  },
  {
    name: 'models', help: 'list installed Ollama models (active marked ●)',
    run: (ctx) => ctx.engine.listModels()
      .then((r) => {
        const models = r.models || [];
        if (!models.length) { ctx.add('sys', 'no models found (is Ollama running?)'); return; }
        ctx.add('sys', 'models:');
        models.forEach((m) => ctx.add('sys', `  ${m.name === r.active ? '●' : ' '} ${m.name}`));
        ctx.add('sys', '/model <tag> to switch');
      })
      .catch((e) => ctx.add('error', `models failed: ${e.message}`)),
  },
  {
    name: 'memory', aliases: ['mem'], help: 'show this project’s CLAUDE.md',
    run: (ctx) => ctx.engine.memory()
      .then((r) => {
        if (!r.exists) { ctx.add('sys', `no CLAUDE.md yet — would live at ${short(r.path)} (/init writes one)`); return; }
        ctx.add('sys', `memory · ${short(r.path)}`);
        ctx.add('sys', r.text);
      })
      .catch((e) => ctx.add('error', `memory failed: ${e.message}`)),
  },
  {
    name: 'todos', aliases: ['tasks'], help: 'show Rhea’s current checklist',
    run: (ctx) => {
      const todos = ctx.todos || [];
      if (!todos.length) { ctx.add('sys', 'no active tasks'); return; }
      const mark = { completed: '✔', in_progress: '▶' };
      const doneN = todos.filter((t) => t.status === 'completed').length;
      ctx.add('sys', `tasks (${doneN}/${todos.length}):`);
      todos.forEach((t) => ctx.add('sys', `  ${mark[t.status] || '○'} ${t.text || t.content || ''}`));
    },
  },
  {
    name: 'config', aliases: ['cfg'], help: 'model · mode · cwd · always-allow rules',
    run: (ctx) => {
      ctx.add('sys', `model:  ${ctx.session?.model || '?'}`);
      ctx.add('sys', `mode:   ${ctx.mode}`);
      ctx.add('sys', `cwd:    ${short(ctx.session?.cwd)}`);
      return ctx.engine.listPerms()
        .then((r) => ctx.add('sys', `allow:  ${(r.allow_cmds || []).join(', ') || '(none)'}`))
        .catch(() => ctx.add('sys', 'allow:  (unavailable)'));
    },
  },
  {
    name: 'run', aliases: ['sh', 'bash'], args: '<cmd>', help: 'run a shell command (gated like any edit)',
    run: (ctx) => {
      const cmd = ctx.args.join(' ').trim();
      if (!cmd) { ctx.add('sys', 'usage: /run <command>'); return; }
      ctx.runTask(`Run this shell command and show me its output verbatim: \`${cmd}\``, false);
    },
  },

  // ── git ──
  {
    name: 'diff', help: 'show working-tree changes',
    run: (ctx) => ctx.engine.gitDiff()
      .then((r) => ctx.add('sys', r.text))
      .catch((e) => ctx.add('error', `diff failed: ${e.message}`)),
  },
  {
    name: 'commit', args: '[msg]', help: 'stage all + commit',
    run: (ctx) => {
      const msg = ctx.args.join(' ').trim();
      return ctx.engine.gitCommit(msg)
        .then((r) => ctx.add(r.ok ? 'sys' : 'error', r.ok ? `committed ${r.hash} — ${r.subject}` : r.text))
        .catch((e) => ctx.add('error', `commit failed: ${e.message}`));
    },
  },
  {
    name: 'log', help: 'recent commits',
    run: (ctx) => ctx.engine.gitLog()
      .then((r) => ctx.add('sys', r.text))
      .catch((e) => ctx.add('error', `log failed: ${e.message}`)),
  },
  {
    name: 'push', help: 'push the current branch to origin',
    run: (ctx) => ctx.engine.gitPush()
      .then((r) => ctx.add(r.ok ? 'sys' : 'error', r.text))
      .catch((e) => ctx.add('error', `push failed: ${e.message}`)),
  },
  {
    name: 'pr', args: '[title]', help: 'open a pull request via gh',
    run: (ctx) => {
      const title = ctx.args.join(' ').trim();
      return ctx.engine.openPr(title)
        .then((r) => ctx.add(r.ok ? 'sys' : 'error', r.ok ? `PR opened — ${r.url || r.text}` : r.text))
        .catch((e) => ctx.add('error', `pr failed: ${e.message}`));
    },
  },
  {
    name: 'undo', help: 'revert Rhea’s last file edit',
    run: (ctx) => ctx.engine.undo()
      .then((r) => ctx.add('sys', r.text))
      .catch((e) => ctx.add('error', `undo failed: ${e.message}`)),
  },
  {
    name: 'redo', help: 're-apply the last undone edit',
    run: (ctx) => ctx.engine.redo()
      .then((r) => ctx.add('sys', r.text))
      .catch((e) => ctx.add('error', `redo failed: ${e.message}`)),
  },

  // ── canned tasks (reuse runTask → go through the normal turn + gates) ──
  {
    name: 'init', help: 'analyse the repo and write a CLAUDE.md',
    run: (ctx) => ctx.runTask('Analyse this project and write a concise CLAUDE.md documenting its structure, how to run it, and key conventions.', false),
  },
  {
    name: 'review', help: 'Rhea reviews the current diff',
    run: (ctx) => ctx.runTask('Review the current working-tree diff for bugs, risky changes, and missing tests. Be specific.', false),
  },
  {
    name: 'test', help: 'detect and run the project’s tests',
    run: (ctx) => ctx.runTask('Detect this project’s test command and run it. Report pass/fail and summarise any failures.', false),
  },

  // ── export + doctor ──
  {
    name: 'export', help: 'save the conversation to a markdown file',
    run: (ctx) => {
      const dir = path.join(os.homedir(), '.zara-code', 'exports');
      mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.md`);
      const md = (ctx.messages || []).map((m) => {
        const who = m.role === 'user' ? '**You**' : m.role === 'rhea' ? '**Rhea**' : `_${m.role}_`;
        return `${who}: ${m.text || ''}`;
      }).join('\n\n');
      writeFileSync(file, `# zara-code session\n\n${md}\n`);
      ctx.add('sys', `exported → ${short(file)}`);
    },
  },
  {
    name: 'doctor', help: 'health check (engine · git · clipboard)',
    run: (ctx) => {
      const clip = ['wl-copy', 'xclip', 'pbcopy'].find((b) => have(b, []));
      ctx.add('sys', `engine: ${ctx.session ? 'up' : 'down'} · model: ${ctx.session?.model || '?'}`);
      ctx.add('sys', `git: ${have('git') ? 'ok' : 'missing'} · clipboard: ${clip || 'none'}`);
    },
  },
];

// Commands matching the current input, for the autocomplete menu. A bare "/"
// lists everything; "/re" filters by name/alias prefix; once a space is typed
// the command is chosen, so the menu closes.
export function matchCommands(input) {
  if (typeof input !== 'string' || !input.startsWith('/')) return [];
  const rest = input.slice(1);
  if (rest.includes(' ')) return [];
  const q = rest.toLowerCase();
  return COMMANDS.filter((c) =>
    c.name.startsWith(q) || (c.aliases || []).some((a) => a.startsWith(q)));
}

export function dispatch(input, ctx) {
  const parts = input.slice(1).trim().split(/\s+/);
  const name = (parts[0] || '').toLowerCase();
  const args = parts.slice(1);
  const cmd = COMMANDS.find((c) => c.name === name || (c.aliases || []).includes(name));
  if (!cmd) { ctx.add('error', `unknown command: /${name}`); return undefined; }
  return cmd.run({ ...ctx, args });
}
