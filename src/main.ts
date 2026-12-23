/**
 * OUVIA US HTS Tariff & Landed Cost Lookup — Apify Actor entrypoint.
 *
 * Reads public USITC HTS REST API data only. No credentials, no telemetry.
 */
import { Actor, log } from 'apify';

import { InputError, validateInput } from './input.js';
import { HtsLookup } from './lookup.js';
import { runActor } from './runner.js';
import { UsitcClient } from './usitc.js';

await Actor.init();

try {
    let rawInput: unknown;
    try {
        rawInput = (await Actor.getInput()) ?? {};
    } catch {
        rawInput = null; // missing INPUT -> validation error below
    }
    let input;
    try {
        input = validateInput(rawInput);
    } catch (err) {
        if (err instanceof InputError) {
            await Actor.fail('Invalid input: ' + err.message);
        }
        throw err;
    }

    const client = new UsitcClient();
    const summary = await runActor(input!, {
        lookup: new HtsLookup(client),
        pushData: async (record) => {
            await Actor.pushData(record);
        },
        charge: async (opts) => {
            const r = await Actor.charge(opts);
            return { eventChargeLimitReached: r.eventChargeLimitReached, chargedCount: r.chargedCount };
        },
        log,
        today: () => new Date().toISOString().slice(0, 10),
    });

    await Actor.setValue('SUMMARY', { ...summary, usitcRequests: client.requestCount });
    log.info('Done: ' + JSON.stringify(summary));
    await Actor.exit(
        summary.stoppedByChargeLimit
            ? 'Stopped: user spending limit reached.'
            : 'Finished ' + summary.queriesProcessed + '/' + summary.queriesRequested + ' queries, ' + summary.recordsPushed + ' records.',
    );
} catch (err) {
    log.exception(err as Error, 'Actor failed');
    await Actor.fail('Actor failed: ' + (err as Error).message);
}
