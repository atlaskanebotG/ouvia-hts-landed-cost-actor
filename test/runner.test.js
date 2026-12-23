import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { HtsLookup } from '../dist/lookup.js';
import { runActor, EVENT_HTS_LOOKUP, EVENT_LANDED_COST } from '../dist/runner.js';
import { validateInput, InputError } from '../dist/input.js';
import { UsitcError } from '../dist/usitc.js';

const load = (n) => JSON.parse(readFileSync(new URL('../fixtures/' + n, import.meta.url)));

function harness({ limitAfter = Infinity, failQueries = [] } = {}) {
    const cotton = load('cotton.json');
    const data = {
        '8517.13.00': load('smartphone_8517_13_00.json'),
        '6109.10.00': cotton,
        '2204.21.50': load('wine.json'),
        none: [],
    };
    const client = {
        async search(q) {
            if (failQueries.includes(q)) throw new UsitcError('USITC returned HTTP 503', 503);
            return data[q] ?? [];
        },
    };
    const pushed = [];
    const charges = [];
    const logs = [];
    const order = [];
    let charged = 0;
    const deps = {
        lookup: new HtsLookup(client),
        pushData: async (r) => { pushed.push(structuredClone(r)); order.push('push'); },
        charge: async (o) => {
            charges.push(o);
            order.push('charge:' + o.eventName);
            charged++;
            return { chargedCount: 1, eventChargeLimitReached: charged >= limitAfter };
        },
        log: { info: (m) => logs.push(m), warning: (m) => logs.push(m), error: (m) => logs.push(m) },
        today: () => '2026-12-23',
    };
    return { deps, pushed, charges, logs, order };
}

test('charges one hts-lookup per query, after records are pushed', async () => {
    const h = harness();
    const s = await runActor(validateInput({ queries: ['8517.13.00', '6109.10.00'], maxResultsPerQuery: 3 }), h.deps);
    assert.equal(s.queriesProcessed, 2);
    assert.equal(h.charges.filter((c) => c.eventName === EVENT_HTS_LOOKUP).length, 2);
    assert.equal(h.charges.filter((c) => c.eventName === EVENT_LANDED_COST).length, 0);
    assert.equal(h.order[h.order.length - 1], 'charge:' + EVENT_HTS_LOOKUP);
    assert.equal(h.pushed.length, 4);
});

test('landed cost charged per calculation on best match only by default', async () => {
    const h = harness();
    const s = await runActor(validateInput({ queries: ['6109.10.00'], maxResultsPerQuery: 5, landedCost: { customsValueUsd: 10000 } }), h.deps);
    assert.equal(s.landedCostCalculations, 1);
    assert.equal(h.charges.filter((c) => c.eventName === EVENT_LANDED_COST).length, 1);
    const withLc = h.pushed.filter((r) => r.landedCost);
    assert.equal(withLc.length, 1);
    assert.equal(withLc[0].landedCost.baseDutyUsd, 1650);
    // calculation is pushed before it is charged
    const i = h.order.indexOf('charge:' + EVENT_LANDED_COST);
    assert.equal(h.order[i - 1], 'push');
});

test('applyTo all charges each returned line', async () => {
    const h = harness();
    const s = await runActor(validateInput({ queries: ['8517.13.00'], landedCost: { customsValueUsd: 100, applyTo: 'all' } }), h.deps);
    assert.equal(s.landedCostCalculations, 1);
});

test('stops gracefully when eventChargeLimitReached', async () => {
    const h = harness({ limitAfter: 2 });
    const s = await runActor(validateInput({ queries: ['8517.13.00', '6109.10.00', '2204.21.50', 'none'] }), h.deps);
    assert.equal(s.stoppedByChargeLimit, true);
    assert.equal(s.queriesProcessed, 2);
    assert.equal(h.charges.length, 2);
    assert.ok(h.logs.some((m) => /spending limit reached/.test(m)));
});

test('stops gracefully when limit reached on a landed-cost charge', async () => {
    const h = harness({ limitAfter: 1 });
    const s = await runActor(validateInput({ queries: ['8517.13.00', '6109.10.00'], landedCost: { customsValueUsd: 1000 } }), h.deps);
    assert.equal(s.stoppedByChargeLimit, true);
    assert.equal(s.queriesProcessed, 1);
    assert.equal(h.charges.length, 1);
});

test('idempotency keys are unique per query/record', async () => {
    const h = harness();
    await runActor(validateInput({ queries: ['8517.13.00', '6109.10.00'], landedCost: { customsValueUsd: 1000 } }), h.deps);
    const keys = h.charges.map((c) => c.idempotencyKey);
    assert.equal(new Set(keys).size, keys.length);
});

test('no results and upstream errors produce explicit records; run continues', async () => {
    const h = harness({ failQueries: ['6109.10.00'] });
    const s = await runActor(validateInput({ queries: ['none', '6109.10.00', '8517.13.00'] }), h.deps);
    assert.equal(s.errors, 1);
    assert.equal(s.queriesProcessed, 3);
    assert.equal(h.pushed[0].status, 'no_results');
    assert.equal(h.pushed[1].status, 'error');
    assert.match(h.pushed[1].message, /503/);
    assert.equal(h.pushed[2].status, 'ok');
});

test('input validation', () => {
    assert.deepEqual(validateInput({ queries: [' a ', 'b'] }).queries, ['a', 'b']);
    assert.deepEqual(validateInput({ queries: 'x1\nx2, x3' }).queries, ['x1', 'x2', 'x3']);
    assert.equal(validateInput({ queries: ['a'] }).maxResultsPerQuery, 10);
    assert.equal(validateInput({ queries: ['a'] }).includeChapter99, false);
    assert.throws(() => validateInput(null), InputError);
    assert.throws(() => validateInput({}), /queries/);
    assert.throws(() => validateInput({ queries: [] }), /No queries/);
    assert.throws(() => validateInput({ queries: [5] }), /Invalid query/);
    assert.throws(() => validateInput({ queries: Array(101).fill('a') }), /At most/);
    assert.throws(() => validateInput({ queries: ['a'], maxResultsPerQuery: 0 }), /maxResultsPerQuery/);
    assert.throws(() => validateInput({ queries: ['a'], maxResultsPerQuery: 2.5 }), /integer/);
    assert.throws(() => validateInput({ queries: ['a'], landedCost: { customsValueUsd: -1 } }), /customsValueUsd/);
    assert.throws(() => validateInput({ queries: ['a'], landedCost: { customsValueUsd: 1, transportMode: 'sea' } }), /transportMode/);
    assert.throws(() => validateInput({ queries: ['a'], landedCost: { customsValueUsd: 1, rateColumn: 'col3' } }), /rateColumn/);
    assert.throws(() => validateInput({ queries: ['a'], landedCost: { customsValueUsd: 1, entryDate: '12/23/2026' } }), /entryDate/);
    assert.throws(() => validateInput({ queries: ['a'], landedCost: { customsValueUsd: 1, specialProgram: 'too long!' } }), /specialProgram/);
    assert.throws(() => validateInput({ queries: ['a'], landedCost: [] }), /object/);
    const ok = validateInput({ queries: ['a'], landedCost: { customsValueUsd: 10, specialProgram: 's', transportMode: 'air' } });
    assert.equal(ok.landedCost.specialProgram, 'S');
    assert.equal(validateInput({ queries: ['a'], landedCost: {} }).landedCost, undefined);
});
