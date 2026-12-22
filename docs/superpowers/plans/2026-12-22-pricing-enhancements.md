# Pricing-rule and programmatic-revenue enhancements

**Goal:** implement the 13-item enhancement request of 2026-12-16 against v0.7.0.
**Architecture:** one shared pure module (`src/pricing-scope.ts`) answers "which inventory and which candidates does a rule price"; the overlap, performance, floor-diagnosis and change-impact tools all reuse it. Config reads use the existing `client.listResources` / `client.getResource`.
**Tech stack:** TypeScript, zod 3, vitest, Ad Manager REST v1.

## Global Constraints

- Read-only: no HTTP write except the existing report create/run. No new `POST` literal in `src/`.
- Generic: no real network code, ad unit, bidder, advertiser, geo or partner name in src, tests, docs or commit messages. Fixtures are synthetic. Descriptions speak of GAM concepts only.
- Nothing on stdout. No new dependency.
- Absence is not zero: a missing metric or threshold stays `null` (`num()`, `ratio()` in `src/derived.ts`). A zero must be decided and commented.
- Inputs are `.strict()` zod objects with a `.describe()` on every field. Tools use `READS_GAM`.
- Every new tool: register in `SHARED_TOOLS` (`src/tools/index.ts`), add rows to `VALID_ARGS` (and `NO_REPORT` when it defines no report) and `ANNOTATIONS` in `tests/tool-table.ts`, and give `toolWorld` any collection it needs.
- Tools returning report rows use `derivedEnvelope`; config tools return a `JsonEnvelope` (`summary`, optional `warnings`, then payload).
- Existing output fields keep their names and meaning unless a task says otherwise. Defaults preserve present behaviour.
- Large lists are capped by an input or constant, and any cap that was hit is stated in `warnings`.
- Conventional Commits; no AI attribution or tool-credit lines. Breaking output or input changes need an accurate `BREAKING CHANGE:` footer.
- Tests are not typechecked by `npm run typecheck`; check fixture shapes by hand. For every new branch of logic, at least one test must fail if that branch is removed.

## Measured facts (live network, 2026-12-20 data)

- `PRICING_RULE_ID` combines with `AD_UNIT_ID` and `RENDERED_CREATIVE_SIZE` and with AD_EXCHANGE_{TOTAL_REQUESTS,MATCH_RATE,IMPRESSIONS,REVENUE,AVERAGE_ECPM}. There is no subrule dimension.
- GAM books unmatched requests to `PRICING_RULE_ID` 0 (and size `Unmatched`). A real rule's own match rate is therefore 1, or above 1 when one request returns several ads. It says nothing about whether the rule blocks demand. The match rate of the ad units in the rule's scope does.
- One day of rule x size was over 50,000 rows, the most `executeReportRows` accepts. `RENDERED_CREATIVE_SIZE` is `WxH` or a word (`Unmatched`, `Interstitial`, `Audio`, `Video/Overlay`).
- `sizeSelector: {targeted: true}` with no `sizes` means every size. Empty selector objects mean no restriction. `remnantLineItemsSelected: false` alone means no restriction.
- One report with dimension `DEMAND_CHANNEL_NAME` accepts REVENUE, AD_EXCHANGE_REVENUE, YIELD_GROUP_ESTIMATED_REVENUE and AD_EXCHANGE_PLUS_YIELD_GROUP_REVENUE. In the `Ad Exchange` channel, YIELD_GROUP_ESTIMATED_REVENUE was non-zero and below AD_EXCHANGE_REVENUE.
- GAM rejects (400): KEY_VALUES_NAME+REVENUE, KEY_VALUES_NAME+AD_REQUESTS, PRESENTED_SECURE_SIGNAL_NAME+REVENUE, APP_VERSION+AD_REQUESTS, VIDEO_SDK_VERSION_NAME+AD_REQUESTS.
- GAM accepts: DELIVERED_SECURE_SIGNAL_NAME+IMPRESSIONS, APP_VERSION+AD_EXCHANGE_TOTAL_REQUESTS, VAST_VERSION_NAME+AD_REQUESTS. So the request's blanket versions of these rules are too broad.
- `ChangeEvent` = {name, resourceType, operationType, user, changeTime, entityId}. No before/after values. resourceType enum: BASE_RATE COMPANY CONTACT CREATIVE CREATIVE_SET CUSTOM_FIELD CUSTOM_KEY CUSTOM_VALUE PLACEMENT AD_UNIT LABEL LINE_ITEM NETWORK ORDER PROPOSAL PROPOSAL_LINK PROPOSAL_LINE_ITEM PACKAGE ROLE TEAM USER. No pricing rule, no yield group.
- The REST discovery document has no protections or Policy center resource.

## Task 1: Resolve every targeting path (#3, #6)

**Files:** `src/gam-client-rest.ts`, `src/targeting.ts`, `src/tools/describe_pricing_rules.ts` (description only), tests `tests/gam-client-rest.test.ts`, `tests/tools/describe_pricing_rules.test.ts`.

- In the REST client, `getResource` and `listResources` replace the literal `networks/%network_code%/` in every string of the response with `networks/<the client's network code>/`, before the caller sees it. One small helper.
- `RESOLVABLE_PATH` also accepts `geoTargets`, `deviceCategories`, `browsers`, `operatingSystems`, `operatingSystemVersions`, `mobileCarriers`, `deviceManufacturers`, `deviceCapabilities`, `bandwidthGroups`, `browserLanguages`. describe_line_item gains these too, through the shared helper.
- `OperatingSystemVersion` has no assumption beyond `displayName`; when a resource has no displayName keep the current fallback to its id.
- Tests: a rule read through the REST client over a fake fetch, whose authorizedBuyers bidder is `networks/%network_code%/bidders/7`, comes back with the real code in the raw rule, in `subrules[].selector`, and with the bidder's name in `resolved_paths`; one test covering geo (include and exclude), device, browser, OS, carrier.
- Commit: `fix: resolve bidder, geo, device, browser and OS paths in targeting`

## Task 2: Output formats for describe_pricing_rules (#5)

**Files:** `src/tools/describe_pricing_rules.ts`, its test.

- Input `format: 'full' | 'compact' | 'summary'`, default `full` (unchanged output).
- `compact`: as full, without raw `pricingSubrules`.
- `summary`: per rule only `{ id, displayName, status, subrule_count, lowest_threshold, currency_code, last_update_time, targeting_summary }`. `lowest_threshold` is the smallest FLOOR/TARGET cpm; null when there is none or when thresholds use more than one currency. `last_update_time` is the latest subrule updateTime. `targeting_summary` holds counts, only for lists present and non-empty, and always separates targeted from excluded (e.g. `geos_excluded: 1`) because a rule that excludes a geo must not read as global. Targeting families without a count are named in `targeting_summary.other: string[]`. An empty family object is not a restriction. Summary resolves no paths and omits `resolved_paths` and `resolution`.
- `limit` maximum rises to 1000, but above 200 only with `format: 'summary'`; otherwise INVALID_INPUT saying so.
- Tests: each format's exact keys; 300 rules in one summary call stay below 100,000 characters of JSON; summary makes no getResource call; the limit rule.
- Commit: `feat: add compact and summary formats to describe_pricing_rules`

## Task 3: Rule scope module and pricing_rule_overlaps (#1)

**Files:** create `src/pricing-scope.ts`, `src/tools/pricing_rule_overlaps.ts`, `tests/pricing-scope.test.ts`, `tests/tools/pricing_rule_overlaps.test.ts`; modify `src/tools/index.ts`, `tests/tool-table.ts`, and the mock's `listResources` if a filter needs it. Move `subrulesOf`/`ruleId`/`Subrule` into the module only if needed to avoid an import cycle.

**Produces (later tasks import these exact names from `src/pricing-scope.ts`):**
```ts
export type AdUnitNode = { id: string; name: string; status: string | null; ancestors: string[] }; // ancestors: ids, root first
export type AdUnitTree = { units: Map<string, AdUnitNode>; complete: boolean };
export async function loadAdUnitTree(ctx: ToolContext): Promise<AdUnitTree>; // listResources('adUnits', { limit: AD_UNIT_LIMIT })
export async function loadPlacementUnits(ctx: ToolContext, rules: RawRule[]): Promise<Map<string, string[]>>; // placement path -> ad unit ids
export type RawRule = Record<string, unknown>;
export type RuleScope = {
  id: string; name: string; status: string | null;
  units: Set<string>;            // every known ad unit the inventory targeting reaches, any status
  restricted: boolean;           // true when anything besides inventory narrows the rule (geo, device, key-values, ...)
  criteria: Map<string, Criterion>;
  subrules: Subrule[];
};
export type Criterion = { include: string[]; exclude: string[] } | { opaque: string };
export function ruleScope(rule: RawRule, tree: AdUnitTree, placements: Map<string, string[]>): RuleScope;
export function thresholds(scope: RuleScope, currencyCode: string): { lowest: number | null; highest: number | null; comparable: boolean }; // FLOOR/TARGET only; comparable=false if any subrule is OPTIMIZED, has no cpm, or uses another currency
```

**Scope rules**
- `AD_UNIT_LIMIT = 10_000`. Ancestry comes from `parentPath[].parentAdUnit` when present, else by walking `parentAdUnit`. The root ad unit is an ordinary node, so a rule on the root with `includeDescendants` reaches everything.
- Targeted unit without `includeDescendants` reaches only itself. Excluded units win over targeted ones, with their own `includeDescendants`. Placement units are added as themselves, no descendants (state this in a comment and in the tool description). A rule with no inventory targeting reaches every unit. A referenced unit missing from the tree is still put in `units` by its own id.
- Include/exclude criteria: geo, device category, browser, OS, OS version, carrier, manufacturer, capability, bandwidth, browser language, inventory size (`WxH` plus sizeType when not PIXEL), request platform (include only). Every other non-empty family, custom targeting included, is `opaque`: its canonical JSON.
- Geo relations use `parentNames` of each referenced geoTarget (fetched RESOLVE_BATCH at a time); a geo is inside another if equal or if the other is in its parentNames. All other criteria compare by equality.

**Coverage.** S covers R on one criterion when: S has no such criterion; or both opaque and identical; or every R include lies inside some S include (if S includes any) and no S exclude can touch R (each S exclude is also excluded by R, or R has includes and none is related to it). Two scopes are disjoint on a criterion when both include and no pair is related, or every include of one is inside the other's excludes. Opaque criteria that differ neither cover nor are disjoint. Coverage is judged per ad unit, so different rules may cover different units.
- A pair P, Q jointly covers R when, on exactly one include/exclude criterion, P only includes a list that contains everything Q only excludes, and each covers R on all other criteria. This is the "split by browser" case. `ponytail:` larger unions are not detected; the tool says so.

**Subrule selectors.** Compare size (honour `targeted: false`), creative format, categories, advertiser/brand, duration, skippability and demand selectors; an absent or empty selector covers everything; sizes compare as sets; the others cover only when canonically equal. Within one rule, a candidate matched by several subrules gets the highest cpm.
- A subrule r of R is outpriced by S on a unit when S covers R there and some subrule of S covers r's selector with a strictly higher cpm in the same currency. R is outpriced on a unit when every r is. Equal cpm is a tie, not outpriced. OPTIMIZED or missing cpm is never compared.

**Tool `pricing_rule_overlaps`**
- Input, all optional: `ad_unit_ids` (int[], max 200), `device_category` (ID or exact display name, case-insensitive), `geo` (geo target ID or exact display name), `size` (`WxH`), `status` (default ACTIVE), `top_n` (default 50, max 500 overlap pairs). An unknown device or geo gives ENTITY_NOT_FOUND; a geo name with several matches gives AMBIGUOUS_NAME with candidates.
- A given device/geo/size keeps only rules that can apply there and then drops that criterion from the comparison (keep geo when the rule targets only part of the requested geo). `size` also drops subrules that cannot match it.
- "In-use" units are ACTIVE ad units. Shadowing is judged on them; `units` of any status are used elsewhere.
- Output: `rules[]` with a flag: `{ rule_id, name, flags, shadowed_by: ids[], active_ad_units, shadowed_ad_units }`; `overlaps[]` pairs: `{ rules: [{rule_id, name, type(s), lowest_cpm, highest_cpm, currency_code}, x2], shared: { ad_unit_count, ad_unit_sample (max 10, id+name), criteria }, effective: { rule_id | null, reason, confidence }, flags }`, flagged first then by shared unit count; `overlap_count`; `truncated`.
- Flags: `shadowed` (outpriced on every active unit), `partially_shadowed` (outpriced on some, or a higher-priced rule overlaps part of its criteria), `conflicting_types` (an overlapping pair mixes FLOOR/TARGET/OPTIMIZED). `effective` is the higher threshold when that holds for the whole shared scope; null with a reason for ties, OPTIMIZED, mixed currencies, or subrules that order differently. `confidence` is `high` only when all compared subrules are FLOOR and no opaque criterion differs, else `low` (GAM adjusts target CPM itself).
- Warn when the ad unit or rule list is incomplete; then never flag `shadowed`, only `partially_shadowed`.
- Tests, end to end through the handler: the four acceptance cases (two TARGET 90 rules split by browser include/exclude shadow a later TARGET 60 rule; a rule whose active units all sit in a higher rule while an inactive one does not; an all-platform root floor 2.4 shadows a desktop and a mobile-web floor of 1.6; same units with two TARGET cpms). Also: excluded geo makes two rules disjoint; city inside country; excluded child ad unit; equal thresholds; OPTIMIZED; size subrule not outpriced stops `shadowed`; each input filter; incomplete tree.
- Commit: `feat: add pricing_rule_overlaps`

## Task 4: pricing_rule_performance breakdowns and requests (#2)

**Files:** `src/tools/pricing_rule_performance.ts`, its test, `tests/tool-table.ts`.
**Consumes:** `loadAdUnitTree`, `loadPlacementUnits`, `ruleScope`.

- Inputs: `rule_ids` (int[], 1-50, optional: only these rules), `breakdown` (array of `subrule|size|ad_unit`, 1-3, unique, optional), `breakdown_top_n` (default 20, max 200 per rule).
- Each row gains `adx_requests` and `adx_match_rate` (GAM's values as attributed to the rule) and `scope: { ad_units, adx_requests, adx_match_rate, upper_bound }` from a second report, AD_UNIT_ID x [AD_EXCHANGE_TOTAL_REQUESTS, AD_EXCHANGE_MATCH_RATE], summed over the rule's `units`; match rate is weighted by requests. `upper_bound` is `restricted`, since geo/device/key-value limits are not applied. An ad unit absent from the report counts as zero requests (GAM omits all-zero rows); if the tree is incomplete or the unit list failed, scope values are null and a warning says so. Rule 0 and unknown rules get `scope: null`.
- Flags: keep `no_delivery`; add `no_scope_traffic` (no_delivery and scope requests are 0) and `demand_blocked_or_absent` (no_delivery and scope requests > 0).
- Descriptions and a warning state that GAM books unmatched requests to no rule, so `adx_match_rate` of a rule is about 1 and `scope.adx_match_rate` is the one to read.
- Breakdown: one extra report, PRICING_RULE_ID plus RENDERED_CREATIVE_SIZE (for subrule or size) and/or AD_UNIT_ID + AD_UNIT_NAME, filtered with `PRICING_RULE_ID IN` the rule ids being returned that delivered. Rows go in `row.breakdown[]` (keys requested, requests, match rate, impressions, revenue, ecpm), ranked by requests, with `breakdown_omitted` count. eCPM = revenue/impressions*1000 when several report rows are merged.
- Subrule attribution from size: candidates are subrules whose size selector admits the size; the highest cpm among them wins. When the candidates differ in any other selector, or one has no comparable cpm, give `subrule_id: null` and `subrule_candidates`. Non-`WxH` sizes match only unrestricted subrules or the same sizeType. Every subrule breakdown row carries `subrule_cpm`. Say in the description that this is inferred, as GAM has no subrule dimension. Subrules with no rows are listed with zero-free nulls so a blocked subrule is visible.
- Too many rows: return the existing error with a hint to pass `rule_ids` or a shorter range.
- Tests: two-subrule rule split by size; ambiguous demand selector; no_delivery with and without scope traffic; descendants counted; breakdown combinations; request filter on the wire via `createFakeGam().lastDefinition()`.
- Commit: `feat: break pricing_rule_performance down by subrule, size and ad unit`

## Task 5: diagnose_floor_pricing reads configured thresholds (#4)

**Files:** `src/tools/diagnose_floor_pricing.ts`, its test.
**Consumes:** `loadAdUnitTree`, `loadPlacementUnits`, `ruleScope`, `thresholds`.

- Input `binding_ratio` (0-1, default 0.5).
- Rows gain `pricing_rules: [{ rule_id, name, lowest_cpm, highest_cpm, conditional }]` (ACTIVE rules reaching the unit; `conditional` = `restricted`), `highest_threshold`, `threshold_not_binding` (true/false/null).
- `threshold_not_binding` is true when every applicable rule is `comparable` and the highest of their `highest` cpms is below `binding_ratio` x eCPM, or no rule applies. It is null when any rule is not comparable, the lists are incomplete, or eCPM is null.
- When true, `floor_likely_high` becomes `weak_demand` with opportunity 0 and a method string that says why. `floor_likely_low` is unchanged.
- If the rules or ad units cannot be read, keep the old verdicts, set the new fields null and warn. Replace the header comment and description lines that say the tool deliberately does not match rules.
- Tests: threshold 2.9 with eCPM 7 downgrades; 5 with 7 does not; a size subrule with a high cpm blocks the downgrade; OPTIMIZED gives null; failed rule read.
- Commit: `feat: check configured thresholds in diagnose_floor_pricing`

## Task 6: describe_yield_groups and list_change_events (#8, #9)

**Files:** create `src/tools/describe_yield_groups.ts`, `src/tools/list_change_events.ts` and tests; `src/tools/index.ts`, `tests/tool-table.ts`, mock filters.

- `describe_yield_groups`: inputs `ids`, `query`, `status` (ACTIVE|INACTIVE|ARCHIVED|EXPERIMENTING), `limit` (1-200, default 50), `page_token`, with the same exclusivity rules, paging and not_found behaviour as describe_pricing_rules. YieldGroup = {name, displayName, status, targeting, adSources[]}; ad source = {adSourceId, status, company, manualCpm (Money), overrideDynamicCpm, openBiddingSettings{integrationType}, sdkMediationSettings{integrationType, platform, parameters}}. Output per group: id, name, status, `partners[]` {ad_source_id, company (resolved name), company_id, status, integration_type, platform, manual_cpm, currency_code, override_dynamic_cpm}, targeting, custom_targeting; plus resolved_paths. `companies` becomes resolvable. **Never output `sdkMediationSettings.parameters` values** (they can hold partner credentials): output `parameter_keys` only. The API has no yield group floor; say so.
- `list_change_events`: inputs `resource_type` (the enum above without UNSPECIFIED), `operation_type` (CREATE|UPDATE|DELETE), `entity_id`, `date_range` (historical, but allow today), `limit` (1-1000, default 100), `page_token`. Filter uses AIP-160: `resourceType = X AND operationType = Y AND entityId = N AND changeTime >= "RFC3339" AND changeTime < "RFC3339"`; day bounds are in the date time zone. If GAM answers 400 to the filter, return the GAM error; do not silently widen. Output events {resource_type, operation_type, entity_id, change_time, user}, user paths resolved to display names only, never emails. Description: no before/after values, and pricing rules and yield groups are not covered; for a pricing rule use describe_pricing_rules update_time.
- Share the ids-or-list fetching with describe_pricing_rules through one helper instead of copying it.
- Tests: Money zero fields, parameter values absent from the serialized output, resolution, paging, the exact filter, day bounds in a non-UTC zone, exclusivity errors.
- Commit: `feat: add describe_yield_groups and list_change_events`

## Task 7: programmatic_revenue_bridge (#7)

**Files:** create the tool and test; `src/tools/index.ts`, `tests/tool-table.ts`; descriptions of `revenue_summary`, `yield_breakdown`, `pricing_rule_performance`.

- Input `date_range`. Reports: (a) DEMAND_CHANNEL_NAME x the four revenue metrics; (b) LINE_ITEM_TYPE x REVENUE; (c) PRICING_RULE_ID x AD_EXCHANGE_REVENUE; (d) YIELD_GROUP_BUYER_NAME x YIELD_GROUP_ESTIMATED_REVENUE.
- Rows, one per definition: `{ definition, metric, source_tool, includes: string[], value, difference_from_adx, difference_pct }` for: AdX revenue (AD_EXCHANGE_REVENUE, the reference), LINE_ITEM_TYPE AD_EXCHANGE revenue, AdX revenue under a pricing rule, AdX revenue under no pricing rule, yield group estimated revenue in the Ad Exchange channel, yield group estimated revenue total, AdX plus yield group revenue. Then `by_channel` rows and `by_yield_partner` rows from (a) and (d), marked by a `section` column so all rows share the envelope.
- LINE_ITEM_TYPE is an enum value; match `AD_EXCHANGE` after checking how `cellText` and existing tests present it, and return null with a warning when no such row exists. Channel names are localized labels: find the AdX channel as the one with non-zero AD_EXCHANGE_REVENUE, not by English name.
- Description states which number to use: AD_EXCHANGE_REVENUE for AdX, AD_EXCHANGE_PLUS_YIELD_GROUP_REVENUE for programmatic. The three existing descriptions name their metric and what it includes.
- Tests: arithmetic, zero reference (null pct), missing AD_EXCHANGE line item type, localized channel names.
- Commit: `feat: add programmatic_revenue_bridge`

## Task 8: Check combinations before sending; stop rewriting KEY_VALUES_NAME (#12, #13)

**Files:** `src/schema-overrides.ts`, `src/schema.ts`, `src/tools/run_report.ts`, `src/tools/saved_queries.ts` if it reports separately, `src/kv-rewrite.ts`, tests.

- #13 finding: the rewrite still exists in v0.7.0, and it hardcodes `op: '='`, so a `!=` filter returned the opposite rows. Remove the rewrite (`maybeRewriteKvFilter`, `nextFreeSlot`, `isKvFilterIncompatibleWithMetrics` and their types when unused; keep what kv_report uses). A KEY_VALUES_NAME filter is sent unchanged or refused, never changed.
- `findIncompatibilities` also considers filter fields. run_report (and replay of a saved query) returns INVALID_INPUT before any report is defined when it finds a conflict, listing each pair and an alternative: for KEY_VALUES_NAME, CUSTOM_DIMENSION_<N>_VALUE with custom_dimension_key_ids (resolve the key id for a `key=value` filter and put it in `details`; an unknown or ambiguous key does not hide the main error); for others, the metrics that do work or splitting the report.
- Matrix: add only the measured rejections, both directions, plus the ID twin of each dimension (KEY_VALUES_ID, PRESENTED_SECURE_SIGNAL_ID, VIDEO_SDK_VERSION). Do not block the measured acceptances; pin those three with tests. Correct the `findIncompatibilities` comment.
- Check whether any built-in tool sends a pair now refused.
- Put a `BREAKING CHANGE:` footer: run_report no longer rewrites such filters and now returns INVALID_INPUT with the alternative.
- Tests: `!=`, IN and CONTAINS filters are never altered on the wire; no report is defined on refusal; error text and details.
- Commit: `fix!: refuse incompatible report fields instead of rewriting KEY_VALUES_NAME filters`

## Task 9: pricing_rule_change_impact (#11)

**Files:** create the tool and test; `src/tools/index.ts`, `tests/tool-table.ts`.
**Consumes:** `loadAdUnitTree`, `loadPlacementUnits`, `ruleScope`.

- Inputs: `rule_id`, `change_date` (YYYY-MM-DD, excluded from both windows), `days` (3-60, default 14). The after window is cut at yesterday, with a warning; no complete after day is INVALID_INPUT. Unknown rule is ENTITY_NOT_FOUND.
- One range covering both windows, two reports: DATE x PRICING_RULE_ID and DATE x AD_UNIT_ID, both with AdX requests, match rate, impressions, revenue. Rule figures come from the first; the network control is the sum of all its rows (rule 0 included) minus the rule; scope requests and match rate come from the second. A report over 50,000 rows drops the scope figures with a warning.
- Rows, one per metric (scope_requests, scope_match_rate, impressions, ecpm, revenue): `{ metric, before, after, change_pct, control_before, control_after, control_change_pct, net_change_pct, outside_normal_variation }`. before/after are daily means (eCPM and match rate are ratios of sums). net = (1+change)/(1+control change)-1.
- `outside_normal_variation`: per day take the rule/control ratio; true when the after mean differs from the before mean by more than 2 standard errors, sqrt(s1^2/n1 + s2^2/n2); null with under 7 days on either side or no control. The method string calls it a heuristic, not proof of cause. A date absent from the report is zero delivery only if the date has other rows; otherwise unknown.
- If a subrule update_time differs from `change_date`, warn that the rule was last changed on that date.
- Tests: a real shift, a network-wide shift that nets out, noise, the 7-day limit, truncation, missing dates.
- Commit: `feat: add pricing_rule_change_impact`

## Task 10: Documentation (#9, #10, and all tools)

**Files:** `README.md`, `CLAUDE.md` only where a statement is now false.

- README: the tool table rows, tool counts (check against `toolsFor`), changed inputs, and a short "Not available through the API" section: protections and Policy center issues (no REST resource as of discovery revision 20261216; use the Ad Manager UI), change history without before/after values and without pricing rules or yield groups. Which revenue number to use. The permanent-report section where new tools add reports.
- Do not edit CHANGELOG.md or versions; release-please owns them.
- Commit: `docs: describe the pricing, yield and change-history tools`
