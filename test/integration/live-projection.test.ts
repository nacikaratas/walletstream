import { sql } from 'kysely';
import { TestDb, startTestDb, waitFor } from '../support/env';

describe('live projector under write contention', () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await startTestDb({ MAX_COMMAND_RETRIES: '200' });
  });
  afterAll(async () => {
    await t.stop();
  });

  it('read model equals the aggregate while 40 writers race and the projector runs concurrently', async () => {
    t.projector.start();
    const { walletId } = await t.wallets.openWallet('Race', 'EUR');
    await t.wallets.deposit(walletId, 20_000, null);
    await Promise.allSettled(
      Array.from({ length: 40 }, () => t.wallets.withdraw(walletId, 1_000, null)),
    );
    await waitFor(async () => (await t.projector.status()).lag === 0, 20_000);
    const state = await t.wallets.getState(walletId);
    const view = await t.readModel.getWallet(walletId);
    const rows =
      await sql`SELECT position, amount, balance_after FROM wallet_transactions WHERE wallet_id = ${walletId} ORDER BY position`.execute(
        t.db,
      );
    expect(view?.balance).toBe(state.balance);
    // running balance must be exactly previous - amount, in position order
    let running = 0;
    for (const r of rows.rows as { amount: number; balance_after: number; position: number }[]) {
      running += r.amount === 20_000 ? 20_000 : -r.amount;
      expect({ position: r.position, balance: r.balance_after }).toEqual({
        position: r.position,
        balance: running,
      });
    }
  });
});
