import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { UsitcClient, UsitcError, assertAllowedUrl, buildSearchUrl, sanitizeQuery, isHtsCodeQuery, USER_AGENT } from '../dist/usitc.js';

const fixture = (n) => readFileSync(new URL('../fixtures/' + n, import.meta.url), 'utf8');
const jsonResponse = (body, status = 200) => new Response(body, { status, headers: { 'content-type': 'application/json' } });
const noSleep = async () => {};

test('host allowlist: HTTPS and hts.usitc.gov only', () => {
    assert.doesNotThrow(() => assertAllowedUrl(new URL('https://hts.usitc.gov/reststop/search?keyword=x')));
    assert.throws(() => assertAllowedUrl(new URL('http://hts.usitc.gov/reststop/search')), /non-HTTPS/);
    assert.throws(() => assertAllowedUrl(new URL('https://evil.example/reststop/search')), /allowlist/);
    assert.throws(() => assertAllowedUrl(new URL('https://hts.usitc.gov.evil.example/')), /allowlist/);
    assert.throws(() => assertAllowedUrl(new URL('https://hts.usitc.gov:8443/')), /port/);
});

test('URL building encodes the keyword', () => {
    const u = buildSearchUrl('coffee maker & tea');
    assert.equal(u.hostname, 'hts.usitc.gov');
    assert.equal(u.searchParams.get('keyword'), 'coffee maker & tea');
    assert.ok(!u.href.includes(' '));
});

test('query sanitization', () => {
    assert.equal(sanitizeQuery('  coffee   maker '), 'coffee maker');
    assert.throws(() => sanitizeQuery(''), UsitcError);
    assert.throws(() => sanitizeQuery('   '), /empty/);
    assert.throws(() => sanitizeQuery(42), /string/);
    assert.throws(() => sanitizeQuery('a\u0000b'), /control/);
    assert.throws(() => sanitizeQuery('x'.repeat(101)), /longer/);
});

test('HTS code detection', () => {
    assert.equal(isHtsCodeQuery('8517.13.00'), true);
    assert.equal(isHtsCodeQuery('8517130000'), true);
    assert.equal(isHtsCodeQuery('8517'), true);
    assert.equal(isHtsCodeQuery('123'), false);
    assert.equal(isHtsCodeQuery('coffee'), false);
});

test('successful search parses live-shaped fixture and sends OUVIA UA', async () => {
    const calls = [];
    const client = new UsitcClient({
        sleep: noSleep,
        minIntervalMs: 0,
        fetchImpl: async (url, init) => {
            calls.push({ url: String(url), init });
            return jsonResponse(fixture('smartphone_8517_13_00.json'));
        },
    });
    const rows = await client.search('8517.13.00');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].htsno, '8517.13.00.00');
    assert.equal(rows[0].general, 'Free');
    assert.equal(calls[0].init.headers['user-agent'], USER_AGENT);
    assert.match(USER_AGENT, /OUVIA/);
    assert.equal(calls[0].init.redirect, 'manual');
});

test('retries on 503 then succeeds, with backoff', async () => {
    let n = 0;
    const sleeps = [];
    const client = new UsitcClient({
        minIntervalMs: 0,
        backoffBaseMs: 100,
        sleep: async (ms) => { sleeps.push(ms); },
        fetchImpl: async () => (++n < 3 ? new Response('busy', { status: 503 }) : jsonResponse('[]')),
    });
    const rows = await client.search('x1');
    assert.deepEqual(rows, []);
    assert.equal(n, 3);
    assert.deepEqual(sleeps, [100, 200]);
});

test('gives up after maxRetries on 429', async () => {
    let n = 0;
    const client = new UsitcClient({ minIntervalMs: 0, maxRetries: 2, sleep: noSleep, fetchImpl: async () => { n++; return new Response('', { status: 429 }); } });
    await assert.rejects(client.search('abc'), /HTTP 429/);
    assert.equal(n, 3);
});

test('network errors are retried then reported', async () => {
    let n = 0;
    const client = new UsitcClient({ minIntervalMs: 0, maxRetries: 1, sleep: noSleep, fetchImpl: async () => { n++; throw new Error('ECONNRESET'); } });
    await assert.rejects(client.search('abc'), /Network error/);
    assert.equal(n, 2);
});

test('4xx, redirects, non-JSON and non-array are errors without retry', async () => {
    const mk = (resp) => { let n = 0; return [new UsitcClient({ minIntervalMs: 0, sleep: noSleep, fetchImpl: async () => { n++; return resp(); } }), () => n]; };
    let [c, n] = mk(() => new Response('denied', { status: 403 }));
    await assert.rejects(c.search('abc'), /HTTP 403/);
    assert.equal(n(), 1);
    [c] = mk(() => new Response('', { status: 302, headers: { location: 'https://evil.example' } }));
    await assert.rejects(c.search('abc'), /redirect/);
    [c] = mk(() => new Response('<html>', { status: 200 }));
    await assert.rejects(c.search('abc'), /non-JSON/);
    [c] = mk(() => jsonResponse('{"a":1}'));
    await assert.rejects(c.search('abc'), /unexpected JSON shape/);
});

test('invalid query never hits the network', async () => {
    let n = 0;
    const client = new UsitcClient({ fetchImpl: async () => { n++; return jsonResponse('[]'); } });
    await assert.rejects(client.search(''), /empty/);
    assert.equal(n, 0);
});

test('throttling spaces requests', async () => {
    const sleeps = [];
    const client = new UsitcClient({ minIntervalMs: 500, sleep: async (ms) => { sleeps.push(ms); }, fetchImpl: async () => jsonResponse('[]') });
    await client.search('abc');
    await client.search('abd');
    assert.equal(sleeps.length, 1);
    assert.ok(sleeps[0] > 0 && sleeps[0] <= 500);
});
