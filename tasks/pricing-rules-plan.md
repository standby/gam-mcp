# Pricing rules (networks.pricingRules, REST v1)

**Status:** planned, not started (2026-12-15). Check in before starting.

Source: googleapis `google/ads/admanager/v1/pricing_rule_{service,messages,enums}.proto`.
Endpoints used: `GET networks/{code}/pricingRules` (filter on displayName/name/status,
pageSize ≤1000, returns totalSize) and `GET networks/{code}/pricingRules/{id}`.

## Out of scope (decided)

- create / patch / batchActivate / batchDeactivate / batchEnableTargetCpm. The project is
  read-only, and `tests/structure.test.ts` plus the `fake-gam` write guard already reject them.
- Switching the OAuth scope to `admanager.readonly`. Pricing rules accept it, but
  `reports.create` doesn't (`src/auth.ts:22`).
- Matching ad units to rules by targeting inside `diagnose_floor_pricing`. This would mean
  reimplementing GAM's matching (descendants, placements, exclusions, precedence) and would
  produce confident but wrong floors. The report dimension `PRICING_RULE_ID` already gives
  GAM's own attribution.
- `lookup` entity type `pricing_rule`. It would duplicate the new tool and lose `status`.

## Phase 1: `describe_pricing_rules` (feat)

- [ ] `src/gam-client.ts` / `src/gam-client-rest.ts`: add `listResources(collection, { filter?, limit })`.
      It sends GETs, 200 per page with pageToken, and returns `{ items, totalSize? }`. Add the
      matching mock in `MockState.collections`, and wrap it in `src/usage.ts`.
- [ ] `src/targeting.ts` (new): move the path-resolution and flattening helpers out of
      `describe_line_item.ts`. Its behaviour stays the same and its tests pass unchanged.
      Extend `RESOLVABLE_PATH` with `bidders|adCategories|exchangeAdvertisers|exchangeBrands`.
- [ ] `src/tools/describe_pricing_rules.ts`:
  - Input: `ids` (1-50) **or** `query` (displayName substring) and/or `status`
    (ACTIVE|INACTIVE|ARCHIVED), plus `limit` (default 50, max 200). If `ids` comes with
    `query` or `status`, return INVALID_INPUT.
  - Output per rule: the raw resource, plus `id`, `status`, `custom_targeting`, and
    `subrules[]` = `{ id, type, cpm, currency_code, update_time, selector }`.
  - `cpm` = units + nanos/1e9. It is `null` when there is no threshold, never 0.
  - Also returns `resolved_paths`, `resolution`, `total_size`, `truncated`, `not_found`.
  - Warn when a rule's currency ≠ network currency (no FX conversion).
  - On a 403, return a clear "network or credential lacks pricing-rule access" message,
    not a bare INTERNAL_ERROR.
- [ ] Registration:
  - `src/tools/index.ts`
  - `tests/server.test.ts` name list
  - `tests/tool-table.ts`: VALID_ARGS, ANNOTATIONS, NO_REPORT, and the toolWorld resource
  - `tests/fake-gam.ts`: GET routes
- [ ] Doc fixes, which become false otherwise: the `diagnose_floor_pricing` description,
      the `FLOOR_METHOD_*` strings and the file header (keep "inferred" and point to the new
      tool); `README.md:148`; README tool count and table row ("read-only; never creates or
      activates rules", plus a sensitivity note like describe_line_item's).
- [ ] Tests (`tests/tools/describe_pricing_rules.test.ts`, synthetic data only):
  - ids and list modes, and the filter string built for query+status
  - money: units+nanos, a missing threshold → null, a currency mismatch → warning
  - non-numeric bidder, category and brand paths resolve
  - a failed resolve → warning
  - truncation
  - `listResources` pagination in `gam-client-rest.test.ts`
  - **Mutation:** drop `status` from the output, or make a missing cpm 0. A test must go red.
- [ ] `npm test`, `npm run typecheck`, `npm run smoke` (live checks: are ids numeric, does
      `displayName:"x" AND status = ACTIVE` parse, does a network with zero rules work).

## Phase 2: `pricing_rule_performance` (feat, optional, after Phase 1 smoke)

One HISTORICAL report over `date_range` (never `lastDays`: that would create a new hidden
report every day). It groups by `PRICING_RULE_ID` and `PRICING_RULE_NAME`, with
`AD_EXCHANGE_IMPRESSIONS`, `AD_EXCHANGE_REVENUE` and `AD_EXCHANGE_AVERAGE_ECPM`, joined to
`listResources('pricingRules')`.

- Flags: `no_delivery` (ACTIVE rule, no row), `non_active_with_traffic`, `ecpm_near_floor`
  (vs the lowest FLOOR/TARGET threshold, excluding OPTIMIZED; `heuristic: true`; same
  currency only), and an unattributed bucket.
- Before building: smoke-test whether GAM accepts the metrics together with
  `PRICING_RULE_ID`, including `AD_EXCHANGE_MATCH_RATE` and `AD_EXCHANGE_TOTAL_REQUESTS`.
  Record the result in `schema-overrides.ts`.
- `tests/date-inputs.test.ts` CASES count 20 → 21.

## Follow-ups (separate commits)

- CLAUDE.md says "no narrower read-only scope". In fact one exists but can't create reports;
  fix the wording to match `src/auth.ts`.
- `refresh-schema` and `schema:gap` only watch the report proto, so nothing would catch a
  pricing-rule field rename. Accepted for now: the tool returns the raw resource.

## Review (2026-12-15)

Both phases implemented on `feat/pricing-rules`, uncommitted.
- `npm run typecheck`, `npm run build` and `npm test` pass (1014 tests). New tests are
  `tests/tools/describe_pricing_rules.test.ts`, `tests/tools/pricing_rule_performance.test.ts`,
  and the `listResources` cases in `gam-client-rest.test.ts`.
- Mutations: making a missing cpm 0 turned 1 test red; dropping the status filter clause
  turned 2 red.
- Pre-existing bug fixed: `scripts/smoke.ts` `tinyReport` called `resolveDateRange` with a
  bare time zone string. Scripts are not covered by `tsconfig` `include`, so typecheck never
  saw it.
- Live smoke (step 4b, 2026-12-15), all passed:
  - Rule ids are numeric; subrule types FLOOR and TARGET seen; every referenced path resolved.
  - GAM accepts the combined `displayName:… AND status = …` filter.
  - `pricing_rule_performance` ran: GAM accepts the AdX metrics beside `PRICING_RULE_ID`.
  - Rows were flagged ecpm_near_floor, which needs the report's PRICING_RULE_ID to match a
    listed rule, so the join is working.
  - An unattributed row appeared, confirming the `''`/`0` encoding assumption.
- Added paging (`page_token` / `next_page_token`) after the first smoke run showed more rules
  than the 200-per-call cap. A rerun (2026-12-15) confirmed page 2 repeats no rule from page 1.
- Code review fixes (2026-12-16): one pageSize per pagination walk; warn on a cut-short rule
  list even without totalSize; id fetches in waves of 20; control characters refused in
  query; live network counts removed from this file (generic-MCP rule).
