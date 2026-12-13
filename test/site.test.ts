import { test } from 'node:test';
import assert from 'node:assert/strict';
import { site } from '../src/contract/index.js';

test('AC-03.12 site(): registrable domain, ported from the alpha', () => {
  const cases: [string, string][] = [
    ['https://www.autodoc.de/x', 'autodoc.de'],
    ['https://ldm.gov.lv', 'ldm.gov.lv'],
    ['https://a.b.gov.lv/x', 'b.gov.lv'],
    ['https://shop.example.co.uk', 'example.co.uk'],
    ['https://x.me.uk', 'x.me.uk'],
    ['http://93.184.216.34:8080/x', '93.184.216.34'],
    ['http://[2606:4700::1111]/x', '2606:4700::1111'],
    ['https://www.example.com:8443/a?b=1', 'example.com'],
    ['https://EXAMPLE.com', 'example.com'],
    ['https://münchen.example.de/', 'example.de'],
    ['https://www.münchen.de/', 'xn--mnchen-3ya.de'],
    ['https://bücher.co.uk/', 'xn--bcher-kva.co.uk'],
    // the alpha's cases (test/unit.js in ../scraperhub)
    ['https://www.example.com/a/b?c=1', 'example.com'],
    ['https://example.com', 'example.com'],
    ['https://www.amazon.co.uk/x', 'amazon.co.uk'],
    ['https://news.com.au', 'news.com.au'],
    ['https://www.rakuten.co.jp/', 'rakuten.co.jp'],
    ['https://blog.example.io/x', 'example.io'],
    ['http://1.1.1.1/x', '1.1.1.1'],
    ['https://www.csdd.gov.lv/x', 'csdd.gov.lv'],
    ['https://bema.gov.lv', 'bema.gov.lv'],
    ['https://www.gov.uk/x', 'www.gov.uk'],
    ['https://uj.edu.pl', 'uj.edu.pl'],
    ['https://www.tuwien.ac.at/x', 'tuwien.ac.at'],
    ['https://www.salute.gov.it', 'salute.gov.it'],
    ['https://blog.co.com/x', 'co.com'],
    ['https://a.gov.io', 'a.gov.io'], // over-splits on purpose: the safe way to be wrong
  ];
  for (const [url, want] of cases) assert.equal(site(url), want, url);
  assert.notEqual(site('https://bema.gov.lv'), site('https://ts.gov.lv'), 'two gov.lv agencies never share a row');
  assert.equal(site('www.autodoc.de'), 'autodoc.de', 'a bare host works too');
});
