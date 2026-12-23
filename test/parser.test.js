import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { parseDutyRate, parseSpecialRate, resolveSpecialProgram, canonicalUnit } from '../dist/parser.js';

test('Free', () => {
    const r = parseDutyRate('Free');
    assert.equal(r.kind, 'free');
    assert.equal(r.computable, true);
    assert.equal(parseDutyRate('free ').kind, 'free');
});

test('ad valorem', () => {
    const r = parseDutyRate('16.5%');
    assert.equal(r.kind, 'ad_valorem');
    assert.deepEqual(r.components, [{ kind: 'ad_valorem', percent: 16.5 }]);
    assert.equal(parseDutyRate('3.7% ').components[0].percent, 3.7);
});

test('specific duties: cents, dollars, units', () => {
    let r = parseDutyRate('6.3¢/liter');
    assert.equal(r.kind, 'specific');
    assert.equal(r.components[0].amountUsd, 0.063);
    assert.equal(r.components[0].unit, 'liter');

    r = parseDutyRate('$1.24/t');
    assert.equal(r.components[0].amountUsd, 1.24);
    assert.equal(r.components[0].unit, 't');

    r = parseDutyRate('$4.91/t');
    assert.equal(r.components[0].amountUsd, 4.91);

    r = parseDutyRate('2.5¢/kg');
    assert.equal(r.components[0].amountUsd, 0.025);
    assert.equal(r.components[0].unit, 'kg');

    r = parseDutyRate('$1.20/doz.');
    assert.equal(r.components[0].unit, 'doz');
    assert.equal(r.components[0].amountUsd, 1.2);
});

test('compound duties', () => {
    const r = parseDutyRate('40¢/kg + 10.4%');
    assert.equal(r.kind, 'compound');
    assert.equal(r.components.length, 2);
    assert.equal(r.components[0].amountUsd, 0.4);
    assert.equal(r.components[1].percent, 10.4);
    assert.equal(r.computable, true);
    assert.equal(parseDutyRate('47.4¢/kg +12.2%').kind, 'compound');
});

test('component-specific watch rates are unparsed, not guessed', () => {
    const r = parseDutyRate('51¢ each + 6.25% on the case and strap, band or bracelet + 5.3% on the battery');
    assert.equal(r.kind, 'unparsed');
    assert.equal(r.computable, false);
    assert.equal(r.needsManualReview, true);
    assert.match(r.note, /parts of the article/);
});

test('sub-basis specific duties and formula rates are unparsed', () => {
    for (const s of [
        '16.9¢/kg of total sugars + 5.1%',
        '3.6606¢/kg of total sugars',
        '1.4606¢/kg less 0.020668¢/kg for each degree under 100 degrees (and fractions of a degree in proportion) but not less than 0.943854¢/kg',
        'The duty provided in the applicable subheading + 25%',
    ]) {
        const r = parseDutyRate(s);
        assert.equal(r.computable, false, s);
        assert.equal(r.needsManualReview, true, s);
    }
    assert.equal(parseDutyRate('The duty provided in the applicable subheading + 25%').kind, 'reference');
    assert.equal(parseDutyRate('No change').kind, 'no_change');
});

test('blank and null rates', () => {
    assert.equal(parseDutyRate('', { isStatisticalLine: true }).kind, 'inherited');
    assert.equal(parseDutyRate(null, { isStatisticalLine: true }).kind, 'inherited');
    assert.equal(parseDutyRate(null).kind, 'heading');
    assert.equal(parseDutyRate('   ').needsManualReview, true);
    assert.equal(parseDutyRate('abc').kind, 'unparsed');
    assert.equal(parseDutyRate('5% +').kind, 'unparsed');
    assert.equal(parseDutyRate('3¢/furlong').kind, 'unparsed');
});

test('special column: program lists', () => {
    const s = parseSpecialRate('Free (AU,BH,CL,CO,IL,JO,KR,MA,OM,P,PA,PE,S,SG)');
    assert.equal(s.programRates.length, 1);
    assert.ok(s.programs.includes('S'));
    assert.equal(s.programRates[0].parsed.kind, 'free');
    assert.equal(s.needsManualReview, false);

    const spaced = parseSpecialRate('Free (A+,AU,BH,CL,CO,D,E, IL,JO,KR,MA,OM,P,PA,PE,S, SG)');
    assert.ok(spaced.programs.includes('SG'));
    assert.ok(spaced.programs.includes('A+'));
});

test('special column: multiple program groups', () => {
    const s = parseSpecialRate('Free (A+,AU,BH,CL,CO,D,E,IL,KR,MA,OM,P,PA,PE,S,SG) 2.8¢/liter (JO)');
    assert.equal(s.programRates.length, 2);
    const jo = resolveSpecialProgram(s, 'JO');
    assert.equal(jo.parsed.kind, 'specific');
    assert.equal(jo.parsed.components[0].amountUsd, 0.028);
    assert.equal(resolveSpecialProgram(s, 's').parsed.kind, 'free');
    const miss = resolveSpecialProgram(s, 'CN');
    assert.equal(miss.parsed, null);
    assert.match(miss.reason, /not listed/);

    const jp = parseSpecialRate('Free (A,AU,BH,CL,CO,D,E,IL,JO,KR,MA,OM,P,PA,PE,S,SG) 1.2% (JP)');
    assert.equal(resolveSpecialProgram(jp, 'JP').parsed.components[0].percent, 1.2);
});

test('special column: references to Chapter 98 subheadings', () => {
    const s = parseSpecialRate('Free (BH,CL,JO,KR,OM,SG) See 9822.05.20 (P+) See 9822.06.10 (PE) See 9822.08.01 (CO) See 9822.09.17 (PA) See 9823.10.01-9823.10.45 (S+) See 9822.03.01(MA)');
    assert.equal(s.references.length, 6);
    assert.equal(s.needsManualReview, true);
    const p = resolveSpecialProgram(s, 'P+');
    assert.equal(p.parsed, null);
    assert.match(p.reason, /9822\.05\.20/);
    assert.equal(resolveSpecialProgram(s, 'BH').parsed.kind, 'free');
});

test('special column: Free / No change / empty / malformed', () => {
    assert.equal(parseSpecialRate('Free').programRates[0].parsed.kind, 'free');
    assert.equal(resolveSpecialProgram(parseSpecialRate('Free'), 'S').parsed.kind, 'free');
    assert.match(parseSpecialRate('No change').note, /No change/);
    assert.equal(parseSpecialRate('').programRates.length, 0);
    assert.equal(parseSpecialRate(null).programRates.length, 0);
    assert.equal(parseSpecialRate('Free (A, B').needsManualReview, true);
    assert.equal(parseSpecialRate('garbage text').needsManualReview, true);
    assert.equal(parseSpecialRate('Free (A) trailing').needsManualReview, true);
});

test('canonical units', () => {
    assert.equal(canonicalUnit('Liters'), 'liter');
    assert.equal(canonicalUnit('doz.'), 'doz');
    assert.equal(canonicalUnit('No.'), 'each');
    assert.equal(canonicalUnit('prs.'), 'prs');
    assert.equal(canonicalUnit('furlong'), null);
    assert.equal(canonicalUnit(''), null);
});

test('every rate string in the saved live USITC fixtures is classified without throwing', () => {
    let total = 0;
    const kinds = {};
    for (const f of readdirSync(new URL('../fixtures/', import.meta.url))) {
        for (const e of JSON.parse(readFileSync(new URL('../fixtures/' + f, import.meta.url)))) {
            for (const v of [e.general, e.other]) {
                const r = parseDutyRate(v, { isStatisticalLine: e.htsno.replace(/\D/g, '').length === 10 });
                kinds[r.kind] = (kinds[r.kind] ?? 0) + 1;
                total++;
                if (r.computable) assert.ok(r.components.length > 0 || r.kind === 'free');
            }
            const s = parseSpecialRate(e.special);
            assert.equal(typeof s.needsManualReview, 'boolean');
        }
    }
    assert.ok(total > 100);
    assert.ok(kinds.ad_valorem > 0 && kinds.specific > 0 && kinds.free > 0);
});
