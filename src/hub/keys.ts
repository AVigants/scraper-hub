import { createHash, randomBytes } from 'node:crypto';

export const hashKey = (key: string) => createHash('sha256').update(key).digest('hex');
// Only the hash is stored; the key is shown once. Prefix tells a client key (shk_) from a worker key (shw_).
export const newKey = (prefix: 'shk' | 'shw') => `${prefix}_${randomBytes(24).toString('base64url')}`;
