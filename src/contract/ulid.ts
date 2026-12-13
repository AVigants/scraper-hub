import { randomBytes } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
let lastTime = -1;
let lastRand = 0n;

// Sortable unique id (ULID). Monotonic inside one process: two ids in the same millisecond still sort in call order.
export function ulid(now = Date.now()): string {
  if (now <= lastTime) {
    now = lastTime;
    lastRand += 1n;
  } else {
    lastTime = now;
    lastRand = BigInt('0x' + randomBytes(10).toString('hex'));
  }
  let big = (BigInt(now) << 80n) | lastRand;
  let out = '';
  for (let i = 0; i < 26; i++) {
    out = ALPHABET[Number(big & 31n)] + out;
    big >>= 5n;
  }
  return out;
}

export const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
