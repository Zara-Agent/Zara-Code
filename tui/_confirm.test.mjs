import React from 'react';
import { render } from 'ink-testing-library';
import htm from 'htm';
import { ConfirmPanel, StatusBar } from './src/app.js';
const html = htm.bind(React.createElement);

// 1) confirm-before-write panel with a colored unified diff
const preview = [
  '--- auth/signup.py', '+++ auth/signup.py',
  '@@ -1,3 +1,5 @@', ' def signup(u):',
  '-    return save(u)', '+    if not u.email:',
  '+        raise ValueError("email required")', '+    return save(u)',
].join('\n');
const { lastFrame: f1 } = render(html`
  <${ConfirmPanel} c=${{ id: 1, tool: 'edit_file', path: '/home/saxil/proj/auth/signup.py', preview }} />`);
console.log('--- confirm panel ---'); console.log(f1());

// 2) status bar — idle and busy
const { lastFrame: f2 } = render(html`
  <${StatusBar} session=${{ model: 'qwen2.5-coder:latest', cwd: '/home/saxil/proj' }}
    cwd="/home/saxil/proj" edits=${3} busy=${false} elapsed=${0} />`);
console.log('--- status bar (idle) ---'); console.log(f2());

const { lastFrame: f3 } = render(html`
  <${StatusBar} session=${{ model: 'kimi-k2.5:cloud', cwd: '/home/saxil/proj' }}
    cwd="/home/saxil/proj" edits=${1} busy=${true} elapsed=${42} />`);
console.log('--- status bar (busy) ---'); console.log(f3());
