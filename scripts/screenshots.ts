/**
 * Produces docs/screenshots/* and docs/explain-*.txt from a running stack (docker compose up):
 * drives the public API to build a realistic history, then captures the Next.js console, Swagger and
 * SQL/evidence cards with Playwright. The EXPLAIN numbers come from a scratch database so the demo
 * data stays clean.
 */
import fs from 'node:fs';
import path from 'node:path';
import { chromium, Page } from 'playwright';
import { Client } from 'pg';
import { migrateUp } from '../src/infrastructure/db/migrate';

const API = process.env.API_URL ?? 'http://localhost:3000';
const WEB = process.env.WEB_URL ?? 'http://localhost:3001';
const ADMIN_URL =
  process.env.ADMIN_URL ?? 'postgres://walletstream:walletstream@localhost:5432/postgres';
const SCRATCH = 'walletstream_scratch';
const OUT = path.resolve(__dirname, '../docs/screenshots');
const DOCS = path.resolve(__dirname, '../docs');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

async function call<T = unknown>(method: string, p: string, body?: unknown) {
  const res = await fetch(`${API}${p}`, {
    method,
    headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
}
const open = async (ownerName: string, currency: string) =>
  (await call<{ walletId: string }>('POST', '/wallets', { ownerName, currency })).body.walletId;
const deposit = (id: string, amount: number, reference?: string) =>
  call('POST', `/wallets/${id}/deposit`, { amount, reference });
const withdraw = (id: string, amount: number, reference?: string) =>
  call('POST', `/wallets/${id}/withdraw`, { amount, reference });
const transfer = (from: string, to: string, amount: number, reference?: string) =>
  call('POST', '/transfers', { fromWalletId: from, toWalletId: to, amount, reference });

function card(title: string, subtitle: string, body: string, width = 1180): string {
  return `<html><body style="margin:0;background:#0d1117;font-family:ui-monospace,Consolas,monospace;color:#c9d1d9">
  <div style="padding:20px 26px;width:${width}px">
    <div style="font:600 18px system-ui;color:#58a6ff">${esc(title)}</div>
    <div style="font:13px system-ui;color:#8b949e;margin:4px 0 14px">${esc(subtitle)}</div>
    <pre style="margin:0;font-size:13px;line-height:1.5;white-space:pre-wrap">${body}</pre></div></body></html>`;
}

async function renderCard(page: Page, file: string, html: string): Promise<void> {
  await page.setContent(html);
  await page.screenshot({ path: path.join(OUT, file), fullPage: true });
  console.log('wrote', file);
}

async function waitFor(probe: () => Promise<boolean>, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await probe()) return;
    await sleep(300);
  }
  throw new Error('waitFor timed out');
}

async function explain(c: Client, sql: string, params: unknown[] = []): Promise<string> {
  const rows = (await c.query(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)\n${sql}`, params)).rows;
  return rows.map((r) => r['QUERY PLAN'] as string).join('\n');
}

async function main(): Promise<void> {
  fs.mkdirSync(OUT, { recursive: true });

  // ---- a realistic history
  const ada = await open('Ada Lovelace', 'EUR');
  const bob = await open('Bob Babbage', 'EUR');
  const cem = await open('Cem Turing', 'EUR');
  const dina = await open('Dina Hopper', 'TRY');
  await deposit(ada, 250_000, 'salary');
  await deposit(bob, 80_000);
  await deposit(cem, 15_000);
  await deposit(dina, 900_000);
  await withdraw(ada, 12_000, 'groceries');
  await transfer(ada, bob, 40_000, 'rent');
  await deposit(ada, 5_500, 'refund');
  await transfer(bob, cem, 22_500, 'dinner split');
  await withdraw(ada, 3_200, 'train');
  await call('POST', `/wallets/${cem}/freeze`, { reason: 'manual review' });
  await call('POST', `/wallets/${cem}/unfreeze`);
  await transfer(cem, ada, 7_000, 'loan back');
  await withdraw(ada, 18_000, 'electronics');
  await deposit(ada, 60_000, 'bonus');
  await withdraw(ada, 9_900);
  await waitFor(
    async () => (await call<{ lag: number }>('GET', '/admin/projections')).body.lag === 0,
  );

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1480, height: 900 } });

  // ---- 1. console overview
  await page.goto(WEB);
  await page.waitForSelector('text=Ada Lovelace');
  await page.click('tr:has-text("Ada Lovelace")');
  await page.waitForSelector('text=Transaction history');
  await sleep(1800);
  await page.screenshot({ path: path.join(OUT, '01-console-overview.png') });

  // ---- 2. time travel: drag the slider back in time
  const events = (await call<{ version: number }[]>('GET', `/wallets/${ada}/events`)).body;
  const target = Math.max(2, Math.floor(events.length / 2));
  const slider = page.locator('input[type=range]');
  await slider.focus();
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowLeft', { delay: 0 });
  for (let i = events.length - 1; i > target; i--) await page.keyboard.press('ArrowLeft');
  await sleep(1500);
  await page.screenshot({ path: path.join(OUT, '02-time-travel.png') });

  // ---- 3. concurrency: 40 parallel withdrawals racing for one balance
  const racer = await open('Race Condition', 'EUR');
  await deposit(racer, 20_000, 'seed'); // 200.00
  const results = await Promise.all(Array.from({ length: 40 }, () => withdraw(racer, 1_000)));
  const counts = new Map<string, number>();
  for (const r of results) {
    const k =
      r.status === 200
        ? '200 withdrawn'
        : `${r.status} ${(r.body as { error: { code: string } }).error.code}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const raceEvents = (
    await call<{ version: number; type: string }[]>('GET', `/wallets/${racer}/events`)
  ).body;
  const final = (await call<{ balance: number }>('GET', `/wallets/${racer}?consistent=true`)).body;
  const contiguous = raceEvents.every((e, i) => e.version === i + 1);
  const p2 = await browser.newPage({ viewport: { width: 1240, height: 400 } });
  await renderCard(
    p2,
    '03-concurrent-withdrawals.png',
    card(
      '40 parallel withdrawals of 10.00 from a 200.00 wallet',
      'Optimistic concurrency: losers of UNIQUE(stream_id, version) reload, re-decide and retry. The balance can never go negative.',
      [...counts.entries()].map(([k, n]) => `  ${String(n).padStart(2)} x ${k}`).join('\n') +
        `\n\n  final balance (event store):  ${final.balance / 100} EUR` +
        `\n  events in stream:             ${raceEvents.length}   versions contiguous 1..${raceEvents.length}: ${contiguous}` +
        `\n  MoneyWithdrawn events:        ${raceEvents.filter((e) => e.type === 'MoneyWithdrawn').length}`,
    ),
  );

  // ---- 4. replay: rebuild the read model from event #1
  await waitFor(
    async () => (await call<{ lag: number }>('GET', '/admin/projections')).body.lag === 0,
  );
  const before = (await call<{ balance: number }[]>('GET', '/wallets?limit=100')).body;
  const sum = (rows: { balance: number }[]) => rows.reduce((s, r) => s + r.balance, 0);
  const rebuild = (
    await call<{ eventsReplayed: number; durationMs: number }>('POST', '/admin/projections/rebuild')
  ).body;
  const after = (await call<{ balance: number }[]>('GET', '/wallets?limit=100')).body;
  const status = (await call<Record<string, number>>('GET', '/admin/projections')).body;
  await renderCard(
    p2,
    '04-projection-replay.png',
    card(
      'Event replay: drop the read model, rebuild it from event #1',
      'POST /admin/projections/rebuild truncates wallet_balances + wallet_transactions and re-applies the whole log in one transaction.',
      `<span style="color:#7ee787">-- before</span>\n  wallets: ${before.length}   total balance: ${sum(before) / 100}\n\n` +
        `<span style="color:#7ee787">-- POST /admin/projections/rebuild</span>\n  eventsReplayed: ${rebuild.eventsReplayed}   durationMs: ${rebuild.durationMs}\n\n` +
        `<span style="color:#7ee787">-- after</span>\n  wallets: ${after.length}   total balance: ${sum(after) / 100}   identical: ${JSON.stringify(before) === JSON.stringify(after)}\n\n` +
        `<span style="color:#7ee787">-- GET /admin/projections</span>\n  ${JSON.stringify(status)}`,
    ),
  );

  // ---- 5. Swagger
  await page.goto(`${API}/docs`);
  await page.waitForSelector('.swagger-ui .opblock-tag');
  await page.screenshot({ path: path.join(OUT, '05-swagger-ui.png') });

  // ---- 6. EXPLAIN on a scratch database with ~500k events
  console.log('Building scratch database...');
  const admin = new Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${SCRATCH}`);
  await admin.query(`CREATE DATABASE ${SCRATCH}`);
  const scratchUrl = ADMIN_URL.replace(/\/[^/]*$/, `/${SCRATCH}`);
  await migrateUp(scratchUrl);
  const pg = new Client({ connectionString: scratchUrl });
  await pg.connect();
  await pg.query(`INSERT INTO events (stream_id, version, type, data, occurred_at)
                  SELECT '11111111-1111-4111-8111-111111111111', g, 'MoneyDeposited',
                         '{"amount":100,"reference":null}', now() - (200000 - g) * interval '1 second'
                    FROM generate_series(1, 100000) g`);
  await pg.query(`INSERT INTO events (stream_id, version, type, data, occurred_at)
                  SELECT ('00000000-0000-4000-8000-' || lpad(s::text, 12, '0'))::uuid, v, 'MoneyDeposited',
                         '{"amount":100,"reference":null}', now()
                    FROM generate_series(1, 4000) s, generate_series(1, 100) v`);
  await pg.query(`INSERT INTO events (stream_id, version, type, data, metadata)
                  VALUES ('22222222-2222-4222-8222-222222222222', 1, 'MoneyDeposited', '{"amount":1,"reference":null}', '{"commandId":"cmd-42"}')`);
  await pg.query(`INSERT INTO snapshots (stream_id, version, state)
                  VALUES ('11111111-1111-4111-8111-111111111111', 99990,
                          '{"exists":true,"id":"11111111-1111-4111-8111-111111111111","ownerName":"Hot","currency":"EUR","balance":9999000,"status":"open","version":99990}')`);
  await pg.query('ANALYZE events');
  await pg.query('ANALYZE snapshots');
  const hot = '11111111-1111-4111-8111-111111111111';
  const total = (await pg.query('SELECT count(*)::int AS n FROM events')).rows[0].n as number;
  const sizes = (
    await pg.query(`SELECT pg_size_pretty(pg_relation_size('events')) AS tbl,
                           pg_size_pretty(pg_relation_size('events_stream_version_uq')) AS uq,
                           pg_size_pretty(pg_relation_size('events_tx_order_idx')) AS tx,
                           pg_size_pretty(pg_relation_size('events_command_uq')) AS cmd`)
  ).rows[0];
  const cp = (await pg.query(`SELECT tx_id::text AS tx_id FROM events LIMIT 1`)).rows[0]
    .tx_id as string;

  const full = await explain(
    pg,
    `SELECT * FROM events WHERE stream_id = $1 AND version >= 1 ORDER BY version`,
    [hot],
  );
  const tail = await explain(
    pg,
    `SELECT * FROM events WHERE stream_id = $1 AND version >= 99991 ORDER BY version`,
    [hot],
  );
  const snap = await explain(
    pg,
    `SELECT * FROM snapshots WHERE stream_id = $1 ORDER BY version DESC LIMIT 1`,
    [hot],
  );
  const batch = await explain(
    pg,
    `SELECT global_position, stream_id, version, type FROM events
      WHERE (tx_id, global_position) > ($1::text::xid8, 400000::bigint)
        AND tx_id < pg_snapshot_xmin(pg_current_snapshot())
      ORDER BY tx_id, global_position LIMIT 500`,
    [cp],
  );
  const cmdq = await explain(
    pg,
    `SELECT * FROM events WHERE stream_id = $1 AND metadata->>'commandId' = $2`,
    ['22222222-2222-4222-8222-222222222222', 'cmd-42'],
  );
  const text = `-- scratch DB: ${total} events (one hot stream of 100000 + 4000 streams x 100)
-- sizes: table ${sizes.tbl}, UNIQUE(stream_id,version) ${sizes.uq}, (tx_id,global_position) ${sizes.tx}, partial command index ${sizes.cmd}

-- 1. aggregate load WITHOUT a snapshot: replay all 100000 events of the hot stream
${full}

-- 2. aggregate load WITH a snapshot at v99990: read only the tail
${tail}

-- 3. ...plus the snapshot lookup itself
${snap}

-- 4. projector batch: next 500 events after the checkpoint, safe positions only
${batch}

-- 5. idempotency probe: has this command already been applied?
${cmdq}
`;
  fs.writeFileSync(path.join(DOCS, 'explain-event-store.txt'), text);
  const ms = (plan: string) => /Execution Time: ([\d.]+) ms/.exec(plan)?.[1] ?? '?';
  await renderCard(
    p2,
    '06-explain-snapshot-vs-replay.png',
    card(
      'Snapshots: loading an aggregate with 100,000 events',
      `${total} events in the log. Same wallet, same state, very different cost.`,
      `<span style="color:#7ee787">full replay   : ${ms(full)} ms</span>   (100000 rows through UNIQUE(stream_id, version))\n` +
        `<span style="color:#7ee787">snapshot + tail: ${ms(tail)} ms + ${ms(snap)} ms</span>   (10 rows + the latest snapshot row)\n\n` +
        `${esc(full.split('\n').slice(0, 3).join('\n'))}\n  ...\n\n${esc(tail)}\n\n${esc(snap)}`,
    ),
  );
  await renderCard(
    p2,
    '07-explain-projector-and-idempotency.png',
    card(
      'Projector batch + command-id probe',
      `Both are index range scans: (tx_id, global_position) ${sizes.tx}, partial unique index ${sizes.cmd}.`,
      `<span style="color:#79c0ff">-- projector: next 500 safe events</span>\n${esc(batch)}\n\n<span style="color:#79c0ff">-- idempotency probe</span>\n${esc(cmdq)}`,
    ),
  );
  await pg.end();
  await admin.query(`DROP DATABASE ${SCRATCH}`);
  await admin.end();
  await browser.close();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
