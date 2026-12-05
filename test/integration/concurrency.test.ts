import { DomainError } from '../../src/domain/errors';
import { TestDb, startTestDb } from '../support/env';

describe('concurrency on a real PostgreSQL event store', () => {
  let t: TestDb;
  beforeAll(async () => {
    // Heavy contention on one aggregate: every lost race costs one retry, so allow plenty.
    t = await startTestDb({ MAX_COMMAND_RETRIES: '200', SNAPSHOT_EVERY: '25' });
  });
  afterAll(async () => {
    await t.stop();
  });

  it('50 concurrent deposits to ONE wallet are all applied exactly once, versions stay contiguous', async () => {
    const { walletId } = await t.wallets.openWallet('Ada', 'TRY');
    await Promise.all(
      Array.from({ length: 50 }, (_, i) => t.wallets.deposit(walletId, 10, `d${i}`)),
    );
    const state = await t.wallets.getState(walletId);
    expect(state.balance).toBe(500);
    expect(state.version).toBe(51);
    const events = await t.events.load(walletId);
    expect(events.map((e) => e.version)).toEqual(Array.from({ length: 51 }, (_, i) => i + 1));
  });

  it('100 concurrent withdrawals of 10 from a balance of 500: exactly 50 succeed, never overdrawn', async () => {
    const { walletId } = await t.wallets.openWallet('Ada', 'TRY');
    await t.wallets.deposit(walletId, 500, null);
    const results = await Promise.allSettled(
      Array.from({ length: 100 }, () => t.wallets.withdraw(walletId, 10, null)),
    );
    const ok = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(ok).toHaveLength(50);
    expect(rejected).toHaveLength(50);
    for (const r of rejected) {
      expect((r.reason as DomainError).code).toBe('INSUFFICIENT_FUNDS');
    }
    expect((await t.wallets.getState(walletId)).balance).toBe(0);
  });

  it('opposite-direction transfers between two wallets: no deadlock, money is conserved', async () => {
    const a = (await t.wallets.openWallet('Ada', 'TRY')).walletId;
    const b = (await t.wallets.openWallet('Bob', 'TRY')).walletId;
    await t.wallets.deposit(a, 10_000, null);
    await t.wallets.deposit(b, 10_000, null);
    await Promise.all(
      Array.from({ length: 60 }, (_, i) =>
        i % 2 === 0 ? t.wallets.transfer(a, b, 7, null) : t.wallets.transfer(b, a, 3, null),
      ),
    );
    const [sa, sb] = await Promise.all([t.wallets.getState(a), t.wallets.getState(b)]);
    expect(sa.balance + sb.balance).toBe(20_000);
    expect(sa.balance).toBe(10_000 - 30 * 7 + 30 * 3);
    expect(sb.balance).toBe(10_000 + 30 * 7 - 30 * 3);
  });

  it('a duplicate command fired 20 times in parallel is applied once', async () => {
    const { walletId } = await t.wallets.openWallet('Ada', 'TRY');
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        t.wallets.deposit(walletId, 100, null, { commandId: 'same-command' }),
      ),
    );
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect((await t.wallets.getState(walletId)).balance).toBe(100);
  });

  it('snapshots are written along the way and loading through them equals a full replay', async () => {
    const { walletId } = await t.wallets.openWallet('Ada', 'TRY');
    for (let i = 1; i <= 60; i++) await t.wallets.deposit(walletId, i, null);
    const snapshot = await t.snapshots.latest(walletId);
    expect(snapshot?.version).toBe(50); // every 25 events: v25, v50
    const viaSnapshot = await t.wallets.getState(walletId);
    const viaFullReplay = await t.wallets.getStateAt(walletId, { version: 61 });
    expect(viaSnapshot).toEqual(viaFullReplay);
    expect(viaSnapshot.balance).toBe((60 * 61) / 2);
  });
});
