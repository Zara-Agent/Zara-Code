#!/usr/bin/env node
// index.js — zara-code TUI entry. Renders the Ink app (normal scrolling mode —
// NOT the alternate screen buffer: alt-screen ghosted prior scrollback through
// the layout on some terminals, making it unusable).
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

render(React.createElement(App, { model, cwd }));
