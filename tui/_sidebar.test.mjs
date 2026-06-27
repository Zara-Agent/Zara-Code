import React from 'react';
import { render } from 'ink-testing-library';
import htm from 'htm';
import { Sidebar } from './src/app.js';
const html = htm.bind(React.createElement);

// 1) empty
const { lastFrame: f1 } = render(html`<${Sidebar} files=${[]} stats=${{}} />`);
console.log('--- sidebar (empty) ---'); console.log(f1());

// 2) populated with +/- stats
const files = [
  '/home/saxil/proj/auth/signup.py',
  '/home/saxil/proj/auth/tests/test_signup.py',
  '/home/saxil/proj/README.md',
];
const stats = {
  '/home/saxil/proj/auth/signup.py': { add: 12, del: 3 },
  '/home/saxil/proj/auth/tests/test_signup.py': { add: 28, del: 0 },
};
const { lastFrame: f2 } = render(html`<${Sidebar} files=${files} stats=${stats} />`);
console.log('--- sidebar (modified) ---'); console.log(f2());

// 3) simulated side-by-side: input column + sidebar (the bottom live frame)
import { Box, Text } from 'ink';
const { lastFrame: f3 } = render(html`
  <${Box} flexDirection="row">
    <${Box} flexGrow=${1} borderStyle="round" borderColor="whiteBright" paddingX=${1}>
      <${Text} color="whiteBright">› </><${Text} color="#9aa0b4">describe a coding task…</>
    <//>
    <${Sidebar} files=${files} stats=${stats} />
  <//>`);
console.log('--- bottom frame (input + sidebar) ---'); console.log(f3());
