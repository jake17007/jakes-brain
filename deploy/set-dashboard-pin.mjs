// Run on the PC. Supply the PIN through a pipe, never a command argument.
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { chartPinPath, createChartPin } from '../server/apps/_dashboard_pin.js';

if (process.stdin.isTTY || process.argv.length !== 2) {
  throw new Error('Pipe a four-digit PIN to this command over stdin.');
}
const dest = chartPinPath(process.env.JAKESDATA_DATA || path.join(homedir(), 'jakes-data-app-data'));
let input = '';
for await (const chunk of process.stdin) {
  input += chunk;
  if (input.length > 6) throw new Error('Expected a four-digit PIN.');
}
const stored = await createChartPin(input.replace(/\r?\n$/, ''));
await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
const tmp = dest + '.' + process.pid + '.tmp';
await writeFile(tmp, JSON.stringify(stored), { mode: 0o600, flag: 'wx' });
await rename(tmp, dest);
console.log('Dashboard PIN saved.');
