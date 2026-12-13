// QA slice 03: AC-03.12 site() = registrable domain. Imports the built contract from dist/ (not src/).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = resolve(process.env.SH_ROOT || process.cwd());
const { site } = await import(pathToFileURL(join(ROOT, 'dist/src/contract/index.js')).href);

test('AC-03.12 site(): the spec cases', () => {
  const cases = {
    'https://www.autodoc.de/x': 'autodoc.de',
    'www.autodoc.de': 'autodoc.de',
    'https://ldm.gov.lv/a': 'ldm.gov.lv',
    'https://a.b.gov.lv/': 'b.gov.lv',
    'https://shop.example.co.uk/': 'example.co.uk',
    'https://x.me.uk/': 'x.me.uk',
    'http://127.0.0.1/': '127.0.0.1',
    'http://127.0.0.1:8080/': '127.0.0.1',
    'http://[::1]:3000/': '::1',
    'https://www.autodoc.de:8443/': 'autodoc.de',
    'https://deep.sub.www.autodoc.de/': 'autodoc.de',
    'https://WWW.AutoDoc.DE/': 'autodoc.de',
    'https://www.bücher.de/': 'xn--bcher-kva.de',
    'https://shop.münchen.de/': 'xn--mnchen-3ya.de',
    'https://amazon.co.uk/': 'amazon.co.uk',
    'https://www.amazon.co.uk/': 'amazon.co.uk',
    'https://example.com/': 'example.com',
    'https://localhost/': 'localhost',
    'https://blog.co.com/': 'co.com',
    'https://news.com.au': 'news.com.au',
    'https://www.rakuten.co.jp/': 'rakuten.co.jp',
    'https://blog.example.io/x': 'example.io',
    'http://1.1.1.1/x': '1.1.1.1',
    'https://www.csdd.gov.lv/x': 'csdd.gov.lv',
    'https://bema.gov.lv': 'bema.gov.lv',
    'https://www.gov.uk/x': 'www.gov.uk',
    'https://uj.edu.pl': 'uj.edu.pl',
    'https://www.tuwien.ac.at/x': 'tuwien.ac.at',
    'https://www.salute.gov.it': 'salute.gov.it',
    'https://a.gov.io': 'a.gov.io',
  };
  for (const [input, want] of Object.entries(cases)) assert.equal(site(input), want, input);
});
