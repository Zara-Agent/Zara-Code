#!/usr/bin/env node
// index.js — zara-code TUI entry. Renders the Ink app full-screen.
//   zara-code [--model <tag>] [--cwd <dir>]
import React from 'react';
import { render } from 'ink';
import { App } from './app.js';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};

const model = opt('--model', process.env.ZARA_CODE_MODEL || undefined);
const cwd = opt('--cwd', process.cwd());

// Full-screen: switch to the alternate screen buffer (like vim / opencode) so
// the fixed banner/body/sidebar/input/status layout owns the whole terminal and
// restores the user's scrollback on exit. We enter the alt buffer, then clear
// BOTH the screen (2J) and the scrollback (3J) and home the cursor — without
// 3J some terminals leave the prior scrollback faintly visible behind the
// (un-backgrounded) gaps in the layout.
const ENTER_ALT = '\x1b[?1049h\x1b[2J\x1b[3J\x1b[H';
const LEAVE_ALT = '\x1b[?1049l';
let restored = false;
const restore = () => {
  if (restored) return;
  restored = true;
  try { process.stdout.write(LEAVE_ALT); } catch { /* ignore */ }
};

if (process.stdout.isTTY) process.stdout.write(ENTER_ALT);

const app = render(React.createElement(App, { model, cwd }));

app.waitUntilExit().then(restore).catch(restore);
process.on('exit', restore);
process.on('SIGINT', () => { restore(); process.exit(0); });
process.on('SIGTERM', () => { restore(); process.exit(0); });
