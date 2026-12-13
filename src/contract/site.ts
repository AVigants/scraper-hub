import { isIP } from 'node:net';

// Site = registrable domain: the unit anti-bot burns and the key of the per-site queues (ported from the alpha's domainOf).
// A plain last-two-labels split keys amazon.co.uk as "co.uk", so one site's burn would bench every .co.uk site.
// Second-level public suffixes, where the registrable domain is the THIRD label from the right.
// Not the full PSL (10k entries for a bench key is a bad trade): the ccTLDs a scrape fleet actually meets.
const MULTI_LABEL_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'net.uk', 'sch.uk', 'ltd.uk', 'plc.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'id.au',
  'co.nz', 'net.nz', 'org.nz', 'govt.nz', 'ac.nz',
  'co.za', 'org.za', 'net.za', 'web.za',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp',
  'co.kr', 'or.kr', 'ne.kr', 'go.kr',
  'com.br', 'net.br', 'org.br', 'gov.br', 'edu.br',
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn',
  'com.tw', 'org.tw', 'net.tw', 'com.hk', 'org.hk', 'net.hk', 'edu.hk',
  'com.sg', 'com.my', 'com.ph', 'com.vn', 'co.th', 'in.th', 'co.id', 'or.id',
  'co.in', 'net.in', 'org.in', 'gov.in', 'ac.in', 'edu.in', 'firm.in',
  'com.mx', 'com.ar', 'com.co', 'com.pe', 'com.ve', 'com.ec', 'com.uy', 'com.bo',
  'com.py', 'com.do', 'com.gt', 'com.sv', 'com.hn', 'com.ni', 'com.pa', 'co.cr', 'com.pr',
  'com.tr', 'gov.tr', 'edu.tr', 'com.ua', 'com.pl', 'net.pl', 'org.pl', 'gov.pl',
  'com.ru', 'net.ru', 'org.ru', 'co.il', 'org.il', 'net.il', 'ac.il', 'gov.il',
  'com.sa', 'com.eg', 'com.ng', 'com.pk', 'com.bd', 'com.lk', 'com.np',
  'co.ke', 'co.tz', 'co.ug', 'com.gh', 'co.ma', 'com.tn', 'com.dz',
  'com.cy', 'com.mt', 'com.gr', 'com.pt', 'com.es', 'com.de', 'com.se',
  'co.at', 'or.at', 'co.hu', 'com.hr', 'com.ro', 'co.rs', 'com.ee', 'com.lv', 'com.lt'
]);

// Registry-style second levels under a ccTLD. Enumerating pairs was always going to be
// whack-a-mole — `gov.lv` was missing, so all 47 unrelated Latvian government agencies
// shared one bench row and three blocks anywhere across them would have benched a worker
// on the entire government. The generic rule catches the whole family at once: one of
// these labels directly under a two-letter ccTLD is a registry, not a registrant.
// `.com`/`.org`/`.net` are excluded by the ccTLD length check, so `blog.co.com` is safe.
const REGISTRY_LABELS = new Set([
  'com', 'net', 'org', 'gov', 'edu', 'ac', 'co', 'mil', 'int', 'govt', 'gob', 'gouv', 'nom', 'web', 'info', 'biz'
]);

const isCcTld = (label: string) => /^[a-z]{2}$/.test(label);

// Accepts a URL or a bare host. The WHATWG URL parser already lower-cases and punycodes IDN hosts.
export function site(urlOrHost: string): string {
  const host = new URL(urlOrHost.includes('://') ? urlOrHost : `http://${urlOrHost}`).hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) return host; // an address is its own identity, not a domain
  const parts = host.split('.');
  if (parts.length < 3) return host;
  const [second, tld] = parts.slice(-2);
  const multi = MULTI_LABEL_SUFFIXES.has(`${second}.${tld}`) || (isCcTld(tld) && REGISTRY_LABELS.has(second));
  return parts.slice(multi ? -3 : -2).join('.');
}
