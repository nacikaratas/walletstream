import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { ConcurrencyError } from '../../src/domain/errors';
import { NewEvent } from '../../src/domain/events';
import { TestDb, startTestDb } from '../support/env';

const at = new Date('2026-03-01T10:00:00.000Z');
const opened = (): NewEvent => ({
  event: { type: 'WalletOpened', data: { ownerName: 'Ada', currency: 'TRY' } },
  occurredAt: at,
});
const deposited = (amount: number, commandId?: string): NewEvent => ({
  event: { type: 'MoneyDeposited', data: { amount, reference: null } },
  metadata: commandId ? { commandId } : {},
  occurredAt: at,
});

describe('PostgreSQL event store', () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await startTestDb();
  });
  afterAll(async () => {
    await t.stop();
  });

  it('appends, assigns versions and a global position, and loads in order', async () => {
    const id = randomUUID();
    const stored = await t.events.append([
      { streamId: id, expectedVersion: 0, events: [opened(), deposited(10)] },
    ]);
    expect(stored.map((e) => e.version)).toEqual([1, 2]);
    expect(stored[1]!.globalPosition).toBeGreaterThan(stored[0]!.globalPosition);
    const loaded = await t.events.load(id);
    expect(loaded.map((e) => e.type)).toEqual(['WalletOpened', 'MoneyDeposited']);
    expect(loaded[1]!.data).toEqual({ amount: 10, reference: null });
    expect((await t.events.load(id, 2)).map((e) => e.version)).toEqual([2]);
  });

  it('UNIQUE(stream_id, version): the second writer from the same version loses', async () => {
    const id = randomUUID();
    await t.events.append([{ streamId: id, expectedVersion: 0, events: [opened()] }]);
    await t.events.append([{ streamId: id, expectedVersion: 1, events: [deposited(1)] }]);
    await expect(
      t.events.append([{ streamId: id, expectedVersion: 1, events: [deposited(2)] }]),
    ).rejects.toBeInstanceOf(ConcurrencyError);
    expect(await t.events.load(id)).toHaveLength(2);
  });

  it('simultaneous appends from one version: exactly one wins', async () => {
    const id = randomUUID();
    await t.events.append([{ streamId: id, expectedVersion: 0, events: [opened()] }]);
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, () =>
        t.events.append([{ streamId: id, expectedVersion: 1, events: [deposited(1)] }]),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results.filter((r) => r.status === 'rejected')) {
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(ConcurrencyError);
    }
  });

  it('a multi-stream append is atomic: a conflict on one stream rolls back the other', async () => {
    const a = randomUUID();
    const b = randomUUID();
    await t.events.append([{ streamId: b, expectedVersion: 0, events: [opened()] }]);
    await expect(
      t.events.append([
        { streamId: a, expectedVersion: 0, events: [opened()] },
        { streamId: b, expectedVersion: 0, events: [opened()] }, // stale: b is already at 1
      ]),
    ).rejects.toBeInstanceOf(ConcurrencyError);
    expect(await t.events.load(a)).toHaveLength(0);
  });

  it('enforces one event per (stream, commandId) in the database', async () => {
    const id = randomUUID();
    await t.events.append([{ streamId: id, expectedVersion: 0, events: [opened()] }]);
    await t.events.append([{ streamId: id, expectedVersion: 1, events: [deposited(5, 'cmd-x')] }]);
    await expect(
      t.events.append([{ streamId: id, expectedVersion: 2, events: [deposited(5, 'cmd-x')] }]),
    ).rejects.toBeInstanceOf(ConcurrencyError);
    expect(await t.events.findByCommandId(id, 'cmd-x')).toHaveLength(1);
    expect(await t.events.findByCommandId(id, 'other')).toHaveLength(0);
  });

  describe('the log is append-only (trigger)', () => {
    it('rejects UPDATE', async () => {
      await expect(sql`UPDATE events SET data = '{}'::jsonb`.execute(t.db)).rejects.toThrow(
        /append-only/,
      );
    });
    it('rejects DELETE', async () => {
      await expect(sql`DELETE FROM events`.execute(t.db)).rejects.toThrow(/append-only/);
    });
    it('rejects TRUNCATE', async () => {
      await expect(sql`TRUNCATE events`.execute(t.db)).rejects.toThrow(/append-only/);
    });
  });

  it('CHECK constraints reject unknown event types and version 0', async () => {
    await expect(
      sql`INSERT INTO events (stream_id, version, type, data) VALUES (gen_random_uuid(), 1, 'Nope', '{}')`.execute(
        t.db,
      ),
    ).rejects.toThrow(/events_type_check/);
    await expect(
      sql`INSERT INTO events (stream_id, version, type, data) VALUES (gen_random_uuid(), 0, 'WalletOpened', '{}')`.execute(
        t.db,
      ),
    ).rejects.toThrow(/events_version_check/);
  });

  it('time-bounded and version-bounded loads', async () => {
    const id = randomUUID();
    const t1 = new Date('2026-03-01T10:00:00Z');
    const t2 = new Date('2026-03-01T11:00:00Z');
    await t.events.append([
      {
        streamId: id,
        expectedVersion: 0,
        events: [
          { ...opened(), occurredAt: t1 },
          { ...deposited(1), occurredAt: t2 },
        ],
      },
    ]);
    expect(await t.events.loadUntil(id, { at: t1 })).toHaveLength(1);
    expect(await t.events.loadUntil(id, { version: 2 })).toHaveLength(2);
    expect(await t.events.loadUntil(id, { at: new Date('2026-03-01T09:00:00Z') })).toHaveLength(0);
  });

  it('snapshot store returns the latest snapshot and ignores duplicates', async () => {
    const id = randomUUID();
    const state = (version: number, balance: number) => ({
      exists: true,
      id,
      ownerName: 'Ada',
      currency: 'TRY',
      balance,
      status: 'open' as const,
      version,
    });
    expect(await t.snapshots.latest(id)).toBeNull();
    await t.snapshots.save({ streamId: id, version: 10, state: state(10, 100) });
    await t.snapshots.save({ streamId: id, version: 20, state: state(20, 200) });
    await t.snapshots.save({ streamId: id, version: 20, state: state(20, 999) }); // duplicate: ignored
    expect(await t.snapshots.latest(id)).toEqual({
      streamId: id,
      version: 20,
      state: state(20, 200),
    });
  });
});
