import { DomainError } from '../../src/domain/errors';
import { WalletEvent } from '../../src/domain/events';
import * as w from '../../src/domain/wallet';
import { WalletState, emptyWallet, evolve, rehydrate } from '../../src/domain/wallet';

const ID = 'wallet-a';
const OTHER = 'wallet-b';

function opened(currency = 'TRY', id = ID): WalletState {
  return rehydrate(id, w.open(emptyWallet(id), 'Ada', currency));
}

function funded(amount: number, id = ID, currency = 'TRY'): WalletState {
  const s = opened(currency, id);
  if (amount === 0) return s;
  return rehydrate(id, w.deposit(s, amount, null), s);
}

function failsWith(code: string, fn: () => unknown): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe(code);
    return;
  }
  throw new Error(`expected DomainError ${code}`);
}

describe('wallet aggregate', () => {
  it('opens once and starts empty at version 1', () => {
    const s = opened();
    expect(s).toMatchObject({
      exists: true,
      balance: 0,
      status: 'open',
      version: 1,
      currency: 'TRY',
    });
    failsWith('WALLET_ALREADY_EXISTS', () => w.open(s, 'Ada', 'TRY'));
  });

  it('rejects bad owner names and currencies', () => {
    failsWith('VALIDATION', () => w.open(emptyWallet(ID), '   ', 'TRY'));
    failsWith('VALIDATION', () => w.open(emptyWallet(ID), 'Ada', 'try'));
    failsWith('VALIDATION', () => w.open(emptyWallet(ID), 'Ada', 'TURKISH'));
  });

  it.each([0, -5, 1.5, Number.NaN, w.MAX_AMOUNT + 1])('rejects invalid amount %p', (amount) => {
    failsWith('VALIDATION', () => w.deposit(opened(), amount, null));
  });

  it('deposits and withdraws', () => {
    const s = funded(1_000);
    expect(s.balance).toBe(1_000);
    const after = rehydrate(ID, w.withdraw(s, 400, 'atm'), s);
    expect(after.balance).toBe(600);
    expect(after.version).toBe(3);
  });

  it('forbids overdrafts but allows draining to exactly zero', () => {
    const s = funded(500);
    failsWith('INSUFFICIENT_FUNDS', () => w.withdraw(s, 501, null));
    expect(w.withdraw(s, 500, null)).toHaveLength(1);
  });

  it('operations on an unknown wallet are NOT_FOUND', () => {
    failsWith('NOT_FOUND', () => w.deposit(emptyWallet(ID), 10, null));
    failsWith('NOT_FOUND', () => w.freeze(emptyWallet(ID), 'x'));
  });

  it('a frozen wallet cannot move money until unfrozen', () => {
    const s = funded(100);
    const frozen = rehydrate(ID, w.freeze(s, 'fraud review'), s);
    failsWith('WALLET_NOT_OPERABLE', () => w.deposit(frozen, 1, null));
    failsWith('WALLET_NOT_OPERABLE', () => w.withdraw(frozen, 1, null));
    const open = rehydrate(ID, w.unfreeze(frozen), frozen);
    expect(w.deposit(open, 1, null)).toHaveLength(1);
  });

  it('freeze/unfreeze are idempotent no-ops when already in the target state', () => {
    const s = funded(100);
    expect(w.unfreeze(s)).toEqual([]);
    const frozen = rehydrate(ID, w.freeze(s, 'r'), s);
    expect(w.freeze(frozen, 'again')).toEqual([]);
  });

  it('only an empty wallet can be closed, and closed is terminal', () => {
    const s = funded(100);
    failsWith('WALLET_NOT_OPERABLE', () => w.close(s));
    const empty = rehydrate(ID, w.withdraw(s, 100, null), s);
    const closed = rehydrate(ID, w.close(empty), empty);
    expect(closed.status).toBe('closed');
    expect(w.close(closed)).toEqual([]);
    failsWith('WALLET_NOT_OPERABLE', () => w.deposit(closed, 1, null));
    failsWith('WALLET_NOT_OPERABLE', () => w.unfreeze(closed));
    failsWith('WALLET_NOT_OPERABLE', () => w.freeze(closed, 'r'));
  });

  describe('transfer', () => {
    it('produces a sent/received pair sharing one transfer id', () => {
      const d = w.transfer(funded(1_000), funded(0, OTHER), 250, 't-1', 'rent');
      expect(d.sent).toEqual([
        {
          type: 'TransferSent',
          data: { amount: 250, toWalletId: OTHER, transferId: 't-1', reference: 'rent' },
        },
      ]);
      expect(d.received).toEqual([
        {
          type: 'TransferReceived',
          data: { amount: 250, fromWalletId: ID, transferId: 't-1', reference: 'rent' },
        },
      ]);
    });

    it('rejects same wallet, currency mismatch, insufficient funds and frozen counterparties', () => {
      const a = funded(100);
      failsWith('VALIDATION', () => w.transfer(a, a, 10, 't', null));
      failsWith('CURRENCY_MISMATCH', () => w.transfer(a, funded(0, OTHER, 'EUR'), 10, 't', null));
      failsWith('INSUFFICIENT_FUNDS', () => w.transfer(a, funded(0, OTHER), 101, 't', null));
      const b = funded(0, OTHER);
      const frozenB = rehydrate(OTHER, w.freeze(b, 'r'), b);
      failsWith('WALLET_NOT_OPERABLE', () => w.transfer(a, frozenB, 10, 't', null));
    });
  });

  describe('event sourcing properties', () => {
    // Small deterministic PRNG so a failure is reproducible.
    function rng(seed: number): () => number {
      let x = seed;
      return () => {
        x = (x * 1664525 + 1013904223) % 4294967296;
        return x / 4294967296;
      };
    }

    it('random command sequences keep balance = sum of events and never go negative', () => {
      for (let seed = 1; seed <= 40; seed++) {
        const next = rng(seed);
        let state = opened();
        const log: WalletEvent[] = [
          { type: 'WalletOpened', data: { ownerName: 'Ada', currency: 'TRY' } },
        ];
        let expected = 0;
        for (let i = 0; i < 200; i++) {
          const amount = 1 + Math.floor(next() * 500);
          try {
            const produced =
              next() < 0.55 ? w.deposit(state, amount, null) : w.withdraw(state, amount, null);
            for (const e of produced) {
              state = evolve(state, e);
              log.push(e);
              expected += e.type === 'MoneyDeposited' ? amount : -amount;
            }
          } catch (error) {
            expect((error as DomainError).code).toBe('INSUFFICIENT_FUNDS');
          }
          expect(state.balance).toBeGreaterThanOrEqual(0);
        }
        expect(state.balance).toBe(expected);
        expect(state.version).toBe(log.length);
        // replaying the log from scratch yields exactly the same state
        expect(rehydrate(ID, log)).toEqual(state);
      }
    });

    it('a snapshot at any version plus the tail equals the full replay', () => {
      const events: WalletEvent[] = [
        { type: 'WalletOpened', data: { ownerName: 'Ada', currency: 'TRY' } },
        { type: 'MoneyDeposited', data: { amount: 900, reference: null } },
        { type: 'MoneyWithdrawn', data: { amount: 100, reference: null } },
        { type: 'WalletFrozen', data: { reason: 'r' } },
        { type: 'WalletUnfrozen', data: {} },
        {
          type: 'TransferSent',
          data: { amount: 50, toWalletId: OTHER, transferId: 't', reference: null },
        },
      ];
      const full = rehydrate(ID, events);
      for (let cut = 1; cut < events.length; cut++) {
        const snapshot = rehydrate(ID, events.slice(0, cut));
        expect(rehydrate(ID, events.slice(cut), snapshot)).toEqual(full);
      }
    });
  });
});
