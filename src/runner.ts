/**
 * Core run loop, independent of the Apify SDK so it can be unit-tested with fakes.
 *
 * PPE charging order (Apify best practice: save first, then charge, then check the limit):
 *   1. push the lookup records for a query
 *   2. charge "hts-lookup" once for that query
 *   3. for each landed-cost calculation: attach + push the record, then charge
 *      "landed-cost-calculation"
 *   4. if any ChargeResult.eventChargeLimitReached is true, stop gracefully.
 */
import { calculateLandedCost } from './landedCost.js';
import type { HtsLookup } from './lookup.js';
import { SOURCE_NAME, sourceUrl } from './lookup.js';
import { UsitcError } from './usitc.js';
import type { ActorInput, LandedCostBreakdown, OutputRecord } from './types.js';

export const EVENT_HTS_LOOKUP = 'hts-lookup';
export const EVENT_LANDED_COST = 'landed-cost-calculation';

export interface ChargeOutcome {
    eventChargeLimitReached: boolean;
    chargedCount: number;
}

export interface RunnerDeps {
    lookup: Pick<HtsLookup, 'run'>;
    pushData: (record: OutputRecord) => Promise<void>;
    charge: (opts: { eventName: string; count?: number; idempotencyKey?: string }) => Promise<ChargeOutcome>;
    log: { info: (msg: string) => void; warning: (msg: string) => void; error: (msg: string) => void };
    today: () => string; // YYYY-MM-DD
}

export interface RunSummary {
    queriesRequested: number;
    queriesProcessed: number;
    recordsPushed: number;
    landedCostCalculations: number;
    lookupCharges: number;
    landedCostCharges: number;
    errors: number;
    stoppedByChargeLimit: boolean;
    finishedAt: string;
}

function emptyRecord(query: string, status: OutputRecord['status'], message: string, today: string): OutputRecord {
    return {
        query,
        queryType: /^[\d.\s]+$/.test(query) ? 'hts_code' : 'keyword',
        status,
        rank: null,
        isBestMatch: false,
        htsno: null,
        description: null,
        fullDescription: null,
        indent: null,
        isStatisticalLine: false,
        isChapter99: false,
        units: null,
        general: null,
        special: null,
        other: null,
        ratesInheritedFrom: null,
        parsedGeneral: null,
        parsedSpecial: null,
        parsedOther: null,
        footnotes: [],
        additionalDuties: null,
        quotaQuantity: null,
        landedCost: null,
        source: SOURCE_NAME,
        sourceUrl: sourceUrl(query),
        retrievedAt: today,
        message,
    };
}

export async function runActor(input: ActorInput, deps: RunnerDeps): Promise<RunSummary> {
    const summary: RunSummary = {
        queriesRequested: input.queries.length,
        queriesProcessed: 0,
        recordsPushed: 0,
        landedCostCalculations: 0,
        lookupCharges: 0,
        landedCostCharges: 0,
        errors: 0,
        stoppedByChargeLimit: false,
        finishedAt: '',
    };

    outer: for (const [qi, query] of input.queries.entries()) {
        let records: OutputRecord[];
        let best: OutputRecord | null = null;
        try {
            const res = await deps.lookup.run(query, {
                maxResults: input.maxResultsPerQuery,
                includeChapter99: input.includeChapter99,
            });
            records = res.records;
            best = res.bestMatch;
            if (records.length === 0) {
                records = [emptyRecord(query, 'no_results', 'USITC returned no matching HTS lines.', new Date().toISOString())];
            } else if (res.totalMatches > records.length) {
                deps.log.info('"' + query + '": ' + res.totalMatches + ' matches, returning first ' + records.length + ' (maxResultsPerQuery).');
            }
        } catch (err) {
            summary.errors++;
            const msg = err instanceof UsitcError ? err.message : 'Lookup failed: ' + (err as Error).message;
            deps.log.error('"' + query + '": ' + msg);
            records = [emptyRecord(query, 'error', msg, new Date().toISOString())];
        }

        // Landed cost targets.
        const lc = input.landedCost;
        const targets = new Set<OutputRecord>();
        if (lc) {
            if ((lc.applyTo ?? 'best_match') === 'all') {
                for (const r of records) if (r.status === 'ok' && r.parsedGeneral && !['heading', 'inherited'].includes(r.parsedGeneral.kind)) targets.add(r);
            } else if (best) {
                targets.add(best);
            }
        }

        for (const [ri, rec] of records.entries()) {
            let breakdown: LandedCostBreakdown | null = null;
            if (lc && targets.has(rec) && rec.parsedGeneral && rec.parsedSpecial && rec.parsedOther) {
                breakdown = calculateLandedCost(
                    { htsno: rec.htsno ?? '', general: rec.parsedGeneral, special: rec.parsedSpecial, other: rec.parsedOther },
                    lc,
                    deps.today(),
                    rec.units,
                );
                rec.landedCost = breakdown;
            }
            await deps.pushData(rec);
            summary.recordsPushed++;

            if (breakdown) {
                summary.landedCostCalculations++;
                const c = await deps.charge({ eventName: EVENT_LANDED_COST, idempotencyKey: 'lc-' + qi + '-' + ri });
                summary.landedCostCharges += c.chargedCount;
                if (c.eventChargeLimitReached) {
                    summary.stoppedByChargeLimit = true;
                    summary.queriesProcessed++;
                    break outer;
                }
            }
        }

        summary.queriesProcessed++;
        // Charge the lookup once per query, after its records are saved.
        const c = await deps.charge({ eventName: EVENT_HTS_LOOKUP, idempotencyKey: 'lookup-' + qi });
        summary.lookupCharges += c.chargedCount;
        if (c.eventChargeLimitReached) {
            summary.stoppedByChargeLimit = true;
            break;
        }
    }

    if (summary.stoppedByChargeLimit) {
        deps.log.warning('User spending limit reached (eventChargeLimitReached). Stopping gracefully; remaining queries were not processed.');
    }
    summary.finishedAt = new Date().toISOString();
    return summary;
}
