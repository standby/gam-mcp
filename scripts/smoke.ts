import { createRestGamClient, withRetries } from '../src/gam-client-rest.js';
import { createGoogleAuth, createAuthFetch, resolveAuthSource } from '../src/auth.js';
import { resolveDateRange } from '../src/dates.js';
import { describeLineItemTool } from '../src/tools/describe_line_item.js';
import { describePricingRulesTool } from '../src/tools/describe_pricing_rules.js';
import { pricingRulePerformanceTool } from '../src/tools/pricing_rule_performance.js';
import { noopLogger } from '../src/log.js';
import type { GAMClient, NetworkInfo } from '../src/gam-client.js';
import { reportDefinition } from '../src/report-definition.js';

async function main(): Promise<void> {
  const networkCode = process.env.GAM_NETWORK_CODE;
  if (!networkCode) {
    process.stderr.write('Set GAM_NETWORK_CODE (and GAM_SERVICE_ACCOUNT_KEY_FILE, or rely on ADC).\n');
    process.exit(2);
  }
  // Same resolution the server uses, so the smoke test authenticates exactly
  // like a real session — key file, inline JSON, or ADC.
  const resolved = resolveAuthSource(process.env);
  if ('error' in resolved) {
    process.stderr.write(`${resolved.error.message} ${resolved.error.hint}\n`);
    process.exit(2);
  }
  const auth = createGoogleAuth(resolved.source);
  // Same retry wrapper the server installs (src/cli.ts), so the smoke run
  // absorbs 429s the way a real session does instead of dropping them.
  const fetchImpl = withRetries(createAuthFetch(auth));
  const client = createRestGamClient({ networkCode, fetchImpl });

  process.stderr.write('0. Reading the network identity...\n');
  const network = await client.getNetwork();
  process.stderr.write(`   time zone=${network.timeZone} currency=${network.currencyCode}\n`);
  const tz = process.env.GAM_TIMEZONE ?? network.timeZone;

  process.stderr.write('1. Listing 5 most recent orders...\n');
  const orders = await client.listEntities({ entity_type: 'order' });
  process.stderr.write(`   got ${orders.length} orders; first: ${JSON.stringify(orders[0])}\n`);

  process.stderr.write('2. Running tiny report (yesterday, top advertisers, impressions)...\n');
  await tinyReport(client, tz, network);

  process.stderr.write('3. By-id lookups (line_item / ad_unit / placement — these used to 400)...\n');
  await byIdLookups(client);

  process.stderr.write('4. describe_line_item on live line items...\n');
  await describeSome(client, tz, network);

  process.stderr.write('4b. Pricing rules: list, filter, and performance join...\n');
  await pricingRules(client, tz, network);

  // Opt-in: GAM_SMOKE_SCAN=<n> walks up to n line items looking for a negated
  // custom-targeting clause, the one branch a single line item rarely covers.
  const scan = Number(process.env.GAM_SMOKE_SCAN ?? 0);
  if (scan > 0) {
    process.stderr.write(`5. Scanning up to ${scan} line items for a negated clause...\n`);
    await scanForNegation(client, tz, network, scan);
  }

  process.stderr.write('SMOKE OK\n');
}

// Checks what unit tests cannot: that GAM parses the combined list filter,
// whether rule ids are numeric, and that the AdX metrics are accepted beside
// PRICING_RULE_ID. Counts and enums only — floors are never printed.
async function pricingRules(client: GAMClient, tz: string, network: NetworkInfo): Promise<void> {
  const ctx = {
    client,
    timezone: tz,
    logger: noopLogger(),
    networkCode: network.networkCode,
    reportTimeZone: network.timeZone,
    currencyCode: network.currencyCode,
  };
  const listed = await describePricingRulesTool.handler({ limit: 50 }, ctx) as Record<string, any>;
  if ('error' in listed && listed.error.code !== 'ENTITY_NOT_FOUND') {
    throw new Error(`describe_pricing_rules: ${JSON.stringify(listed.error)}`);
  }
  const rules: any[] = listed.pricing_rules ?? [];
  const types = [...new Set(rules.flatMap((r) => r.subrules.map((s: { type: string }) => s.type)))];
  process.stderr.write(
    `   rules=${rules.length} total=${listed.total_size ?? 0} numeric_ids=${rules.every((r) => /^\d+$/.test(r.id))}` +
    ` subrule_types=${types.join(',') || '-'} referenced=${listed.resolution?.referenced ?? 0}` +
    ` failed=${listed.resolution?.failed ?? 0}\n`,
  );
  // Page 2 through GAM's own token: no rule may repeat from page 1.
  if (listed.next_page_token) {
    const next = await describePricingRulesTool.handler({ limit: 50, page_token: listed.next_page_token }, ctx) as Record<string, any>;
    if ('error' in next) throw new Error(`describe_pricing_rules page 2: ${JSON.stringify(next.error)}`);
    const seen = new Set(rules.map((r) => r.id));
    const repeats = next.pricing_rules.filter((r: { id: string }) => seen.has(r.id)).length;
    process.stderr.write(`   page2 rules=${next.pricing_rules.length} repeats=${repeats} more=${next.truncated}\n`);
    if (repeats > 0) throw new Error(`page 2 repeated ${repeats} rule(s) from page 1`);
  }
  // Both clauses at once: proves GAM accepts `displayName:"x" AND status = Y`.
  const filtered = await describePricingRulesTool.handler({ query: 'a', status: 'ACTIVE', limit: 1 }, ctx) as Record<string, any>;
  if ('error' in filtered && filtered.error.code !== 'ENTITY_NOT_FOUND') {
    throw new Error(`describe_pricing_rules filter: ${JSON.stringify(filtered.error)}`);
  }
  process.stderr.write('   combined displayName+status filter accepted\n');
  const perf = await pricingRulePerformanceTool.handler(
    { date_range: { relative: 'last_7_days' }, near_floor_pct: 10, top_n: 500 }, ctx,
  ) as Record<string, any>;
  if ('error' in perf) throw new Error(`pricing_rule_performance: ${JSON.stringify(perf.error)}`);
  const flags = perf.rows.flatMap((r: { flags: string[] }) => r.flags);
  process.stderr.write(
    `   performance rows=${perf.total_row_count} ` +
    ['no_delivery', 'non_active_with_traffic', 'ecpm_near_floor', 'unattributed']
      .map((f) => `${f}=${flags.filter((x: string) => x === f).length}`).join(' ') + '\n',
  );
}

async function tinyReport(client: GAMClient, tz: string, network: NetworkInfo): Promise<void> {
  const range = resolveDateRange({ relative: 'yesterday' }, { timezone: tz, rule: 'historical' });
  if ('error' in range) throw new Error(`resolveDateRange: ${JSON.stringify(range.error)}`);
  const { report } = await client.defineReport(reportDefinition(
    { dimensions: ['ADVERTISER_ID', 'ADVERTISER_NAME'], metrics: ['IMPRESSIONS'] },
    range,
    network,
  ));
  const { operation } = await client.runReport(report);
  process.stderr.write(`   report: ${report} operation: ${operation}\n`);
  for (let attempts = 0; attempts < 60; attempts++) {
    const s = await client.pollOperation(operation);
    if (s.state === 'done') {
      const page = await client.fetchRows(s.result, { pageSize: 5 });
      process.stderr.write(`   done; rows on first page=${page.rows.length} total=${page.totalRowCount ?? 'n/a'}\n`);
      return;
    }
    if (s.state === 'failed') throw new Error(`report failed: ${s.reason}`);
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error('report timed out after 60 attempts');
}

async function byIdLookups(client: GAMClient): Promise<void> {
  for (const entity_type of ['line_item', 'ad_unit', 'placement'] as const) {
    const some = await client.listEntities({ entity_type, limit: 2 });
    if (some.length === 0) {
      process.stderr.write(`   ${entity_type}: none in this network, skipped\n`);
      continue;
    }
    const ids = some.map((e) => e.id);
    const byId = await client.listEntities({ entity_type, ids });
    if (byId.length !== ids.length) {
      throw new Error(`${entity_type}: by-id returned ${byId.length}/${ids.length}`);
    }
    process.stderr.write(`   ${entity_type}: ${byId.length}/${ids.length} resolved by id\n`);
  }
}

// Which line items to describe. Default is whatever the network lists first,
// which may well have no custom targeting — point the run at a known order or
// at explicit ids to exercise the clause flattener.
//   GAM_SMOKE_LINE_ITEM_IDS=111,222   describe exactly these
//   GAM_SMOKE_ORDER_ID=333            describe line items under this order
async function pickLineItemIds(client: GAMClient, networkCode: string): Promise<number[]> {
  const explicit = process.env.GAM_SMOKE_LINE_ITEM_IDS;
  if (explicit) {
    const ids = explicit.split(',').map((v) => Number(v.trim())).filter((n) => Number.isInteger(n) && n > 0);
    if (ids.length === 0) throw new Error(`GAM_SMOKE_LINE_ITEM_IDS has no valid ids: ${explicit}`);
    process.stderr.write(`   using ${ids.length} explicit line item id(s)\n`);
    return ids;
  }
  const orderId = process.env.GAM_SMOKE_ORDER_ID;
  if (orderId) {
    // Line items are a flat collection, not nested under orders, and
    // listEntities only filters on displayName. Measured 2026-08-14:
    // `filter=orderId=<n>` returns 400 "Field orderId is not supported for
    // filtering" — the same PARSE_ERROR_UNPARSABLE family as lineItemId. Try
    // the two remaining shapes and report which, if either, GAM accepts.
    const attempts: Array<[string, string]> = [
      ['filter on the order resource name',
        `lineItems?pageSize=10&filter=${encodeURIComponent(`order="networks/${networkCode}/orders/${orderId}"`)}`],
      ['nested orders/{id}/lineItems collection', `orders/${orderId}/lineItems?pageSize=10`],
    ];
    for (const [label, path] of attempts) {
      let page: Record<string, unknown> | null = null;
      try {
        page = await client.getResource(path);
      } catch (e) {
        process.stderr.write(`   ${label}: ${gamMessage(e)}\n`);
        continue;
      }
      if (!page) {
        process.stderr.write(`   ${label}: 404, collection does not exist\n`);
        continue;
      }
      const list = (page.lineItems as Array<Record<string, unknown>> | undefined) ?? [];
      const ids = list
        .map((li) => Number(li.lineItemId ?? String(li.name ?? '').split('/').pop()))
        .filter((n) => Number.isInteger(n) && n > 0);
      process.stderr.write(`   ${label}: OK, ${ids.length} line item(s)\n`);
      if (ids.length > 0) return ids;
    }
    throw new Error(
      `no way to list line items for order ${orderId} — GAM rejects every filter shape tried. ` +
      'Read the ids off the order in the GAM UI and pass GAM_SMOKE_LINE_ITEM_IDS=... instead.',
    );
  }
  return (await client.listEntities({ entity_type: 'line_item', limit: 10 })).map((e) => e.id);
}

async function describeSome(client: GAMClient, tz: string, network: NetworkInfo): Promise<void> {
  const ids = (await pickLineItemIds(client, network.networkCode)).slice(0, 10);
  if (ids.length === 0) {
    process.stderr.write('   no line items to describe, skipped\n');
    return;
  }
  const r = await describeLineItemTool.handler({ ids }, {
    client,
    timezone: tz,
    logger: noopLogger(),
    networkCode: network.networkCode,
    reportTimeZone: network.timeZone,
    currencyCode: network.currencyCode,
  }) as Record<string, any>;
  if ('error' in r) throw new Error(`describe_line_item: ${JSON.stringify(r.error)}`);

  const items: any[] = r.line_items;
  const clauses = items.flatMap((li) => li.custom_targeting);
  const withTargeting = items.filter((li) => li.custom_targeting.length > 0).length;
  // A label that is still a resource path means resolution missed it.
  const stillRaw = clauses
    .flatMap((c: { key: string; values: string[] }) => [c.key, ...c.values])
    .filter((v: string) => v.startsWith('networks/')).length;
  // Counts and enums only — no targeting values are printed, so a smoke log
  // is safe to paste anywhere.
  // Field names only, never values — these are schema, not publisher data.
  const unmapped = [...new Set(clauses.flatMap((c: { unrecognized_fields?: Record<string, unknown> }) =>
    Object.keys(c.unrecognized_fields ?? {})))];
  process.stderr.write(
    `   described=${items.length} with_custom_targeting=${withTargeting} clauses=${clauses.length}` +
    ` negated=${clauses.filter((c: { op: string }) => c.op === 'IS NONE OF').length}` +
    ` referenced=${r.resolution.referenced} resolved=${r.resolution.resolved}` +
    ` missing=${r.resolution.missing} failed=${r.resolution.failed} unresolved_labels=${stillRaw}` +
    (unmapped.length ? ` unmapped_literal_fields=${unmapped.join(',')}` : '') + '\n',
  );
  if (r.resolution.failed > 0) {
    throw new Error(
      `${r.resolution.failed} of ${r.resolution.referenced} targeting path(s) failed to fetch — ` +
      'labels are unknown, not absent',
    );
  }
  if (stillRaw > r.resolution.missing) {
    throw new Error(`${stillRaw} targeting label(s) stayed as raw resource paths`);
  }
  if (clauses.length === 0) {
    process.stderr.write(
      '   WARNING: none of these line items use custom targeting, so clause flattening was not exercised.\n' +
      '   Re-run against a network segment that has key-value targeting to cover it.\n',
    );
  }
}

// Describe line items in small batches until a negated clause turns up. Stops
// at the first hit: the point is to confirm the IS NONE OF branch against real
// data, not to inventory the network.
async function scanForNegation(client: GAMClient, tz: string, network: NetworkInfo, max: number): Promise<void> {
  const all = await client.listEntities({ entity_type: 'line_item', limit: max });
  let described = 0;
  let clausesSeen = 0;
  for (let i = 0; i < all.length; i += 25) {
    const batch = all.slice(i, i + 25).map((e) => e.id);
    const r = await describeLineItemTool.handler({ ids: batch }, {
      client,
      timezone: tz,
      logger: noopLogger(),
      networkCode: network.networkCode,
      reportTimeZone: network.timeZone,
      currencyCode: network.currencyCode,
    }) as Record<string, any>;
    if ('error' in r) throw new Error(`describe_line_item: ${JSON.stringify(r.error)}`);
    described += r.line_items.length;
    for (const li of r.line_items as any[]) {
      clausesSeen += li.custom_targeting.length;
      const negated = li.custom_targeting.filter((c: { op: string }) => c.op === 'IS NONE OF');
      const unmapped = [...new Set(li.custom_targeting.flatMap(
        (c: { unrecognized_fields?: Record<string, unknown> }) => Object.keys(c.unrecognized_fields ?? {})))];
      if (negated.length > 0) {
        process.stderr.write(
          `   line item ${li.id}: ${negated.length} negated clause(s) — IS NONE OF confirmed against live data\n`,
        );
        return;
      }
      if (unmapped.length > 0) {
        process.stderr.write(
          `   line item ${li.id}: unmapped literal field(s) ${unmapped.join(',')} — negation may live here\n`,
        );
        return;
      }
    }
    process.stderr.write(`   ${described}/${all.length} scanned, ${clausesSeen} clause(s), none negated yet\n`);
  }
  process.stderr.write(
    `   no negated clause in ${described} line item(s) (${clausesSeen} clauses). ` +
    'IS NONE OF stays unconfirmed; try a line item known to exclude a key-value.\n',
  );
}

function gamMessage(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  const body = raw.slice(raw.indexOf('{'));
  try {
    return `${raw.slice(0, raw.indexOf(':'))}: ${JSON.parse(body).error.message}`;
  } catch {
    return raw.split('\n')[0];
  }
}

main().catch((e) => { process.stderr.write(`smoke: ${e instanceof Error ? e.stack : String(e)}\n`); process.exit(1); });
