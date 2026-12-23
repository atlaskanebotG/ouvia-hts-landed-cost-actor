import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { HtsLookup } from '../dist/lookup.js';

const load = (n) => JSON.parse(readFileSync(new URL('../fixtures/' + n, import.meta.url)));
const fakeClient = (map) => ({
    calls: [],
    async search(q) {
        this.calls.push(q);
        if (!(q in map)) throw new Error('unexpected query ' + q);
        return map[q];
    },
});

test('code lookup returns parsed rates', async () => {
    const c = fakeClient({ '8517.13.00': load('smartphone_8517_13_00.json') });
    const r = await new HtsLookup(c).run('8517.13.00', { maxResults: 10, includeChapter99: false });
    assert.equal(r.queryType, 'hts_code');
    assert.equal(r.records[0].htsno, '8517.13.00.00');
    assert.equal(r.records[0].parsedGeneral.kind, 'free');
    assert.equal(r.records[0].parsedOther.components[0].percent, 35);
    assert.equal(r.bestMatch.htsno, '8517.13.00.00');
});

test('statistical line inherits parent rate via parent query', async () => {
    const cotton = load('cotton.json');
    const stat = cotton.filter((e) => e.htsno === '6109.10.00.12');
    const c = fakeClient({ '6109.10.00.12': stat, '61091000': cotton });
    const r = await new HtsLookup(c).run('6109.10.00.12', { maxResults: 10, includeChapter99: false });
    const rec = r.records[0];
    assert.equal(rec.isStatisticalLine, true);
    assert.equal(rec.ratesInheritedFrom, '6109.10.00');
    assert.equal(rec.general, '16.5%');
    assert.equal(rec.parsedGeneral.kind, 'ad_valorem');
    assert.equal(rec.fullDescription, 'Of cotton > Men\'s (338)');
});

test('statistical lines within the same result set inherit without extra requests', async () => {
    const cotton = load('cotton.json');
    const c = fakeClient({ '6109.10.00': cotton });
    const r = await new HtsLookup(c).run('6109.10.00', { maxResults: 100, includeChapter99: true });
    const child = r.records.find((x) => x.htsno === '6109.10.00.12');
    assert.equal(child.ratesInheritedFrom, '6109.10.00');
    assert.equal(c.calls.length, 1);
});

test('chapter 99 filtered by default', async () => {
    const cotton = load('cotton.json');
    const withC99 = [...cotton, { htsno: '9903.88.03', description: 'China', general: 'The duty provided in the applicable subheading + 25%', special: '', other: '', indent: '0', units: null, footnotes: [] }];
    const c = fakeClient({ q: withC99 });
    const off = await new HtsLookup(c).run('q', { maxResults: 100, includeChapter99: false });
    const on = await new HtsLookup(c).run('q', { maxResults: 100, includeChapter99: true });
    assert.equal(off.records.some((x) => x.isChapter99), false);
    assert.equal(on.records.some((x) => x.isChapter99), true);
});

test('keyword best match prefers description matching the keyword and survives maxResults cut', async () => {
    const rows = [
        { htsno: '0901', description: 'Coffee, whether or not roasted', general: null, special: null, other: null, indent: '0' },
        { htsno: '0901.11.00', description: 'Not decaffeinated', general: 'Free', special: '', other: 'Free', indent: '2' },
        { htsno: '8516.71.00', description: 'Coffee or tea makers', general: '3.7%', special: '', other: '40%', indent: '2' },
    ];
    const c = fakeClient({ 'coffee maker': rows });
    const r = await new HtsLookup(c).run('coffee maker', { maxResults: 2, includeChapter99: false });
    assert.equal(r.bestMatch.htsno, '8516.71.00');
    assert.equal(r.records.length, 2);
    assert.ok(r.records.some((x) => x.htsno === '8516.71.00'));
});

test('wine specific rate fixture', async () => {
    const c = fakeClient({ '2204.21.50': load('wine.json') });
    const r = await new HtsLookup(c).run('2204.21.50', { maxResults: 3, includeChapter99: false });
    assert.equal(r.records[0].parsedGeneral.kind, 'specific');
    assert.equal(r.records[0].parsedSpecial.programRates.length, 2);
});

test('no results', async () => {
    const c = fakeClient({ zzzz: [] });
    const r = await new HtsLookup(c).run('zzzz', { maxResults: 3, includeChapter99: false });
    assert.equal(r.records.length, 0);
    assert.equal(r.bestMatch, null);
});

test('fullDescription does not pick ancestors from a different heading in keyword results', async () => {
    const rows = [
        { htsno: '2101', description: 'Extracts of coffee', general: null, special: null, other: null, indent: '0' },
        { htsno: '2101.30.00.00', description: 'Roasted chicory', general: '2.1¢/kg', special: '', other: '', indent: '1' },
        { htsno: '8516.71.00', description: 'Coffee or tea makers', general: '3.7%', special: '', other: '40%', indent: '2' },
    ];
    const c = fakeClient({ 'coffee maker': rows });
    const r = await new HtsLookup(c).run('coffee maker', { maxResults: 5, includeChapter99: false });
    assert.equal(r.records.find((x) => x.htsno === '8516.71.00').fullDescription, 'Coffee or tea makers');
});
