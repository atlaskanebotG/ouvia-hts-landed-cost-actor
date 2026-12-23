/**
 * Actor input validation. Invalid input fails the run with a clear message
 * (ActorInputError semantics) before any network request is made.
 */
import { sanitizeQuery, UsitcError } from './usitc.js';
import type { ActorInput, EntryType, LandedCostInput, RateColumn, TransportMode } from './types.js';

export class InputError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'InputError';
    }
}

export const MAX_QUERIES = 100;
export const DEFAULT_MAX_RESULTS = 10;
export const MAX_RESULTS_LIMIT = 100;

const RATE_COLUMNS: RateColumn[] = ['general', 'special', 'other'];
const MODES: TransportMode[] = ['ocean', 'air', 'ground'];
const ENTRY_TYPES: EntryType[] = ['formal', 'informal_automated', 'informal_manual', 'informal_cbp_prepared'];

function num(v: unknown, name: string, opts: { min?: number; max?: number; integer?: boolean } = {}): number {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new InputError(`${name} must be a finite number.`);
    if (opts.integer && !Number.isInteger(v)) throw new InputError(`${name} must be an integer.`);
    if (opts.min !== undefined && v < opts.min) throw new InputError(`${name} must be >= ${opts.min}.`);
    if (opts.max !== undefined && v > opts.max) throw new InputError(`${name} must be <= ${opts.max}.`);
    return v;
}

function oneOf<T extends string>(v: unknown, name: string, allowed: T[]): T {
    if (typeof v !== 'string' || !allowed.includes(v as T)) {
        throw new InputError(`${name} must be one of: ${allowed.join(', ')}.`);
    }
    return v as T;
}

export function validateLandedCost(raw: unknown): LandedCostInput | undefined {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== 'object' || Array.isArray(raw)) throw new InputError('landedCost must be an object.');
    const o = raw as Record<string, unknown>;
    if (o.customsValueUsd === undefined || o.customsValueUsd === null) return undefined; // landed cost not requested
    const out: LandedCostInput = { customsValueUsd: num(o.customsValueUsd, 'landedCost.customsValueUsd', { min: 0, max: 1e12 }) };
    if (o.quantity !== undefined && o.quantity !== null) out.quantity = num(o.quantity, 'landedCost.quantity', { min: 0 });
    if (o.quantityUnit !== undefined && o.quantityUnit !== null && o.quantityUnit !== '') {
        if (typeof o.quantityUnit !== 'string' || o.quantityUnit.length > 30) throw new InputError('landedCost.quantityUnit must be a short string.');
        out.quantityUnit = o.quantityUnit.trim();
    }
    if (o.freightUsd !== undefined && o.freightUsd !== null) out.freightUsd = num(o.freightUsd, 'landedCost.freightUsd', { min: 0 });
    if (o.insuranceUsd !== undefined && o.insuranceUsd !== null) out.insuranceUsd = num(o.insuranceUsd, 'landedCost.insuranceUsd', { min: 0 });
    if (o.transportMode !== undefined && o.transportMode !== null) out.transportMode = oneOf(o.transportMode, 'landedCost.transportMode', MODES);
    if (o.additionalTariffPercent !== undefined && o.additionalTariffPercent !== null) {
        out.additionalTariffPercent = num(o.additionalTariffPercent, 'landedCost.additionalTariffPercent', { min: 0, max: 1000 });
    }
    if (o.rateColumn !== undefined && o.rateColumn !== null) out.rateColumn = oneOf(o.rateColumn, 'landedCost.rateColumn', RATE_COLUMNS);
    if (o.specialProgram !== undefined && o.specialProgram !== null && o.specialProgram !== '') {
        if (typeof o.specialProgram !== 'string' || !/^[A-Za-z*+]{1,3}$/.test(o.specialProgram.trim())) {
            throw new InputError('landedCost.specialProgram must be a program code like "S", "KR", "A+".');
        }
        out.specialProgram = o.specialProgram.trim().toUpperCase();
    }
    if (o.entryType !== undefined && o.entryType !== null) out.entryType = oneOf(o.entryType, 'landedCost.entryType', ENTRY_TYPES);
    if (o.entryDate !== undefined && o.entryDate !== null && o.entryDate !== '') {
        if (typeof o.entryDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.entryDate) || Number.isNaN(Date.parse(o.entryDate))) {
            throw new InputError('landedCost.entryDate must be an ISO date (YYYY-MM-DD).');
        }
        out.entryDate = o.entryDate;
    }
    if (o.applyTo !== undefined && o.applyTo !== null) out.applyTo = oneOf(o.applyTo, 'landedCost.applyTo', ['best_match', 'all']);
    return out;
}

export function validateInput(raw: unknown): ActorInput {
    if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new InputError('Input must be a JSON object.');
    }
    const o = raw as Record<string, unknown>;
    let list: unknown[];
    if (Array.isArray(o.queries)) list = o.queries;
    else if (typeof o.queries === 'string') list = o.queries.split(/[\n,]/);
    else if (typeof o.query === 'string') list = [o.query];
    else throw new InputError('Provide "queries" (array of HTS codes or keywords).');

    const queries: string[] = [];
    for (const q of list) {
        if (typeof q === 'string' && q.trim() === '') continue;
        try {
            queries.push(sanitizeQuery(q));
        } catch (e) {
            if (e instanceof UsitcError) throw new InputError(`Invalid query ${JSON.stringify(q)}: ${e.message}`);
            throw e;
        }
    }
    if (queries.length === 0) throw new InputError('No queries provided.');
    if (queries.length > MAX_QUERIES) throw new InputError(`At most ${MAX_QUERIES} queries per run.`);

    const maxResultsPerQuery = o.maxResultsPerQuery === undefined || o.maxResultsPerQuery === null
        ? DEFAULT_MAX_RESULTS
        : num(o.maxResultsPerQuery, 'maxResultsPerQuery', { min: 1, max: MAX_RESULTS_LIMIT, integer: true });
    const includeChapter99 = o.includeChapter99 === undefined || o.includeChapter99 === null ? false : Boolean(o.includeChapter99);

    return { queries, maxResultsPerQuery, includeChapter99, landedCost: validateLandedCost(o.landedCost) };
}
