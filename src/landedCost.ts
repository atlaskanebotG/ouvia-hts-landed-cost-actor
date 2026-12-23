/**
 * Landed-cost calculator: US customs duty (from the USITC rate) + user-supplied
 * additional tariff overlay + CBP Merchandise Processing Fee + Harbor Maintenance Fee
 * + user-supplied freight and insurance.
 *
 * Deterministic parts (base duty from a parsed ad valorem / specific / compound rate,
 * MPF, HMF) are kept separate from user-supplied assumptions (additionalTariffPercent
 * for Section 301 / 232 / reciprocal / Chapter 99 overlays, freight, insurance).
 * When the duty cannot be computed deterministically, duty fields are null and a
 * warning explains why. Nothing is estimated.
 */
import { canonicalUnit, resolveSpecialProgram } from './parser.js';
import type { LandedCostBreakdown, LandedCostInput, ParsedDutyRate, ParsedSpecialRate, RateColumn } from './types.js';

export const SOURCES = {
    usitc: 'https://hts.usitc.gov/reststop/search',
    cbpFeeTable: 'https://www.cbp.gov/trade/basic-import-export/user-fee-table',
    fy2026: 'https://www.federalregister.gov/documents/2025/07/23/2025-13869/customs-user-fees-to-be-adjusted-for-inflation-in-fiscal-year-2026-cbp-dec-25-10',
    fy2027: 'https://www.federalregister.gov/documents/2026/07/31/2026-15530/customs-user-fees-to-be-adjusted-for-inflation-in-fiscal-year-2027',
} as const;

/** MPF ad valorem rate for formal entries: 0.3464% (unchanged; see FY2026 notice, 90 FR 34665). */
export const MPF_RATE = 0.003464;

export interface MpfSchedule {
    fiscalYear: string;
    from: string; // inclusive ISO date
    to: string | null; // inclusive ISO date, null = open ended (until superseded)
    formalMinUsd: number;
    formalMaxUsd: number;
    informalAutomatedUsd: number;
    informalManualUsd: number;
    informalCbpPreparedUsd: number;
    source: string;
}

/** Official CBP COBRA fee schedules. FY2028 amounts are not encoded; later dates use FY2027 with a warning. */
export const MPF_SCHEDULES: MpfSchedule[] = [
    {
        fiscalYear: 'FY2026', from: '2025-10-01', to: '2026-09-30',
        formalMinUsd: 33.58, formalMaxUsd: 651.5,
        informalAutomatedUsd: 2.69, informalManualUsd: 8.06, informalCbpPreparedUsd: 12.09,
        source: SOURCES.fy2026,
    },
    {
        fiscalYear: 'FY2027', from: '2026-10-01', to: null,
        formalMinUsd: 34.58, formalMaxUsd: 670.86,
        informalAutomatedUsd: 2.77, informalManualUsd: 8.3, informalCbpPreparedUsd: 12.45,
        source: SOURCES.fy2027,
    },
];

/** Harbor Maintenance Fee: 0.125% of cargo value, commercial vessel (ocean) imports only. */
export const HMF_RATE = 0.00125;

export function roundCents(n: number): number {
    return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function selectMpfSchedule(entryDate: string): { schedule: MpfSchedule; warning?: string } {
    for (const s of MPF_SCHEDULES) {
        if (entryDate >= s.from && (s.to === null || entryDate <= s.to)) {
            if (s.to === null && entryDate >= '2027-10-01') {
                return { schedule: s, warning: `Entry date ${entryDate} is in FY2028 or later; FY2027 MPF min/max used. Verify the FY2028 CBP fee notice.` };
            }
            return { schedule: s };
        }
    }
    return { schedule: MPF_SCHEDULES[0], warning: `Entry date ${entryDate} is before FY2026; FY2026 MPF amounts used. Verify historical CBP fees.` };
}

export interface MpfResult {
    feeUsd: number;
    detail: Record<string, unknown>;
    warning?: string;
}

/** Compute the Merchandise Processing Fee for one entry. */
export function computeMpf(customsValueUsd: number, entryType: NonNullable<LandedCostInput['entryType']>, entryDate: string): MpfResult {
    const { schedule, warning } = selectMpfSchedule(entryDate);
    const base = { fiscalYear: schedule.fiscalYear, entryType, source: schedule.source };
    if (entryType === 'formal') {
        const raw = customsValueUsd * MPF_RATE;
        const fee = Math.min(Math.max(raw, schedule.formalMinUsd), schedule.formalMaxUsd);
        return {
            feeUsd: roundCents(fee),
            detail: { ...base, rate: MPF_RATE, unclampedUsd: roundCents(raw), minUsd: schedule.formalMinUsd, maxUsd: schedule.formalMaxUsd,
                clamped: fee !== raw ? (raw < schedule.formalMinUsd ? 'min' : 'max') : 'none' },
            warning,
        };
    }
    const flat = entryType === 'informal_automated' ? schedule.informalAutomatedUsd
        : entryType === 'informal_manual' ? schedule.informalManualUsd
            : schedule.informalCbpPreparedUsd;
    return { feeUsd: flat, detail: { ...base, flatFeeUsd: flat }, warning };
}

/** Harbor Maintenance Fee: 0.125% of value for ocean shipments; not assessed on air/ground. */
export function computeHmf(customsValueUsd: number, mode: NonNullable<LandedCostInput['transportMode']>): { feeUsd: number; detail: Record<string, unknown> } {
    if (mode !== 'ocean') {
        return { feeUsd: 0, detail: { transportMode: mode, applied: false, reason: 'HMF applies to commercial vessel (ocean) imports only.', source: SOURCES.cbpFeeTable } };
    }
    return { feeUsd: roundCents(customsValueUsd * HMF_RATE), detail: { transportMode: mode, applied: true, rate: HMF_RATE, source: SOURCES.cbpFeeTable } };
}

/** Compute duty in USD from a parsed rate. Returns null with a reason if not deterministic. */
export function computeDuty(
    rate: ParsedDutyRate,
    customsValueUsd: number,
    quantity: number | undefined,
    quantityUnit: string | undefined,
): { dutyUsd: number | null; reason?: string } {
    if (!rate.computable) {
        return { dutyUsd: null, reason: `Duty rate "${rate.raw ?? ''}" is ${rate.kind}; ${rate.note ?? 'needs manual review.'}` };
    }
    if (rate.kind === 'free') return { dutyUsd: 0 };
    let duty = 0;
    for (const c of rate.components) {
        if (c.kind === 'ad_valorem') {
            duty += customsValueUsd * ((c.percent ?? 0) / 100);
        } else {
            if (quantity === undefined) {
                return { dutyUsd: null, reason: `Specific duty "${rate.raw}" needs quantity (in ${c.unit}); none supplied.` };
            }
            const qu = canonicalUnit(quantityUnit);
            if (!qu) {
                return { dutyUsd: null, reason: `Specific duty "${rate.raw}" needs quantityUnit (e.g. ${c.unit}); none or unknown unit supplied.` };
            }
            if (qu !== c.unit) {
                return { dutyUsd: null, reason: `quantityUnit "${quantityUnit}" does not match duty unit "${c.unitRaw}"; no unit conversion is performed.` };
            }
            duty += quantity * (c.amountUsd ?? 0);
        }
    }
    return { dutyUsd: roundCents(duty) };
}

export interface LineRates {
    htsno: string;
    general: ParsedDutyRate;
    special: ParsedSpecialRate;
    other: ParsedDutyRate;
}

/** Full landed-cost breakdown for one HTS line. */
export function calculateLandedCost(line: LineRates, input: LandedCostInput, today: string, lineUnitsRaw?: string[] | null): LandedCostBreakdown {
    const warnings: string[] = [];
    const requested: RateColumn = input.rateColumn ?? 'general';
    const mode = input.transportMode ?? 'ocean';
    const entryType = input.entryType ?? 'formal';
    const entryDate = input.entryDate ?? today;
    const addPct = input.additionalTariffPercent ?? 0;
    const freight = input.freightUsd ?? 0;
    const insurance = input.insuranceUsd ?? 0;

    // Select the rate to apply.
    let usedColumn: RateColumn | null = requested;
    let rate: ParsedDutyRate | null = null;
    let rateText: string | null = null;
    if (requested === 'general') {
        rate = line.general;
        rateText = line.general.raw;
    } else if (requested === 'other') {
        rate = line.other;
        rateText = line.other.raw;
    } else {
        rateText = line.special.raw;
        if (!input.specialProgram) {
            if (line.special.programRates.length === 1 && line.special.programRates[0].programs.length === 0) {
                rate = line.special.programRates[0].parsed;
            } else {
                warnings.push('rateColumn "special" requires specialProgram (e.g. "S" for USMCA, "KR", "AU").');
            }
        } else {
            const r = resolveSpecialProgram(line.special, input.specialProgram);
            rate = r.parsed;
            if (r.reason) warnings.push(r.reason);
            if (rate) {
                const hit = line.special.programRates.find((p) => p.parsed === rate);
                if (hit) rateText = hit.programs.length ? `${hit.rate} (${hit.programs.join(',')})` : hit.rate;
            }
        }
        if (rate === null) usedColumn = null;
    }

    let baseDuty: number | null = null;
    if (rate) {
        const d = computeDuty(rate, input.customsValueUsd, input.quantity, input.quantityUnit);
        baseDuty = d.dutyUsd;
        if (d.reason) warnings.push(d.reason);
    }

    const additional = roundCents(input.customsValueUsd * (addPct / 100));
    if (addPct > 0) {
        warnings.push(`additionalTariffPercent ${addPct}% is user-supplied (e.g. Section 301/232/reciprocal/Chapter 99); the Actor does not verify it.`);
    } else {
        warnings.push('Chapter 99 measures (Section 301/232, reciprocal or other additional duties) are not included unless additionalTariffPercent is supplied.');
    }

    const mpf = computeMpf(input.customsValueUsd, entryType, entryDate);
    if (mpf.warning) warnings.push(mpf.warning);
    warnings.push('MPF/HMF are assessed per entry; this estimate assumes this line is the only merchandise on the entry.');
    const hmf = computeHmf(input.customsValueUsd, mode);
    if (!input.transportMode) warnings.push('transportMode not supplied; assumed "ocean" (HMF applied).');

    const fees = roundCents(additional + mpf.feeUsd + hmf.feeUsd);
    const totalDutyAndFees = baseDuty === null ? null : roundCents(baseDuty + fees);
    const totalLanded = totalDutyAndFees === null ? null : roundCents(input.customsValueUsd + totalDutyAndFees + freight + insurance);
    let perUnit: number | null = null;
    if (totalLanded !== null && input.quantity) {
        // Only divide when the quantity is a count, or matches the line's statistical unit / specific-duty unit.
        const qu = canonicalUnit(input.quantityUnit);
        const lineUnits = (lineUnitsRaw ?? []).map((u) => canonicalUnit(u)).filter(Boolean);
        const dutyUnits = rate ? rate.components.filter((c) => c.kind === 'specific').map((c) => c.unit) : [];
        if (qu === 'each' || (qu && (lineUnits.includes(qu) || dutyUnits.includes(qu)))) {
            perUnit = roundCents(totalLanded / input.quantity);
        } else {
            warnings.push("landedCostPerUnitUsd omitted: quantityUnit missing or does not match this line's unit.");
        }
    }

    return {
        status: baseDuty === null ? 'partial' : 'calculated',
        htsno: line.htsno,
        rateColumnRequested: requested,
        rateColumnUsed: usedColumn,
        specialProgram: input.specialProgram ?? null,
        rateText,
        rateKind: rate?.kind ?? null,
        customsValueUsd: input.customsValueUsd,
        quantity: input.quantity ?? null,
        quantityUnit: input.quantityUnit ?? null,
        baseDutyUsd: baseDuty,
        additionalTariffPercent: addPct,
        additionalTariffUsd: additional,
        additionalTariffSource: addPct > 0 ? 'user_supplied' : 'none',
        mpfUsd: mpf.feeUsd,
        mpfDetail: mpf.detail,
        hmfUsd: hmf.feeUsd,
        hmfDetail: hmf.detail,
        freightUsd: freight,
        insuranceUsd: insurance,
        totalDutyAndFeesUsd: totalDutyAndFees,
        totalLandedCostUsd: totalLanded,
        landedCostPerUnitUsd: perUnit,
        warnings,
        sources: [SOURCES.usitc, SOURCES.cbpFeeTable, selectMpfSchedule(entryDate).schedule.source],
    };
}
