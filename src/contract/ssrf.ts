import { lookup } from 'node:dns/promises';
import { isIP, isIPv4 } from 'node:net';

// SSRF guard (ported from the alpha's validate.js): callers submit arbitrary URLs and workers fetch them.
// Hub checks at submit, worker again before every fetch (DNS can change in between).
// shortcut: DNS can still rebind between this check and the fetch itself, and NAT64 / 6to4 addresses are not decoded; pin the resolved IP when a worker needs it.

const PRIVATE_V4: [string, number][] = [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8], // RFC 1918
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local / cloud metadata
  ['172.16.0.0', 12], // RFC 1918
  ['192.168.0.0', 16], // RFC 1918
  ['192.0.0.0', 24], // IETF protocol assignments
  ['198.18.0.0', 15], // benchmarking
  ['224.0.0.0', 3], // multicast + reserved + broadcast
];

const v4ToLong = (ip: string) => ip.split('.').reduce((acc, oct) => (acc << 8) + parseInt(oct, 10), 0) >>> 0;
const inCidr = (ip: string, base: string, bits: number) => {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (v4ToLong(ip) & mask) === (v4ToLong(base) & mask);
};

export function isPrivateIp(ip: string): boolean {
  if (isIPv4(ip)) return PRIVATE_V4.some(([base, bits]) => inCidr(ip, base, bits));
  const lower = ip.toLowerCase();
  // IPv4-mapped: ::ffff:10.0.0.1, and the hex form URL parsing produces (::ffff:a00:1)
  const dotted = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return isPrivateIp(dotted[1]);
  const hex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const [hi, lo] = [parseInt(hex[1], 16), parseInt(hex[2], 16)];
    return isPrivateIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  if (lower.startsWith('::')) return true; // ::, ::1, deprecated IPv4-compatible
  if (/^fe[89ab]/.test(lower)) return true; // link-local fe80::/10
  if (/^f[cd]/.test(lower)) return true; // unique local fc00::/7
  if (lower.startsWith('ff')) return true; // multicast
  return false;
}

export const parseAllowHosts = (raw = process.env.SSRF_ALLOW_HOSTS) =>
  (raw ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);

export type UrlCheck = { ok: true; url: URL } | { ok: false; error: string };

// allowHosts (tests only) are matched by host name before DNS.
export async function validateUrl(raw: unknown, allowHosts: string[] = []): Promise<UrlCheck> {
  if (!raw || typeof raw !== 'string') return { ok: false, error: 'Missing url' };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: 'Malformed url' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, error: `Unsupported protocol: ${url.protocol}` };
  if (url.username || url.password) return { ok: false, error: 'Credentials in url not allowed' };

  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (allowHosts.includes(host)) return { ok: true, url };
  if (isIP(host)) return isPrivateIp(host) ? { ok: false, error: 'Target resolves to a private address' } : { ok: true, url };

  let records;
  try {
    records = await lookup(host, { all: true });
  } catch {
    return { ok: false, error: 'Hostname does not resolve' };
  }
  if (records.some((r) => isPrivateIp(r.address))) return { ok: false, error: 'Target resolves to a private address' };
  return { ok: true, url };
}
