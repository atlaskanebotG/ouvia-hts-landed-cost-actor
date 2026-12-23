/**
 * Lookup logic: turns raw USITC rows into output records.
 *
 * - Statistical reporting lines (10-digit) carry no rate of their own; the duty sits on
 *   the parent 8-digit tariff line. When a query returns only such lines, the parent is
 *   fetched (HTS hierarchy) and its rates are copied, with ratesInheritedFrom set.
 * - Keyword results include ancestor heading lines (null rates); they are kept but
 *   flagged, and the best match is the first rate-bearing line.
 */
import { parseDutyRate, parseSpecialRate } from './parser.js';
import { htsDigits, isHtsCodeQuery, type UsitcClient } from './usitc.js';
import type { OutputRecord, UsitcEntry } from './types.js';

export const SOURCE_NAME = 'USITC Harmonized Tariff Schedule (HTS) REST API';

export function sourceUrl(query: string): string {
    return `https://hts.usitc.gov/reststop/search?keyword=${encodeURIComponent(query)}`;
}

function blank(v: string | null | undefined): boolean {
    return v === null || v === undefined || v.trim() === '';
}

/** A statistical reporting line: 10 digits, usually with blank rate columns. */
export function isStatisticalLine(e: UsitcEntry): boolean {
    return htsDigits(e.htsno).length === 10 && blank(e.general) && blank(e.special) && blank(e.other);
}

export function isChapter99(e: UsitcEntry): boolean {
    return htsDigits(e.htsno).startsWith('99');
}

function hasOwnRate(e: UsitcEntry): boolean {
    return !blank(e.general) || !blank(e.special) || !blank(e.other);
}

function decodeEntities(s: string): string {
    return s
        .replace(/<[^>]*>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/\s+/g, ' ')
        .trim();
}

interface Resolved {
    entry: UsitcEntry;
    general: string | null;
    special: string | null;
    other: string | null;
    units: string[] | null;
    inheritedFrom: string | null;
    ancestors: string[];
}

export interface LookupResult {
    query: string;
    queryType: 'hts_code' | 'keyword';
    records: OutputRecord[];
    bestMatch: OutputRecord | null;
    totalMatches: number;
}

export class HtsLookup {
    constructor(private readonly client: Pick<UsitcClient, 'search'>, private readonly now: () => Date = () => new Date()) {}

    async run(query: string, opts: { maxResults: number; includeChapter99: boolean }): Promise<LookupResult> {
        const queryType = isHtsCodeQuery(query) ? 'hts_code' : 'keyword';
        const retrievedAt = this.now().toISOString();
        const rows = await this.client.search(query);

        // Resolve statistical-line rates from the parent tariff line when needed.
        const resolved: Resolved[] = [];
        const parentCache = new Map<string, UsitcEntry[]>();
        for (const entry of rows) {
            const r: Resolved = {
                entry,
                general: entry.general,
                special: entry.special,
                other: entry.other,
                units: entry.units ?? null,
                inheritedFrom: null,
                ancestors: [],
            };
            if (isStatisticalLine(entry)) {
                const parent = await this.findParent(entry, rows, parentCache);
                if (parent) {
                    r.general = parent.entry.general;
                    r.special = parent.entry.special;
                    r.other = parent.entry.other;
                    r.inheritedFrom = parent.entry.htsno;
                    r.ancestors = [...parent.ancestors, decodeEntities(parent.entry.description ?? "")];
                    if (!r.units && parent.entry.units) r.units = parent.entry.units;
                }
            }
            resolved.push(r);
        }

        // Full descriptions: ancestor descriptions from the same result set (keyword searches return them).
        const byHts = new Map<string, UsitcEntry>();
        for (const e of rows) byHts.set(e.htsno, e);

        let filtered = resolved;
        if (!opts.includeChapter99) filtered = resolved.filter((r) => !isChapter99(r.entry));

        // Ordering: for code queries, exact/prefix matches first; otherwise USITC order.
        if (queryType === 'hts_code') {
            const qd = htsDigits(query);
            filtered = [...filtered].sort((a, b) => score(b.entry, qd) - score(a.entry, qd));
        }

        const bestIdx = pickBest(filtered, query, queryType);
        // Keep the best match in the returned window even if it falls beyond maxResults.
        let limited = filtered.slice(0, opts.maxResults);
        if (bestIdx >= opts.maxResults) limited = [...limited.slice(0, Math.max(0, opts.maxResults - 1)), filtered[bestIdx]];
        const records = limited.map((r, i) => {
            const e = r.entry;
            const stat = isStatisticalLine(e);
            const general = parseDutyRate(r.general, { isStatisticalLine: stat && !r.inheritedFrom });
            const other = parseDutyRate(r.other, { isStatisticalLine: stat && !r.inheritedFrom });
            const special = parseSpecialRate(r.special, { isStatisticalLine: stat && !r.inheritedFrom });
            const ancestors = r.ancestors.length ? r.ancestors : ancestorsFromSet(e, rows);
            const desc = decodeEntities(e.description ?? '');
            const full = [...ancestors, desc].filter(Boolean).join(' > ');
            const indentNum = e.indent === null || e.indent === undefined || e.indent === '' ? null : Number(e.indent);
            const rec: OutputRecord = {
                query,
                queryType,
                status: 'ok',
                rank: i + 1,
                isBestMatch: filtered[bestIdx] === r,
                htsno: e.htsno,
                description: desc,
                fullDescription: full,
                indent: Number.isFinite(indentNum as number) ? indentNum : null,
                isStatisticalLine: stat,
                isChapter99: isChapter99(e),
                units: r.units,
                general: r.general,
                special: r.special,
                other: r.other,
                ratesInheritedFrom: r.inheritedFrom,
                parsedGeneral: general,
                parsedSpecial: special,
                parsedOther: other,
                footnotes: (e.footnotes ?? []).map((f) => decodeEntities(f.value ?? '')).filter(Boolean),
                additionalDuties: e.additionalDuties ?? null,
                quotaQuantity: e.quotaQuantity ?? null,
                landedCost: null,
                source: SOURCE_NAME,
                sourceUrl: sourceUrl(query),
                retrievedAt,
            };
            if (stat && !r.inheritedFrom) rec.message = 'Statistical line; parent tariff-line rate could not be resolved.';
            else if (!hasOwnRate(e) && !stat) rec.message = 'Heading line without its own duty rate.';
            return rec;
        });

        const bestMatch = records.find((x) => x.isBestMatch) ?? null;
        return { query, queryType, records, bestMatch, totalMatches: filtered.length };
    }

    /** Find the nearest rate-bearing ancestor of a statistical line (same result set first, then parent query). */
    private async findParent(
        entry: UsitcEntry,
        rows: UsitcEntry[],
        cache: Map<string, UsitcEntry[]>,
    ): Promise<{ entry: UsitcEntry; ancestors: string[] } | null> {
        const d = htsDigits(entry.htsno);
        const inSet = findParentIn(entry, rows);
        if (inSet) return { entry: inSet, ancestors: ancestorsFromSet(inSet, rows) };

        // Query parent prefixes from 8 digits down to 4.
        for (const len of [8, 6, 4]) {
            if (d.length <= len) continue;
            const prefix = d.slice(0, len);
            let parentRows = cache.get(prefix);
            if (!parentRows) {
                parentRows = await this.client.search(prefix);
                cache.set(prefix, parentRows);
            }
            const parent = findParentIn(entry, parentRows);
            if (parent) return { entry: parent, ancestors: ancestorsFromSet(parent, parentRows) };
        }
        return null;
    }
}

function score(e: UsitcEntry, qd: string): number {
    const d = htsDigits(e.htsno);
    if (d === qd) return 3;
    if (d.startsWith(qd)) return 2;
    if (qd.startsWith(d)) return 1;
    return 0;
}

function findParentIn(entry: UsitcEntry, rows: UsitcEntry[]): UsitcEntry | null {
    const d = htsDigits(entry.htsno);
    const idx = rows.indexOf(entry);
    const candidates = rows
        .map((e, i) => ({ e, i }))
        .filter(({ e }) => e !== entry && hasOwnRate(e) && d.startsWith(htsDigits(e.htsno)) && htsDigits(e.htsno).length < d.length);
    if (candidates.length === 0) return null;
    // Prefer the longest prefix; if the line appears in the set, prefer a parent above it.
    candidates.sort((a, b) => htsDigits(b.e.htsno).length - htsDigits(a.e.htsno).length || (idx >= 0 ? Math.abs(a.i - idx) - Math.abs(b.i - idx) : 0));
    return candidates[0].e;
}

/** Ancestor descriptions: preceding rows in the result list with strictly smaller indent. */
function ancestorsFromSet(entry: UsitcEntry, rows: UsitcEntry[]): string[] {
    const idx = rows.indexOf(entry);
    if (idx <= 0) return [];
    const out: string[] = [];
    let level = Number(entry.indent ?? '0');
    const heading = htsDigits(entry.htsno).slice(0, 4);
    for (let i = idx - 1; i >= 0 && level > 0; i--) {
        // Keyword results jump between headings; only rows in the same 4-digit heading can be ancestors.
        const d = htsDigits(rows[i].htsno);
        if (d.slice(0, 4) !== heading && !htsDigits(entry.htsno).startsWith(d)) break;
        const lv = Number(rows[i].indent ?? '0');
        if (lv < level) {
            out.unshift(decodeEntities(rows[i].description ?? ''));
            level = lv;
        }
    }
    return out;
}

function pickBest(rows: Resolved[], query: string, queryType: 'hts_code' | 'keyword'): number {
    if (rows.length === 0) return -1;
    if (queryType === 'hts_code') {
        const qd = htsDigits(query);
        const exact = rows.findIndex((r) => htsDigits(r.entry.htsno) === qd && (hasOwnRate(r.entry) || r.inheritedFrom));
        if (exact >= 0) return exact;
    }
    const ratedIdx = rows
        .map((r, i) => ({ r, i }))
        .filter(({ r }) => hasOwnRate(r.entry) || r.inheritedFrom !== null)
        .map(({ i }) => i);
    if (ratedIdx.length === 0) return 0;
    if (queryType === 'keyword') {
        // Prefer the first rate-bearing line whose description shares a word stem with the keyword,
        // e.g. "coffee maker" -> "Coffee or tea makers" rather than an earlier "Coffee" heading child.
        const stems = query
            .toLowerCase()
            .split(/[^a-z0-9]+/)
            .filter((w) => w.length >= 3)
            .map((w) => w.replace(/(ers|er|es|s)$/, ''))
            .filter((w) => w.length >= 3);
        let best = ratedIdx[0];
        let bestScore = -1;
        for (const i of ratedIdx) {
            const text = (rows[i].entry.description ?? '').toLowerCase();
            const sc = stems.filter((st) => text.includes(st)).length;
            if (sc > bestScore) {
                bestScore = sc;
                best = i;
            }
        }
        return best;
    }
    return ratedIdx[0];
}
