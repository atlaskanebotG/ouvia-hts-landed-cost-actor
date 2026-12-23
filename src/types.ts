/**
 * Shared TypeScript types for the OUVIA US HTS Tariff & Landed Cost Lookup Actor.
 */

/** One row as returned by the USITC HTS REST search endpoint (verified live 2026-12-23). */
export interface UsitcEntry {
    htsno: string;
    description: string;
    general: string | null;
    special: string | null;
    other: string | null;
    units: string[] | null;
    indent: string | null;
    footnotes: Array<{ columns?: string[]; marker?: string; type?: string; value?: string }> | null;
    additionalDuties: string | null;
    quotaQuantity: string | null;
    statisticalSuffix?: string | null;
    effectivePeriod?: unknown;
    [key: string]: unknown;
}

export type RateColumn = 'general' | 'special' | 'other';
export type TransportMode = 'ocean' | 'air' | 'ground';
export type EntryType = 'formal' | 'informal_automated' | 'informal_manual' | 'informal_cbp_prepared';

/** A single additive piece of a duty rate expression. */
export interface RateComponent {
    kind: 'ad_valorem' | 'specific';
    /** Percent, e.g. 5.3 for "5.3%". Only for ad_valorem. */
    percent?: number;
    /** Amount in USD per unit, e.g. 0.025 for "2.5¢/kg". Only for specific. */
    amountUsd?: number;
    /** Canonical unit, e.g. "kg", "liter", "each", "doz", "t". Only for specific. */
    unit?: string;
    /** Unit exactly as written by USITC, e.g. "kg of total sugars". */
    unitRaw?: string;
    /** True when the specific amount is levied on a sub-basis (e.g. "of total sugars"). */
    subBasis?: boolean;
}

export type DutyKind =
    | 'free'
    | 'ad_valorem'
    | 'specific'
    | 'compound'
    | 'inherited'
    | 'heading'
    | 'no_change'
    | 'reference'
    | 'unparsed';

export interface ParsedDutyRate {
    /** Raw text from USITC (trimmed), or null when USITC returned null. */
    raw: string | null;
    kind: DutyKind;
    components: RateComponent[];
    /** True when the duty amount can be computed deterministically from value (+ quantities). */
    computable: boolean;
    /** True when a human must review the rate before relying on it. */
    needsManualReview: boolean;
    note?: string;
}

export interface SpecialProgramRate {
    /** Rate text that applies to these programs, e.g. "Free" or "2.8¢/liter". */
    rate: string;
    programs: string[];
    parsed: ParsedDutyRate;
}

export interface SpecialReference {
    /** Chapter 98/99 heading referenced, e.g. "9822.05.20". */
    reference: string;
    programs: string[];
}

export interface ParsedSpecialRate {
    raw: string | null;
    programRates: SpecialProgramRate[];
    references: SpecialReference[];
    /** Programs eligible for any listed special rate (union). */
    programs: string[];
    needsManualReview: boolean;
    note?: string;
}

/** Landed-cost options supplied by the user (all optional except customsValueUsd). */
export interface LandedCostInput {
    customsValueUsd: number;
    quantity?: number;
    quantityUnit?: string;
    freightUsd?: number;
    insuranceUsd?: number;
    transportMode?: TransportMode;
    additionalTariffPercent?: number;
    rateColumn?: RateColumn;
    specialProgram?: string;
    entryType?: EntryType;
    /** ISO date (YYYY-MM-DD) of entry; selects the MPF min/max schedule. Defaults to run date. */
    entryDate?: string;
    /** Which returned rows get a landed-cost calculation. Default: the query's best match. */
    applyTo?: 'best_match' | 'all';
}

export interface ActorInput {
    queries: string[];
    maxResultsPerQuery: number;
    includeChapter99: boolean;
    landedCost?: LandedCostInput;
}

export interface LandedCostBreakdown {
    status: 'calculated' | 'partial' | 'not_calculated';
    htsno: string;
    rateColumnRequested: RateColumn;
    rateColumnUsed: RateColumn | null;
    specialProgram: string | null;
    rateText: string | null;
    rateKind: DutyKind | null;
    customsValueUsd: number;
    quantity: number | null;
    quantityUnit: string | null;
    baseDutyUsd: number | null;
    additionalTariffPercent: number;
    additionalTariffUsd: number;
    additionalTariffSource: 'user_supplied' | 'none';
    mpfUsd: number | null;
    mpfDetail: Record<string, unknown> | null;
    hmfUsd: number | null;
    hmfDetail: Record<string, unknown> | null;
    freightUsd: number;
    insuranceUsd: number;
    totalDutyAndFeesUsd: number | null;
    totalLandedCostUsd: number | null;
    landedCostPerUnitUsd: number | null;
    warnings: string[];
    sources: string[];
}

export interface OutputRecord {
    query: string;
    queryType: 'hts_code' | 'keyword';
    status: 'ok' | 'no_results' | 'error' | 'invalid_query';
    rank: number | null;
    isBestMatch: boolean;
    htsno: string | null;
    description: string | null;
    fullDescription: string | null;
    indent: number | null;
    isStatisticalLine: boolean;
    isChapter99: boolean;
    units: string[] | null;
    general: string | null;
    special: string | null;
    other: string | null;
    ratesInheritedFrom: string | null;
    parsedGeneral: ParsedDutyRate | null;
    parsedSpecial: ParsedSpecialRate | null;
    parsedOther: ParsedDutyRate | null;
    footnotes: string[];
    additionalDuties: string | null;
    quotaQuantity: string | null;
    landedCost: LandedCostBreakdown | null;
    source: string;
    sourceUrl: string;
    retrievedAt: string;
    message?: string;
}
