/**
 * Duty-rate parser for USITC HTS rate strings (general / special / other columns).
 *
 * Design rule: never guess. Anything this parser cannot fully and unambiguously
 * interpret is returned as kind "unparsed" with needsManualReview = true, so the
 * landed-cost calculator outputs null instead of a fabricated number.
 *
 * Supported forms (all observed in live USITC responses):
 *   "Free"                                   -> free
 *   "5.3%"                                   -> ad valorem
 *   "2.5¢/kg", "$1.20/doz.", "$4.91/t"       -> specific
 *   "3.7% + 1.5¢/kg", "40¢/kg + 10.4%"       -> compound
 *   ""  on a statistical line                -> inherited (rate lives on the parent line)
 *   null on a heading line                   -> heading (no rate of its own)
 *   "No change"                              -> no_change (Chapter 98/99 provisions)
 *   "The duty provided in the applicable subheading + 25%" -> reference (Chapter 99 overlay)
 *   "51¢ each + 6.25% on the case ..."       -> unparsed (component-specific duties)
 */
import type { DutyKind, ParsedDutyRate, ParsedSpecialRate, RateComponent, SpecialProgramRate, SpecialReference } from './types.js';

/** Canonical unit names keyed by the spellings USITC uses. */
const UNIT_ALIASES: Record<string, string> = {
    kg: 'kg', kgs: 'kg', kilogram: 'kg', kilograms: 'kg',
    g: 'g', gram: 'g', grams: 'g',
    t: 't', ton: 't', tons: 't', tonne: 't',
    liter: 'liter', liters: 'liter', litre: 'liter', litres: 'liter', l: 'liter',
    'pf.liter': 'pf.liter', 'proof liter': 'pf.liter',
    each: 'each', no: 'each', 'no.': 'each', number: 'each', piece: 'each', pieces: 'each', pcs: 'each',
    doz: 'doz', 'doz.': 'doz', dozen: 'doz', dozens: 'doz',
    prs: 'prs', 'prs.': 'prs', pair: 'prs', pairs: 'prs',
    gross: 'gross', gr: 'gross',
    m: 'm', meter: 'm', meters: 'm',
    m2: 'm2', 'm²': 'm2',
    m3: 'm3', 'm³': 'm3',
    bbl: 'bbl', barrel: 'bbl', barrels: 'bbl',
    lb: 'lb', lbs: 'lb', pound: 'lb', pounds: 'lb',
    head: 'head',
    jewel: 'jewel', jewels: 'jewel',
    line: 'line', lines: 'line',
    pack: 'pack', packs: 'pack',
};

/** Normalize a user- or USITC-supplied unit string to a canonical unit (or null if unknown). */
export function canonicalUnit(unit: string | undefined | null): string | null {
    if (!unit) return null;
    const key = unit.trim().toLowerCase().replace(/\s+/g, ' ');
    return UNIT_ALIASES[key] ?? null;
}

/** Clean whitespace (including non-breaking spaces) from a USITC rate string. */
export function normalizeRateText(raw: string): string {
    return raw.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
}

const NUM = String.raw`(\d+(?:\.\d+)?|\.\d+)`;
const AD_VALOREM_RE = new RegExp(`^${NUM}\\s*%$`);
// "$1.20/doz." | "2.5¢/kg" | "2.5 cents/kg" | "3.6606¢/kg of total sugars"
const DOLLAR_SPECIFIC_RE = new RegExp(`^\\$\\s*${NUM}\\s*/\\s*(.+)$`);
const CENT_SPECIFIC_RE = new RegExp(`^${NUM}\\s*(?:¢|cents?|\\u00a2)\\s*/\\s*(.+)$`, 'i');

function round(n: number, digits = 8): number {
    const f = 10 ** digits;
    return Math.round(n * f) / f;
}

/** Parse one additive term, e.g. "5.3%" or "2.5¢/kg". Returns null if not recognized. */
export function parseComponent(term: string): RateComponent | null {
    const t = normalizeRateText(term);
    let m = AD_VALOREM_RE.exec(t);
    if (m) return { kind: 'ad_valorem', percent: Number(m[1]) };

    let amountUsd: number | null = null;
    let unitRaw: string | null = null;
    m = DOLLAR_SPECIFIC_RE.exec(t);
    if (m) {
        amountUsd = Number(m[1]);
        unitRaw = m[2].trim();
    } else {
        m = CENT_SPECIFIC_RE.exec(t);
        if (m) {
            amountUsd = round(Number(m[1]) / 100);
            unitRaw = m[2].trim();
        }
    }
    if (amountUsd === null || !unitRaw) return null;

    // A unit may carry a sub-basis qualifier, e.g. "kg of total sugars", "liters of alcohol".
    const subBasisMatch = /^(.+?)\s+(of|on)\s+(.+)$/i.exec(unitRaw);
    const unitWord = subBasisMatch ? subBasisMatch[1] : unitRaw;
    const unit = canonicalUnit(unitWord.replace(/\.$/, '')) ?? canonicalUnit(unitWord);
    if (!unit) return null;
    return {
        kind: 'specific',
        amountUsd,
        unit,
        unitRaw,
        subBasis: Boolean(subBasisMatch),
    };
}

function result(raw: string | null, kind: DutyKind, components: RateComponent[], extra: Partial<ParsedDutyRate> = {}): ParsedDutyRate {
    const computable = ['free', 'ad_valorem', 'specific', 'compound'].includes(kind);
    return {
        raw,
        kind,
        components,
        computable,
        needsManualReview: !computable && kind !== 'inherited',
        ...extra,
    };
}

/**
 * Parse a duty rate string from the general or other (Column 2) column.
 * @param raw the USITC value
 * @param context optional hint: isStatisticalLine tells blank strings apart from missing data
 */
export function parseDutyRate(raw: string | null | undefined, context: { isStatisticalLine?: boolean } = {}): ParsedDutyRate {
    if (raw === null || raw === undefined) {
        return result(null, context.isStatisticalLine ? 'inherited' : 'heading', [], {
            needsManualReview: false,
            note: context.isStatisticalLine
                ? 'Statistical reporting line: duty is set on the parent tariff line.'
                : 'Heading/subheading line without its own rate.',
        });
    }
    const text = normalizeRateText(String(raw));
    if (text === '') {
        return result('', context.isStatisticalLine ? 'inherited' : 'heading', [], {
            needsManualReview: !context.isStatisticalLine,
            note: context.isStatisticalLine
                ? 'Statistical reporting line: duty is set on the parent tariff line.'
                : 'Blank rate on a non-statistical line.',
        });
    }
    if (/^free$/i.test(text)) return result(text, 'free', [], { needsManualReview: false });
    if (/^no change$/i.test(text)) {
        return result(text, 'no_change', [], { note: 'Chapter 98/99 provision: does not change the otherwise applicable rate.' });
    }
    if (/^the duty provided in the applicable subheading/i.test(text) || /^the rate applicable in the absence/i.test(text)) {
        return result(text, 'reference', [], {
            note: 'Chapter 98/99 provision expressed relative to another subheading; apply via additionalTariffPercent if applicable.',
        });
    }

    // Split additive terms on "+".
    const terms = text.split('+').map((s) => s.trim());
    const components: RateComponent[] = [];
    for (const term of terms) {
        const c = term === '' ? null : parseComponent(term);
        if (!c) {
            return result(text, 'unparsed', [], {
                note: /\bon\b/i.test(text)
                    ? 'Rate applies different duties to parts of the article (e.g. "on the case"); needs manual review.'
                    : 'Rate expression not recognized; needs manual review.',
            });
        }
        components.push(c);
    }
    if (components.some((c) => c.subBasis)) {
        return result(text, 'unparsed', components, {
            note: 'Specific duty is levied on a sub-basis (e.g. "of total sugars"); needs manual review.',
        });
    }
    let kind: DutyKind;
    if (components.length === 1) kind = components[0].kind;
    else kind = 'compound';
    return result(text, kind, components, { needsManualReview: false });
}

/** Count parentheses balance; unbalanced text is treated as unparseable. */
function balanced(s: string): boolean {
    let depth = 0;
    for (const ch of s) {
        if (ch === '(') depth++;
        if (ch === ')') depth--;
        if (depth < 0) return false;
    }
    return depth === 0;
}

function splitPrograms(list: string): string[] {
    return list
        .split(',')
        .map((p) => p.trim())
        .filter((p) => p.length > 0);
}

/**
 * Parse the "special" column, which lists preferential rates by program code, e.g.
 *   "Free (A+,AU,BH,CL,CO,D,E,IL,KR,MA,OM,P,PA,PE,S,SG)"
 *   "Free (A+,AU,...) 2.8¢/liter (JO)"
 *   "Free (BH,CL,...) See 9822.05.20 (P+) See 9822.06.10 (PE)"
 *   "Free"  (Chapter 98 provisions)
 *   "No change"
 */
export function parseSpecialRate(raw: string | null | undefined, context: { isStatisticalLine?: boolean } = {}): ParsedSpecialRate {
    const empty: ParsedSpecialRate = { raw: raw ?? null, programRates: [], references: [], programs: [], needsManualReview: false };
    if (raw === null || raw === undefined) return empty;
    const text = normalizeRateText(String(raw));
    if (text === '') return { ...empty, raw: '' };
    if (/^no change$/i.test(text)) return { ...empty, raw: text, note: 'No change to special rates.' };
    if (/^free$/i.test(text)) {
        return {
            ...empty,
            raw: text,
            programRates: [{ rate: 'Free', programs: [], parsed: parseDutyRate('Free') }],
            note: 'Free under this provision (no program list given).',
        };
    }
    if (!balanced(text)) return { ...empty, raw: text, needsManualReview: true, note: 'Unbalanced parentheses in special rate.' };

    const programRates: SpecialProgramRate[] = [];
    const references: SpecialReference[] = [];
    // Tokenize into: [See <ref>] (<programs>)  or  <rate text> (<programs>)
    const tokenRe = /(See\s+[\d.\-]+|[^()]+?)\s*\(([^()]*)\)/gi;
    let consumed = 0;
    let m: RegExpExecArray | null;
    while ((m = tokenRe.exec(text)) !== null) {
        if (normalizeRateText(text.slice(consumed, m.index)) !== '') {
            return { ...empty, raw: text, needsManualReview: true, note: 'Special rate text not recognized; needs manual review.' };
        }
        consumed = tokenRe.lastIndex;
        const head = normalizeRateText(m[1]);
        const programs = splitPrograms(m[2]);
        const see = /^See\s+([\d.\-]+)$/i.exec(head);
        if (see) {
            references.push({ reference: see[1], programs });
        } else {
            programRates.push({ rate: head, programs, parsed: parseDutyRate(head) });
        }
    }
    if (normalizeRateText(text.slice(consumed)) !== '' || (programRates.length === 0 && references.length === 0)) {
        return { ...empty, raw: text, needsManualReview: true, note: 'Special rate text not recognized; needs manual review.' };
    }
    const programs = [...new Set([...programRates.flatMap((p) => p.programs), ...references.flatMap((r) => r.programs)])];
    const needsManualReview = programRates.some((p) => p.parsed.needsManualReview) || references.length > 0;
    return {
        raw: text,
        programRates,
        references,
        programs,
        needsManualReview,
        note: references.length > 0 ? 'Some programs apply only via referenced Chapter 98 subheadings (See ...).' : undefined,
    };
}

/**
 * Resolve the special-column rate for one program code (e.g. "S" for USMCA, "KR", "AU").
 * Returns the parsed rate, or null with a reason when it cannot be resolved deterministically.
 */
export function resolveSpecialProgram(
    special: ParsedSpecialRate,
    program: string,
): { parsed: ParsedDutyRate | null; reason?: string } {
    const want = program.trim().toUpperCase();
    if (special.references.some((r) => r.programs.some((p) => p.toUpperCase() === want))) {
        const ref = special.references.find((r) => r.programs.some((p) => p.toUpperCase() === want))!;
        return { parsed: null, reason: `Program ${program} applies only via ${ref.reference}; review that subheading.` };
    }
    const hit = special.programRates.find((p) => p.programs.some((x) => x.toUpperCase() === want));
    if (hit) return { parsed: hit.parsed };
    if (special.programRates.length === 1 && special.programRates[0].programs.length === 0) {
        return { parsed: special.programRates[0].parsed };
    }
    return { parsed: null, reason: `Program ${program} is not listed in the special column for this line.` };
}
