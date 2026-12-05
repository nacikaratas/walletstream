import { randomUUID } from 'node:crypto';
import {
  AppendRequest,
  Clock,
  EventStore,
  IdGenerator,
  Snapshot,
  SnapshotStore,
} from '../../src/application/ports';
import { ConcurrencyError } from '../../src/domain/errors';
import { StoredEvent } from '../../src/domain/events';

/** In-memory EventStore with the same optimistic-concurrency contract as the PostgreSQL one. */
export class InMemoryEventStore implements EventStore {
  readonly log: StoredEvent[] = [];
  /** Test hook: number of upcoming appends that must fail as if another writer had won. */
  forcedConflicts = 0;
  appendCalls = 0;

  async load(streamId: string, fromVersion = 1): Promise<StoredEvent[]> {
    return this.log.filter((e) => e.streamId === streamId && e.version >= fromVersion);
  }

  async loadUntil(
    streamId: string,
    limit: { version?: number; at?: Date },
  ): Promise<StoredEvent[]> {
    return this.log.filter(
      (e) =>
        e.streamId === streamId &&
        (limit.version === undefined || e.version <= limit.version) &&
        (limit.at === undefined || e.occurredAt.getTime() <= limit.at.getTime()),
    );
  }

  async findByCommandId(streamId: string, commandId: string): Promise<StoredEvent[]> {
    return this.log.filter((e) => e.streamId === streamId && e.metadata.commandId === commandId);
  }

  async append(requests: AppendRequest[]): Promise<StoredEvent[]> {
    this.appendCalls++;
    if (this.forcedConflicts > 0) {
      this.forcedConflicts--;
      const r = requests[0];
      throw new ConcurrencyError(r?.streamId ?? '', r?.expectedVersion ?? 0);
    }
    for (const r of requests) {
      const current = this.log.filter((e) => e.streamId === r.streamId).length;
      if (current !== r.expectedVersion) throw new ConcurrencyError(r.streamId, r.expectedVersion);
    }
    const stored: StoredEvent[] = [];
    for (const r of requests) {
      r.events.forEach((ne, i) => {
        stored.push({
          globalPosition: this.log.length + stored.length + 1,
          eventId: randomUUID(),
          streamId: r.streamId,
          version: r.expectedVersion + i + 1,
          type: ne.event.type,
          data: ne.event.data,
          metadata: ne.metadata ?? {},
          occurredAt: ne.occurredAt,
        });
      });
    }
    this.log.push(...stored);
    return stored;
  }
}

export class InMemorySnapshotStore implements SnapshotStore {
  readonly saved: Snapshot[] = [];

  async latest(streamId: string): Promise<Snapshot | null> {
    const mine = this.saved.filter((s) => s.streamId === streamId);
    return mine[mine.length - 1] ?? null;
  }

  async save(snapshot: Snapshot): Promise<void> {
    this.saved.push(structuredClone(snapshot));
  }
}

export class FakeClock implements Clock {
  constructor(private current = new Date('2026-01-01T00:00:00.000Z')) {}
  now(): Date {
    return new Date(this.current);
  }
  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}

export class SequentialIds implements IdGenerator {
  private n = 0;
  next(): string {
    this.n++;
    return `00000000-0000-4000-8000-${String(this.n).padStart(12, '0')}`;
  }
}
