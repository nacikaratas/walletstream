import { WalletService, idFromCommand } from '../../src/application/wallet-service';
import { ConcurrencyError, DomainError } from '../../src/domain/errors';
import {
  FakeClock,
  InMemoryEventStore,
  InMemorySnapshotStore,
  SequentialIds,
} from '../support/memory';

function setup(options = { snapshotEvery: 5, maxRetries: 3 }) {
  const store = new InMemoryEventStore();
  const snapshots = new InMemorySnapshotStore();
  const clock = new FakeClock();
  const service = new WalletService(store, snapshots, clock, new SequentialIds(), options);
  return { store, snapshots, clock, service };
}

describe('WalletService (command side)', () => {
  it('opens a wallet and returns the new version and balance', async () => {
    const { service, store } = setup();
    const r = await service.openWallet('Ada', 'TRY');
    expect(r).toMatchObject({
      version: 1,
      balance: 0,
      status: 'open',
      eventsAppended: 1,
      replayed: false,
    });
    expect(store.log).toHaveLength(1);
  });

  it('deposits, withdraws and refuses to overdraw', async () => {
    const { service } = setup();
    const { walletId } = await service.openWallet('Ada', 'TRY');
    await service.deposit(walletId, 1_000, null);
    const r = await service.withdraw(walletId, 300, 'atm');
    expect(r.balance).toBe(700);
    await expect(service.withdraw(walletId, 701, null)).rejects.toMatchObject({
      code: 'INSUFFICIENT_FUNDS',
    });
  });

  it('re-decides after losing an optimistic-concurrency race', async () => {
    const { service, store } = setup();
    const { walletId } = await service.openWallet('Ada', 'TRY');
    store.forcedConflicts = 2;
    const before = store.appendCalls;
    const r = await service.deposit(walletId, 10, null);
    expect(r.balance).toBe(10);
    expect(store.appendCalls - before).toBe(3); // 2 conflicts + 1 success
  });

  it('gives up with CONCURRENCY_CONFLICT after maxRetries', async () => {
    const { service, store } = setup();
    const { walletId } = await service.openWallet('Ada', 'TRY');
    store.forcedConflicts = 99;
    const error = await service.deposit(walletId, 10, null).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConcurrencyError);
    expect((error as DomainError).code).toBe('CONCURRENCY_CONFLICT');
  });

  it('is idempotent per commandId: the same command never writes twice', async () => {
    const { service, store } = setup();
    const { walletId } = await service.openWallet('Ada', 'TRY');
    const first = await service.deposit(walletId, 100, null, { commandId: 'cmd-1' });
    const again = await service.deposit(walletId, 100, null, { commandId: 'cmd-1' });
    expect(first.replayed).toBe(false);
    expect(again).toMatchObject({ replayed: true, balance: 100, eventsAppended: 0 });
    expect(store.log.filter((e) => e.type === 'MoneyDeposited')).toHaveLength(1);
  });

  it('a retried openWallet with the same commandId addresses the same stream', async () => {
    const { service, store } = setup();
    const a = await service.openWallet('Ada', 'TRY', { commandId: 'open-1' });
    const b = await service.openWallet('Ada', 'TRY', { commandId: 'open-1' });
    expect(b.walletId).toBe(a.walletId);
    expect(b.replayed).toBe(true);
    expect(store.log).toHaveLength(1);
    expect(idFromCommand('open-1')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('writes a snapshot each time a stream crosses a multiple of snapshotEvery', async () => {
    const { service, snapshots } = setup({ snapshotEvery: 5, maxRetries: 3 });
    const { walletId } = await service.openWallet('Ada', 'TRY'); // v1
    for (let i = 0; i < 11; i++) await service.deposit(walletId, 10, null); // v2..v12
    expect(snapshots.saved.map((s) => s.version)).toEqual([5, 10]);
  });

  it('state loaded from snapshot + tail equals state from the full log', async () => {
    const { service, store, snapshots } = setup({ snapshotEvery: 4, maxRetries: 3 });
    const { walletId } = await service.openWallet('Ada', 'TRY');
    for (let i = 1; i <= 9; i++) await service.deposit(walletId, i, null);
    expect(snapshots.saved.length).toBeGreaterThan(0);
    const viaSnapshot = await service.getState(walletId);
    const viaFullReplay = await service.getStateAt(walletId, { version: store.log.length });
    expect(viaSnapshot).toEqual(viaFullReplay);
    expect(viaSnapshot.balance).toBe(45);
  });

  it('transfers atomically across two streams and is idempotent', async () => {
    const { service, store } = setup();
    const a = (await service.openWallet('Ada', 'TRY')).walletId;
    const b = (await service.openWallet('Bob', 'TRY')).walletId;
    await service.deposit(a, 1_000, null);
    const t = await service.transfer(a, b, 400, 'rent', { commandId: 'tr-1' });
    expect(t.from.balance).toBe(600);
    expect(t.to.balance).toBe(400);
    const again = await service.transfer(a, b, 400, 'rent', { commandId: 'tr-1' });
    expect(again.from.replayed).toBe(true);
    expect((await service.getState(a)).balance).toBe(600);
    expect(store.log.filter((e) => e.type === 'TransferSent')).toHaveLength(1);
  });

  it('a failing transfer leaves both streams untouched', async () => {
    const { service, store } = setup();
    const a = (await service.openWallet('Ada', 'TRY')).walletId;
    const b = (await service.openWallet('Bob', 'TRY')).walletId;
    const before = store.log.length;
    await expect(service.transfer(a, b, 1, null)).rejects.toMatchObject({
      code: 'INSUFFICIENT_FUNDS',
    });
    expect(store.log).toHaveLength(before);
  });

  describe('time travel', () => {
    it('returns the wallet as of a version or a timestamp', async () => {
      const { service, clock } = setup();
      const { walletId } = await service.openWallet('Ada', 'TRY');
      clock.advance(60_000);
      const t1 = clock.now();
      await service.deposit(walletId, 500, null);
      clock.advance(60_000);
      const t2 = clock.now();
      await service.withdraw(walletId, 200, null);
      clock.advance(60_000);

      expect((await service.getStateAt(walletId, { at: t1 })).balance).toBe(500);
      expect((await service.getStateAt(walletId, { at: t2 })).balance).toBe(300);
      expect((await service.getStateAt(walletId, { version: 1 })).balance).toBe(0);
      expect((await service.getState(walletId)).balance).toBe(300);
    });

    it('reports NOT_FOUND before the wallet existed', async () => {
      const { service, clock } = setup();
      const before = clock.now();
      clock.advance(1_000);
      const { walletId } = await service.openWallet('Ada', 'TRY');
      await expect(service.getStateAt(walletId, { at: before })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    });
  });
});
