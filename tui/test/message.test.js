// message.test.js — Rhea's reply must persist the action log (what she did),
// not just her prose. Renders the Message component with ink-testing-library
// and asserts the steps survive into the transcript. Run: `node --test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { render } from 'ink-testing-library';
import { Message } from '../src/app.js';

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
