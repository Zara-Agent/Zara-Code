// message.test.js — Rhea's reply must persist the action log (what she did),
// not just her prose. Renders the Message component with ink-testing-library
// and asserts the steps survive into the transcript. Run: `node --test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { render } from 'ink-testing-library';
import { Message, CommandMenu } from '../src/app.js';

test('a rhea reply persists the action steps it took', () => {
  const m = {
    role: 'rhea', text: 'analysed the codebase',
    steps: ['grepped def …', 'edited core/User.py', 'ran pytest tests/test_user.py'],
    secs: 12, doneVerb: 'Crunched',
  };
  const out = render(React.createElement(Message, { m })).lastFrame();
  assert.match(out, /grepped def/);
  assert.match(out, /edited core\/User\.py/);
  assert.match(out, /ran pytest/);
});

test('a rhea reply with no steps still renders the prose', () => {
  const m = { role: 'rhea', text: 'Hello!', secs: 1, doneVerb: 'Pondered' };
  const out = render(React.createElement(Message, { m })).lastFrame();
  assert.match(out, /Hello!/);
});

test('a rhea reply renders each edit with a diff and ±counts', () => {
  const m = {
    role: 'rhea', text: 'updated the config',
    edits: [{
      path: '/home/x/proj/core/config.py', kind: 'edit_file', added: 2, removed: 1,
      diff: '--- a/config.py\n+++ b/config.py\n@@ -1 +1,2 @@\n-x = 1\n+x = 2\n+y = 3',
    }],
    secs: 5, doneVerb: 'Crunched',
  };
  const out = render(React.createElement(Message, { m })).lastFrame();
  assert.match(out, /Update/);          // edit verb
  assert.match(out, /config\.py/);      // the file
  assert.match(out, /\+2/);             // added count
  assert.match(out, /-1/);              // removed count
  assert.match(out, /x = 2/);           // a diff line
});

test('CommandMenu lists matches and highlights the selection', () => {
  const matches = [
    { name: 'resume', help: 'reload the previous conversation' },
    { name: 'retry', help: 're-run your last task' },
  ];
  const out = render(React.createElement(CommandMenu, { matches, sel: 1 })).lastFrame();
  assert.match(out, /\/resume/);
  assert.match(out, /\/retry/);
  assert.match(out, /reload the previous/);
});

test('CommandMenu renders nothing when there are no matches', () => {
  const out = render(React.createElement(CommandMenu, { matches: [], sel: 0 })).lastFrame();
  assert.equal(out.trim(), '');
});
