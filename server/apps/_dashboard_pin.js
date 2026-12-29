// Only the PC owner can provision a chart PIN, via deploy/set-dashboard-pin.mjs.
// This lock is independent of Finances and never issues a reusable unlock token.
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { HttpError } from '../http.js';

const derive = promisify(scrypt);
const params = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const valid = (pin) => typeof pin === 'string' && /^\d{4}$/.test(pin);

export const chartPinPath = (dataDir) => path.join(dataDir, 'dashboard', 'networth-pin.json');

export async function createChartPin(pin) {
  if (!valid(pin)) throw new Error('Expected a four-digit PIN.');
  const salt = randomBytes(16);
  const hash = await derive(pin, salt, 32, params);
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}

export function chartPinGuard(dataDir) {
  let failures = 0;
  let blockedUntil = 0;
  let checking = false;
  return async (pin) => {
    const remaining = blockedUntil - Date.now();
    if (remaining > 0) {
      throw new HttpError(429, 'Too many attempts. Try again in a few minutes.', {
        'Retry-After': String(Math.ceil(remaining / 1000)),
      });
    }
    // One check at a time, including across devices.
    if (checking) throw new HttpError(429, 'Please wait a moment and try again.');
    checking = true;
    try {
      let stored;
      try {
        stored = JSON.parse(await readFile(chartPinPath(dataDir), 'utf8'));
        if (typeof stored.salt !== 'string' || !/^[a-f0-9]{32}$/.test(stored.salt)
          || typeof stored.hash !== 'string' || !/^[a-f0-9]{64}$/.test(stored.hash)) {
          throw new Error('Invalid PIN file');
        }
      } catch {
        throw new HttpError(503, 'Net worth is locked. Set up the chart PIN on the PC.');
      }
      if (!valid(pin) || !timingSafeEqual(
        await derive(pin, Buffer.from(stored.salt, 'hex'), 32, params), Buffer.from(stored.hash, 'hex'),
      )) {
        if (++failures >= 5) {
          blockedUntil = Date.now() + 5 * 60_000;
          failures = 0;
        }
        throw new HttpError(401, 'Incorrect PIN.');
      }
      failures = 0;
    } finally {
      checking = false;
    }
  };
}
