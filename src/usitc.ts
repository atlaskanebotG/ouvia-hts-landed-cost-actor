/**
 * Polite HTTP client for the public USITC Harmonized Tariff Schedule REST API.
 *
 * - Native fetch only (no HTTP library dependency).
 * - HTTPS only, single-host allowlist: hts.usitc.gov. Redirects are not followed.
 * - Explicit OUVIA User-Agent.
 * - Timeout per request, minimum spacing between requests, exponential backoff on
 *   429/5xx and network errors. No credentials are sent or needed.
 */
import type { UsitcEntry } from './types.js';

export const USITC_HOST = 'hts.usitc.gov';
export const USITC_SEARCH_PATH = '/reststop/search';
export const USER_AGENT = 'OUVIA-HTS-Tariff-Lookup/1.0 (Apify Actor; public USITC HTS REST API)';

export class UsitcError extends Error {
    constructor(message: string, public readonly status?: number) {
        super(message);
        this.name = 'UsitcError';
    }
}

export interface UsitcClientOptions {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    maxRetries?: number;
    minIntervalMs?: number;
    backoffBaseMs?: number;
    sleep?: (ms: number) => Promise<void>;
    userAgent?: string;
}

export const MAX_QUERY_LENGTH = 100;

/**
 * Validate and sanitize a user query. Returns the cleaned query or throws UsitcError.
 * Control characters are rejected; whitespace is collapsed.
 */
export function sanitizeQuery(input: unknown): string {
    if (typeof input !== 'string') throw new UsitcError('Query must be a string.');
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(input)) throw new UsitcError('Query contains control characters.');
    const q = input.replace(/\s+/g, ' ').trim();
    if (q.length === 0) throw new UsitcError('Query is empty.');
    if (q.length > MAX_QUERY_LENGTH) throw new UsitcError(`Query longer than ${MAX_QUERY_LENGTH} characters.`);
    return q;
}

/** True if the query looks like an HTS number (digits with optional dots), 4 to 10 digits. */
export function isHtsCodeQuery(q: string): boolean {
    if (!/^[\d.\s]+$/.test(q)) return false;
    const digits = q.replace(/\D/g, '');
    return digits.length >= 4 && digits.length <= 10;
}

/** Digits only. */
export function htsDigits(htsno: string): string {
    return htsno.replace(/\D/g, '');
}

/** Build the allowlisted search URL for a sanitized query. */
export function buildSearchUrl(query: string): URL {
    const url = new URL(`https://${USITC_HOST}${USITC_SEARCH_PATH}`);
    url.searchParams.set('keyword', query);
    assertAllowedUrl(url);
    return url;
}

/** Enforce HTTPS + host allowlist. */
export function assertAllowedUrl(url: URL): void {
    if (url.protocol !== 'https:') throw new UsitcError(`Refusing non-HTTPS URL: ${url.protocol}`);
    if (url.hostname !== USITC_HOST) throw new UsitcError(`Refusing host outside allowlist: ${url.hostname}`);
    if (url.port && url.port !== '443') throw new UsitcError(`Refusing non-standard port: ${url.port}`);
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class UsitcClient {
    private readonly fetchImpl: typeof fetch;
    private readonly timeoutMs: number;
    private readonly maxRetries: number;
    private readonly minIntervalMs: number;
    private readonly backoffBaseMs: number;
    private readonly sleep: (ms: number) => Promise<void>;
    private readonly userAgent: string;
    private lastRequestAt = 0;
    public requestCount = 0;

    constructor(opts: UsitcClientOptions = {}) {
        this.fetchImpl = opts.fetchImpl ?? fetch;
        this.timeoutMs = opts.timeoutMs ?? 20_000;
        this.maxRetries = opts.maxRetries ?? 3;
        this.minIntervalMs = opts.minIntervalMs ?? 500;
        this.backoffBaseMs = opts.backoffBaseMs ?? 1_000;
        this.sleep = opts.sleep ?? defaultSleep;
        this.userAgent = opts.userAgent ?? USER_AGENT;
    }

    private async throttle(): Promise<void> {
        const wait = this.lastRequestAt + this.minIntervalMs - Date.now();
        if (wait > 0) await this.sleep(wait);
        this.lastRequestAt = Date.now();
    }

    /** Search the HTS by keyword or HTS number. */
    async search(rawQuery: unknown): Promise<UsitcEntry[]> {
        const query = sanitizeQuery(rawQuery);
        const url = buildSearchUrl(query);
        let lastError: Error | undefined;

        for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
            if (attempt > 0) await this.sleep(this.backoffBaseMs * 2 ** (attempt - 1));
            await this.throttle();
            this.requestCount++;
            let res: Response;
            try {
                res = await this.fetchImpl(url, {
                    method: 'GET',
                    redirect: 'manual',
                    headers: { accept: 'application/json', 'user-agent': this.userAgent },
                    signal: AbortSignal.timeout(this.timeoutMs),
                });
            } catch (err) {
                lastError = new UsitcError(`Network error contacting USITC: ${(err as Error).message}`);
                continue;
            }
            if (res.status === 429 || res.status >= 500) {
                lastError = new UsitcError(`USITC returned HTTP ${res.status}`, res.status);
                continue;
            }
            if (res.status >= 300 && res.status < 400) {
                throw new UsitcError(`USITC returned redirect HTTP ${res.status}; redirects are not followed.`, res.status);
            }
            if (!res.ok) throw new UsitcError(`USITC returned HTTP ${res.status}`, res.status);
            const text = await res.text();
            let json: unknown;
            try {
                json = JSON.parse(text);
            } catch {
                throw new UsitcError('USITC returned a non-JSON response.');
            }
            if (!Array.isArray(json)) throw new UsitcError('USITC returned an unexpected JSON shape (expected an array).');
            return json.filter((e): e is UsitcEntry => Boolean(e) && typeof e === 'object' && typeof (e as UsitcEntry).htsno === 'string');
        }
        throw lastError ?? new UsitcError('USITC request failed.');
    }
}
