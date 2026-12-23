# OUVIA US HTS Tariff & Landed Cost Lookup (Apify Actor)

Looks up US Harmonized Tariff Schedule (HTS) lines and duty rates from the **official, public USITC HTS REST API**, parses the General / Special / Column 2 duty rates, and optionally estimates a **landed cost** (duty + user-supplied additional tariff + CBP Merchandise Processing Fee + Harbor Maintenance Fee + freight + insurance).

Built by OUVIA for importers, wholesalers and e-commerce operators who buy from manufacturers or authorized distributors and ship into Amazon FBA / Walmart WFS. All tariff data is fetched live from USITC at run time. Nothing is cached from third parties and nothing is estimated or fabricated.

## What it does

- Accepts up to 100 **HTS codes** (e.g. `8517.13.00`, `8517130000`, `8517.13`) or **product keywords** (e.g. `coffee maker`) per run.
- Returns each matching HTS line with: HTS number, description, full description (ancestor headings), units, raw `general` / `special` / `other` rates, parsed rate structures, footnotes, and the source URL + retrieval time.
- **Statistical (10-digit) lines** carry no rate of their own. The Actor fetches the parent 8-digit tariff line and copies its rates, recording `ratesInheritedFrom`.
- Chapter 99 lines (temporary / additional duties) are excluded by default; set `includeChapter99: true` to include them.
- Marks one `isBestMatch` line per query. For keywords this is the first rate-bearing line whose description shares a word with the keyword. Always confirm classification yourself.
- Optional **landed cost** when `landedCost.customsValueUsd` is given.

## Input

| Field | Type | Default | Notes |
|---|---|---|---|
| `queries` | string[] | required | HTS codes or keywords, max 100 |
| `maxResultsPerQuery` | integer | 10 | 1-100 |
| `includeChapter99` | boolean | false | include Chapter 99 lines |
| `landedCost.customsValueUsd` | number | - | enables landed cost |
| `landedCost.quantity` / `quantityUnit` | number / string | - | needed for specific duties (e.g. `6.3¢/liter`) |
| `landedCost.freightUsd` / `insuranceUsd` | number | 0 | added to landed cost |
| `landedCost.transportMode` | `ocean` \| `air` \| `ground` | `ocean` | HMF applies to ocean only |
| `landedCost.additionalTariffPercent` | number | 0 | **user-supplied** Section 301 / 232 / reciprocal / Chapter 99 overlay |
| `landedCost.rateColumn` | `general` \| `special` \| `other` | `general` | `other` = Column 2 |
| `landedCost.specialProgram` | string | - | required for `special`, e.g. `S` (USMCA), `KR`, `AU`, `JO` |
| `landedCost.entryType` | `formal` \| `informal_automated` \| `informal_manual` \| `informal_cbp_prepared` | `formal` | selects the MPF rule |
| `landedCost.entryDate` | YYYY-MM-DD | run date | selects FY2026 / FY2027 MPF min/max |
| `landedCost.applyTo` | `best_match` \| `all` | `best_match` | which returned lines get a landed cost |

Example input (illustrative):

```json
{
  "queries": ["8517.13.00", "coffee maker", "6109.10.00.12"],
  "maxResultsPerQuery": 5,
  "landedCost": { "customsValueUsd": 10000, "freightUsd": 800, "insuranceUsd": 50, "transportMode": "ocean" }
}
```

## Output

One dataset record per returned HTS line. Excerpt of a real local run against the live USITC API (Dec 23, 2026), best match for `8517.13.00`:

```json
{
  "query": "8517.13.00",
  "htsno": "8517.13.00.00",
  "description": "Smartphones",
  "general": "Free",
  "other": "35%",
  "parsedGeneral": { "kind": "free", "computable": true },
  "landedCost": {
    "status": "calculated",
    "baseDutyUsd": 0,
    "mpfUsd": 34.64,
    "hmfUsd": 12.5,
    "freightUsd": 800,
    "insuranceUsd": 50,
    "totalDutyAndFeesUsd": 47.14,
    "totalLandedCostUsd": 10897.14
  }
}
```

Other real results from the same run: `coffee maker` -> `8516.71.00` "Coffee or tea makers", general `3.7%`, duty $370.00, total landed $11,267.14. `6109.10.00.12` (statistical line) -> rates inherited from `6109.10.00`, general `16.5%`, duty $1,650.00, total landed $12,547.14.

A run summary is stored in the default key-value store under `SUMMARY`.

Rate parsing kinds: `free`, `ad_valorem`, `specific`, `compound`, `inherited`, `heading`, `no_change`, `reference`, `unparsed`. Unparseable or component-specific rates (e.g. watch rates "on the case ... on the battery", sugar "of total sugars" rates, polarisation formulas) are marked `unparsed` / `needsManualReview: true`. The landed cost then returns `baseDutyUsd: null`, `status: "partial"` and a warning instead of a guessed number. The same applies to specific duties when `quantity`/`quantityUnit` is missing or the unit does not match.

## Pay-per-event pricing

Defined in `.actor/pay_per_event.json`:

| Event | Price | Charged when |
|---|---|---|
| `hts-lookup` (primary) | $0.004 | once per query, after its records are written to the dataset |
| `landed-cost-calculation` | $0.005 | once per landed-cost breakdown computed and saved |

Apify's synthetic `apify-actor-start` event (default $0.00005 per start, covers the first 5 seconds of compute) is added by Apify automatically and is not charged in code.

**Setup note:** Apify enables the synthetic `apify-default-dataset-item` event by default, which would charge again for every dataset record. Remove it in the Actor's monetization settings so users pay only for the two events above.

Spending limits: every `Actor.charge()` result is checked. When `eventChargeLimitReached` is `true`, the Actor logs a warning, writes `SUMMARY` with `stoppedByChargeLimit: true`, and exits successfully without processing further queries. Charges carry idempotency keys per query / record.

## Data sources and fee citations

- USITC HTS REST API: `https://hts.usitc.gov/reststop/search?keyword=...` (public, no key). Verified live on Dec 23, 2026. Fields used: `htsno`, `description`, `general`, `special`, `other`, `units`, `indent`, `footnotes`, `additionalDuties`, `quotaQuantity`.
- MPF: 0.3464% of value on formal entries. FY2027 (entries on/after Oct 1, 2026): min $34.58, max $670.86; informal $2.77 / $8.30 / $12.45. Source: [CBP FY2027 user fee notice, 91 FR 48398](https://www.federalregister.gov/documents/2026/07/31/2026-15530/customs-user-fees-to-be-adjusted-for-inflation-in-fiscal-year-2027) and the [CBP User Fee Table](https://www.cbp.gov/trade/basic-import-export/user-fee-table).
- FY2026 (Oct 1, 2025 - Sep 30, 2026): min $33.58, max $651.50; informal $2.69 / $8.06 / $12.09. Source: [CBP FY2026 user fee notice, 90 FR 34665](https://www.federalregister.gov/documents/2025/07/23/2025-13869/customs-user-fees-to-be-adjusted-for-inflation-in-fiscal-year-2026-cbp-dec-25-10).
- HMF: 0.125% of cargo value, commercial vessel (ocean) imports only. Source: [CBP User Fee Table](https://www.cbp.gov/trade/basic-import-export/user-fee-table).

## Limitations

- **Not a customs ruling.** Classification and duty liability are determined by CBP. Results are informational.
- **Chapter 99 / Section 301 / Section 232 / reciprocal tariffs are not applied automatically.** Supply them via `additionalTariffPercent` (percent of customs value) after verifying the applicable Chapter 99 heading.
- MPF and HMF are assessed per entry. The estimate assumes the line is the only merchandise on the entry.
- No unit conversion: a specific duty is computed only when `quantityUnit` matches the duty unit.
- `landedCostPerUnitUsd` is only filled when `quantityUnit` is `each` or matches the line's unit.
- Antidumping / countervailing duties, quotas, FDA/other agency fees, brokerage, and taxes other than those listed are not included.
- FY2028 MPF amounts are not encoded; entry dates from Oct 1, 2027 use FY2027 amounts with a warning.
- Keyword "best match" is a heuristic.

## Security and privacy

- Outbound network: only `https://hts.usitc.gov` (HTTPS, host allowlist, redirects not followed), plus the Apify platform SDK for storage and charging.
- No credentials or API keys are needed or read. No telemetry.
- Polite access: explicit `OUVIA-HTS-Tariff-Lookup` User-Agent, >= 500 ms between requests, timeout, exponential backoff on 429/5xx.

## Local development

```bash
npm ci
npm run build          # tsc -> dist/
npm run typecheck
npm test               # builds, then node --test (Node built-in runner)
npm audit --omit=dev
mkdir -p storage/key_value_stores/default
echo '{"queries":["8517.13.00"]}' > storage/key_value_stores/default/INPUT.json
ACTOR_TEST_PAY_PER_EVENT=true npm start   # results in storage/datasets/default/
```

## Deploy to Apify (3 steps)

1. `npm install -g apify-cli && apify login` (log in to the OUVIA Apify account that holds the creator payout profile).
2. From this folder run `apify push` (builds the Docker image on Apify and creates/updates the Actor).
3. In Apify Console open the Actor -> **Publication / Monetization**, choose **Pay per event**, enter the events from `.actor/pay_per_event.json` (`hts-lookup` $0.004 as primary, `landed-cost-calculation` $0.005), keep `apify-actor-start`, remove `apify-default-dataset-item`, then publish to Apify Store.

Do not deploy or publish without the account owner's approval.

## Dependencies

Runtime: `apify` 4.0.0 (Apache-2.0), pinned exactly with `package-lock.json`. Transitive overrides (`css-what`, `domutils`, `parse5`, `htmlparser2`) are pinned to patched releases to clear `npm audit`. Note: the current Apify SDK is v4; v3.8.0 carries known advisories in transitive dependencies.
