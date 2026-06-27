import React from 'react';
import { render } from 'ink-testing-library';
import { Box, Text } from 'ink';
import Spinner from 'ink-spinner';
import htm from 'htm';
import { Message } from './src/app.js';
const html = htm.bind(React.createElement);
const AMBER='whiteBright', DIM='#9aa0b4';

// 1) star spinner valid + whimsical working line
const { lastFrame: f1 } = render(html`
  <${Box} flexDirection="column">
    ${['writing strutil.py...','using run_command...'].map((s,i)=>html`<${Text} key=${i} color=${DIM}>  ⎿ ${s}</>`)}
    <${Box}><${Text} color=${AMBER}><${Spinner} type="star"/> </><${Text} color=${AMBER}>Crunching… </><${Text} color=${DIM}>(36s · esc to interrupt)</><//>
  <//>`);
console.log('--- working ---'); console.log(f1());

// 2) completed Rhea message with footer
const { lastFrame: f2 } = render(html`<${Message} m=${{role:'rhea', text:'Added validation + a test.', status:'success', edited:['auth/signup.py'], secs:36, doneVerb:'Crunched'}}/>`);
console.log('--- completed ---'); console.log(f2());
