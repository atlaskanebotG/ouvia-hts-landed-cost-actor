import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const read = (p) => JSON.parse(readFileSync(new URL('../' + p, import.meta.url), 'utf8'));

test('actor.json', () => {
    const a = read('.actor/actor.json');
    assert.equal(a.actorSpecification, 1);
    assert.match(a.name, /^[a-z0-9-]+$/);
    assert.match(a.version, /^[0-9]+(\.[0-9]+)+$/);
    assert.equal(a.input, './input_schema.json');
    assert.ok(existsSync(new URL('../.actor/input_schema.json', import.meta.url)));
    assert.equal(a.dockerfile, '../Dockerfile');
    assert.ok(existsSync(new URL('../Dockerfile', import.meta.url)));
    assert.ok(a.minMemoryMbytes <= a.maxMemoryMbytes);
    assert.match(a.title, /^OUVIA/);
});

test('input_schema.json', () => {
    const s = read('.actor/input_schema.json');
    assert.equal(s.schemaVersion, 1);
    assert.equal(s.type, 'object');
    assert.deepEqual(s.required, ['queries']);
    assert.equal(s.properties.queries.type, 'array');
    assert.equal(s.properties.queries.editor, 'stringList');
    const lc = s.properties.landedCost.properties;
    assert.deepEqual(lc.transportMode.enum, ['ocean', 'air', 'ground']);
    assert.deepEqual(lc.rateColumn.enum, ['general', 'special', 'other']);
    for (const [k, p] of Object.entries(s.properties)) {
        assert.ok(p.title && p.type && p.description, k);
    }
});

test('pay_per_event.json matches events charged in code', () => {
    const p = read('.actor/pay_per_event.json');
    const runner = readFileSync(new URL('../src/runner.ts', import.meta.url), 'utf8');
    const names = Object.keys(p);
    assert.deepEqual(names.sort(), ['hts-lookup', 'landed-cost-calculation']);
    let primary = 0;
    for (const [name, e] of Object.entries(p)) {
        assert.ok(e.eventTitle && e.eventDescription, name);
        assert.equal(typeof e.eventPriceUsd, 'number');
        assert.ok(e.eventPriceUsd > 0 && e.eventPriceUsd < 1);
        if (e.isPrimaryEvent) primary++;
        assert.ok(runner.includes("'" + name + "'"), name + ' charged in runner');
    }
    assert.equal(primary, 1);
    assert.ok(!names.includes('apify-actor-start'), 'synthetic start event is not charged in code');
});

test('package.json pins exact versions and has required scripts', () => {
    const p = read('package.json');
    for (const s of ['build', 'test', 'start', 'typecheck']) assert.ok(p.scripts[s], s);
    for (const group of ['dependencies', 'devDependencies']) {
        for (const [n, v] of Object.entries(p[group])) assert.match(v, /^\d+\.\d+\.\d+$/, n + ' pinned');
    }
    assert.ok(existsSync(new URL('../package-lock.json', import.meta.url)));
});

test('Dockerfile uses official Apify Node base image and multi-stage build', () => {
    const d = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
    assert.match(d, /FROM apify\/actor-node:24 AS builder/);
    assert.match(d, /npm ci --omit=dev/);
    assert.match(d, /CMD \["node", "dist\/main.js"\]/);
});
