import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calculateLandedCost, computeMpf, computeHmf, computeDuty, selectMpfSchedule } from '../dist/landedCost.js';
import { parseDutyRate, parseSpecialRate } from '../dist/parser.js';

const line = (htsno, g, s = '', o = '') => ({ htsno, general: parseDutyRate(g), special: parseSpecialRate(s), other: parseDutyRate(o) });

test('FY schedules: FY2026 vs FY2027 MPF min/max', () => {
    assert.equal(selectMpfSchedule('2026-05-01').schedule.formalMinUsd, 33.58);
    assert.equal(selectMpfSchedule('2026-09-30').schedule.formalMaxUsd, 651.5);
    assert.equal(selectMpfSchedule('2026-10-01').schedule.formalMinUsd, 34.58);
    assert.equal(selectMpfSchedule('2026-12-23').schedule.formalMaxUsd, 670.86);
    assert.match(selectMpfSchedule('2027-11-01').warning, /FY2028/);
    assert.match(selectMpfSchedule('2025-01-01').warning, /before FY2026/);
});

test('MPF min and max clamping (FY2027)', () => {
    assert.equal(computeMpf(1000, 'formal', '2026-12-23').feeUsd, 34.58); // 3.46 -> min
    assert.equal(computeMpf(10000, 'formal', '2026-12-23').feeUsd, 34.64); // 34.64 within bounds
    assert.equal(computeMpf(500000, 'formal', '2026-12-23').feeUsd, 670.86); // 1732 -> max
    assert.equal(computeMpf(1000, 'formal', '2026-05-01').feeUsd, 33.58);
    assert.equal(computeMpf(500000, 'formal', '2026-05-01').feeUsd, 651.5);
    assert.equal(computeMpf(1000, 'informal_automated', '2026-12-23').feeUsd, 2.77);
    assert.equal(computeMpf(1000, 'informal_manual', '2026-12-23').feeUsd, 8.3);
    assert.equal(computeMpf(1000, 'informal_cbp_prepared', '2026-12-23').feeUsd, 12.45);
});

test('HMF only for ocean', () => {
    assert.equal(computeHmf(10000, 'ocean').feeUsd, 12.5);
    assert.equal(computeHmf(10000, 'air').feeUsd, 0);
    assert.equal(computeHmf(10000, 'ground').feeUsd, 0);
});

test('ocean landed cost, ad valorem', () => {
    const r = calculateLandedCost(line('6109.10.00', '16.5%'), { customsValueUsd: 10000, freightUsd: 800, insuranceUsd: 50, transportMode: 'ocean', quantity: 500, quantityUnit: 'each' }, '2026-12-23');
    assert.equal(r.status, 'calculated');
    assert.equal(r.baseDutyUsd, 1650);
    assert.equal(r.mpfUsd, 34.64);
    assert.equal(r.hmfUsd, 12.5);
    assert.equal(r.totalDutyAndFeesUsd, 1697.14);
    assert.equal(r.totalLandedCostUsd, 12547.14);
    assert.equal(r.landedCostPerUnitUsd, 25.09);
});

test('air landed cost has no HMF', () => {
    const r = calculateLandedCost(line('8517.13.00.00', 'Free'), { customsValueUsd: 10000, transportMode: 'air' }, '2026-12-23');
    assert.equal(r.baseDutyUsd, 0);
    assert.equal(r.hmfUsd, 0);
    assert.equal(r.totalLandedCostUsd, 10034.64);
});

test('additional tariff overlay is user-supplied and separated', () => {
    const r = calculateLandedCost(line('8517.13.00.00', 'Free'), { customsValueUsd: 10000, transportMode: 'ocean', additionalTariffPercent: 25 }, '2026-12-23');
    assert.equal(r.additionalTariffUsd, 2500);
    assert.equal(r.additionalTariffSource, 'user_supplied');
    assert.equal(r.totalDutyAndFeesUsd, 2547.14);
    assert.ok(r.warnings.some((w) => /user-supplied/.test(w)));
});

test('specific duty needs quantity and matching unit', () => {
    const wine = parseDutyRate('6.3¢/liter');
    assert.equal(computeDuty(wine, 10000, 1000, 'liters').dutyUsd, 63);
    assert.equal(computeDuty(wine, 10000, undefined, 'liters').dutyUsd, null);
    assert.match(computeDuty(wine, 10000, 1000, 'kg').reason, /does not match/);
    assert.match(computeDuty(wine, 10000, 1000, undefined).reason, /quantityUnit/);

    const r = calculateLandedCost(line('2204.21.50', '6.3¢/liter'), { customsValueUsd: 10000, transportMode: 'ocean' }, '2026-12-23');
    assert.equal(r.status, 'partial');
    assert.equal(r.baseDutyUsd, null);
    assert.equal(r.totalLandedCostUsd, null);
    assert.equal(r.mpfUsd, 34.64);
});

test('compound duty', () => {
    const r = computeDuty(parseDutyRate('40¢/kg + 10.4%'), 1000, 200, 'kg');
    assert.equal(r.dutyUsd, 184);
});

test('unparseable rate -> null duty with warning', () => {
    const r = calculateLandedCost(line('9101.11.40', '51¢ each + 6.25% on the case and strap, band or bracelet + 5.3% on the battery'), { customsValueUsd: 10000, quantity: 10, quantityUnit: 'each' }, '2026-12-23');
    assert.equal(r.status, 'partial');
    assert.equal(r.baseDutyUsd, null);
    assert.ok(r.warnings.some((w) => /unparsed/.test(w)));
});

test('special column with program (USMCA S) and Column 2', () => {
    const l = line('6109.10.00', '16.5%', 'Free (AU,BH,CL,CO,IL,JO,KR,MA,OM,P,PA,PE,S,SG)', '90%');
    const s = calculateLandedCost(l, { customsValueUsd: 10000, rateColumn: 'special', specialProgram: 'S', transportMode: 'ocean' }, '2026-12-23');
    assert.equal(s.baseDutyUsd, 0);
    assert.equal(s.rateColumnUsed, 'special');
    const noProgram = calculateLandedCost(l, { customsValueUsd: 10000, rateColumn: 'special' }, '2026-12-23');
    assert.equal(noProgram.baseDutyUsd, null);
    assert.ok(noProgram.warnings.some((w) => /requires specialProgram/.test(w)));
    const notListed = calculateLandedCost(l, { customsValueUsd: 10000, rateColumn: 'special', specialProgram: 'A' }, '2026-12-23');
    assert.equal(notListed.baseDutyUsd, null);
    const c2 = calculateLandedCost(l, { customsValueUsd: 10000, rateColumn: 'other', transportMode: 'ocean' }, '2026-12-23');
    assert.equal(c2.baseDutyUsd, 9000);
});

test('specific special-program rate (JO wine)', () => {
    const l = line('2204.21.50', '6.3¢/liter', 'Free (A+,AU,BH,CL,CO,D,E,IL,KR,MA,OM,P,PA,PE,S,SG) 2.8¢/liter (JO)', '33¢/liter');
    const jo = calculateLandedCost(l, { customsValueUsd: 5000, rateColumn: 'special', specialProgram: 'JO', quantity: 900, quantityUnit: 'liter', transportMode: 'ocean' }, '2026-12-23');
    assert.equal(jo.baseDutyUsd, 25.2);
});

test('sources are cited', () => {
    const r = calculateLandedCost(line('6109.10.00', '16.5%'), { customsValueUsd: 100 }, '2026-12-23');
    assert.ok(r.sources.some((s) => s.includes('cbp.gov')));
    assert.ok(r.sources.some((s) => s.includes('2026-15530')));
    assert.ok(r.warnings.some((w) => /assumed "ocean"/.test(w)));
});

test('per-unit landed cost only when quantityUnit matches the line unit', () => {
    const l = line('2204.21.50', '6.3¢/liter');
    const ok = calculateLandedCost(l, { customsValueUsd: 10000, quantity: 1000, quantityUnit: 'liters', transportMode: 'ocean' }, '2026-12-23', ['liters']);
    assert.equal(ok.landedCostPerUnitUsd, 10.11);
    const bad = calculateLandedCost(line('8517.13.00.00', 'Free'), { customsValueUsd: 10000, quantity: 1000, quantityUnit: 'liters', transportMode: 'ocean' }, '2026-12-23', ['No.']);
    assert.equal(bad.landedCostPerUnitUsd, null);
    assert.ok(bad.warnings.some((w) => /PerUnitUsd omitted/.test(w)));
    const byLineUnit = calculateLandedCost(line('6109.10.00', '16.5%'), { customsValueUsd: 10000, quantity: 100, quantityUnit: 'kg', transportMode: 'air' }, '2026-12-23', ['doz.', 'kg']);
    assert.ok(byLineUnit.landedCostPerUnitUsd > 0);
});
