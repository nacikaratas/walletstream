import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { Client } from 'pg';
import { TestDb, startTestDb, waitFor } from '../support/env';

async function createWorkload(t: TestDb): Promise<string[]> {
  const ids: string[] = [];
  for (const [owner, currency] of [
    ['Ada', 'TRY'],
    ['Bob', 'TRY'],
    ['Cem', 'TRY'],
    ['Dan', 'EUR'],
  ] as const) {
    ids.push((await t.wallets.openWallet(owner, currency)).walletId);
  }
  const [a, b, c, d] = ids as [string, string, string, string];
  await t.wallets.deposit(a, 5_000, 'salary');
  await t.wallets.deposit(b, 1_000, null);
  await t.wallets.deposit(d, 300, null);
  await t.wallets.transfer(a, b, 1_250, 'rent');
  await t.wallets.transfer(b, c, 400, null);
  await t.wallets.withdraw(a, 100, 'atm');
  await t.wallets.freeze(c, 'review');
  await t.wallets.unfreeze(c);
  await t.wallets.withdraw(d, 300, null);
  await t.wallets.close(d);
  return ids;
}

describe('CQRS projection', () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await startTestDb();
  });
  afterAll(async () => {
    await t.stop();
  });

  it('the read model converges to exactly the state of every aggregate', async () => {
    const ids = await createWorkload(t);
    await t.projector.drain();
    for (const id of ids) {
      const state = await t.wallets.getState(id);
      const view = await t.readModel.getWallet(id);
      expect(view).toMatchObject({
        walletId: id,
        ownerName: state.ownerName,
        currency: state.currency,
        balance: state.balance,
        status: state.status,
        version: state.version,
      });
    }
    const status = await t.projector.status();
    expect(status.lag).toBe(0);
    expect(status.eventsApplied).toBeGreaterThan(0);
  });

  it('transaction history carries running balances and counterparties', async () => {
    const ids = await createWorkload(t);
    await t.projector.drain();
    const a = ids[0]!;
    const history = await t.readModel.transactions(a, 50);
    // newest first: atm withdrawal, rent transfer out, salary deposit
    expect(history.map((h) => h.type)).toEqual(['withdrawal', 'transfer_out', 'deposit']);
    expect(history.map((h) => h.balanceAfter)).toEqual([3_650, 3_750, 5_000]);
    expect(history[1]!.counterpartyWalletId).toBe(ids[1]);
    expect(history[1]!.reference).toBe('rent');
  });

  it('rebuilding from event #1 reproduces the identical read model', async () => {
    await createWorkload(t);
    await t.projector.drain();
    const snapshotOf = async () => ({
      balances: (await sql`SELECT * FROM wallet_balances ORDER BY wallet_id`.execute(t.db)).rows,
      txs: (await sql`SELECT * FROM wallet_transactions ORDER BY position`.execute(t.db)).rows,
    });
    const before = await snapshotOf();
    expect(before.txs.length).toBeGreaterThan(10);

    const result = await t.projector.rebuild();
    expect(result.eventsReplayed).toBe((await t.projector.status()).eventsApplied);
    expect(await snapshotOf()).toEqual(before);

    // and it keeps working incrementally afterwards
    const { walletId } = await t.wallets.openWallet('Eve', 'TRY');
    await t.wallets.deposit(walletId, 77, null);
    await t.projector.drain();
    expect((await t.readModel.getWallet(walletId))?.balance).toBe(77);
  });

  it('a wiped read model is rebuilt from the log alone', async () => {
    await createWorkload(t);
    await t.projector.drain();
    await sql`TRUNCATE wallet_transactions, wallet_balances`.execute(t.db);
    expect(await t.readModel.listWallets(100)).toHaveLength(0);
    await t.projector.rebuild();
    expect((await t.readModel.listWallets(100)).length).toBeGreaterThan(0);
  });

  it('LISTEN/NOTIFY wakes the projector: commands show up in the read model without polling', async () => {
    // poll fallback far in the future, so only NOTIFY can explain the update
    const live = await startTestDb({ PROJECTOR_POLL_INTERVAL_MS: '600000' });
    try {
      live.projector.start();
      await new Promise((r) => setTimeout(r, 300)); // listener connected
      const { walletId } = await live.wallets.openWallet('Ada', 'TRY');
      await live.wallets.deposit(walletId, 250, null);
      const view = await waitFor(async () => {
        const v = await live.readModel.getWallet(walletId);
        return v && v.balance === 250 ? v : null;
      }, 5_000);
      expect(view.version).toBe(2);
      expect((await live.projector.status()).lag).toBe(0);
    } finally {
      await live.stop();
    }
  });

  describe('ordering safety (ADR 0002)', () => {
    it('does not skip an event whose transaction commits after a later position', async () => {
      const slow = new Client({ connectionString: t.url });
      await slow.connect();
      const slowStream = randomUUID();
      try {
        // 1. a writer takes the LOWER position but has not committed yet
        await slow.query('BEGIN');
        await slow.query(
          `INSERT INTO events (stream_id, version, type, data)
           VALUES ($1, 1, 'WalletOpened', '{"ownerName":"Slow","currency":"TRY"}')`,
          [slowStream],
        );
        // 2. a later writer commits first, with a HIGHER position
        const { walletId: fast } = await t.wallets.openWallet('Fast', 'TRY');
        const slowPos = (
          await slow.query(`SELECT global_position FROM events WHERE stream_id = $1`, [slowStream])
        ).rows[0].global_position as number;
        const fastPos = (await t.events.load(fast))[0]!.globalPosition;
        expect(Number(slowPos)).toBeLessThan(fastPos);

        // 3. the projector must NOT consume past the in-flight transaction...
        const before = (await t.projector.status()).eventsApplied;
        await t.projector.drain();
        expect((await t.projector.status()).eventsApplied).toBe(before);
        expect(await t.readModel.getWallet(fast)).toBeNull();

        // 4. ...and once the slow writer commits, BOTH events are applied, nothing is lost
        await slow.query('COMMIT');
        await t.projector.drain();
        expect(await t.readModel.getWallet(fast)).not.toBeNull();
        expect((await t.readModel.getWallet(slowStream))?.ownerName).toBe('Slow');
      } finally {
        await slow.end();
      }
    });

    it('two projector instances never apply the same event twice', async () => {
      await createWorkload(t);
      await Promise.all([t.projector.drain(), t.projector.drain(), t.projector.drain()]);
      const status = await t.projector.status();
      expect(status.lag).toBe(0);
      const applied = await sql<{
        n: number;
      }>`SELECT count(*)::int AS n FROM wallet_transactions`.execute(t.db);
      const moneyEvents = await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM events
         WHERE type IN ('MoneyDeposited','MoneyWithdrawn','TransferSent','TransferReceived')`.execute(
        t.db,
      );
      expect(applied.rows[0]!.n).toBe(moneyEvents.rows[0]!.n);
    });
  });
});
