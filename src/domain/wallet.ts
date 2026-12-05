import { DomainError } from './errors';
import { WalletEvent } from './events';

export type WalletStatus = 'open' | 'frozen' | 'closed';

/** Largest single amount accepted, in minor units. Keeps every sum far below 2^53. */
export const MAX_AMOUNT = 1_000_000_000_000;
export const CURRENCY_PATTERN = /^[A-Z]{3}$/;
/** Lowest balance a wallet may reach. No overdrafts. */
const MIN_BALANCE = 0;

/** The aggregate state: a left fold over the wallet's events. Plain JSON, so it can be snapshotted. */
export interface WalletState {
  exists: boolean;
  id: string;
  ownerName: string;
  currency: string;
  /** Minor units (cents). */
  balance: number;
  status: WalletStatus;
  /** Number of events folded in; equals the stream version. */
  version: number;
}

export function emptyWallet(id: string): WalletState {
  return {
    exists: false,
    id,
    ownerName: '',
    currency: '',
    balance: 0,
    status: 'open',
    version: 0,
  };
}

/** Applies one event. Never throws and never validates: events are facts that already happened. */
export function evolve(state: WalletState, event: WalletEvent): WalletState {
  const next = { ...state, version: state.version + 1 };
  switch (event.type) {
    case 'WalletOpened':
      return {
        ...next,
        exists: true,
        ownerName: event.data.ownerName,
        currency: event.data.currency,
      };
    case 'MoneyDeposited':
    case 'TransferReceived':
      return { ...next, balance: state.balance + event.data.amount };
    case 'MoneyWithdrawn':
    case 'TransferSent':
      return { ...next, balance: state.balance - event.data.amount };
    case 'WalletFrozen':
      return { ...next, status: 'frozen' };
    case 'WalletUnfrozen':
      return { ...next, status: 'open' };
    case 'WalletClosed':
      return { ...next, status: 'closed' };
  }
}

export function rehydrate(
  id: string,
  events: readonly WalletEvent[],
  from: WalletState = emptyWallet(id),
): WalletState {
  return events.reduce(evolve, from);
}

function assertAmount(amount: number): void {
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > MAX_AMOUNT) {
    throw new DomainError(
      'VALIDATION',
      `Amount must be a positive integer of minor units, at most ${MAX_AMOUNT}`,
      { amount },
    );
  }
}

function assertExists(state: WalletState): void {
  if (!state.exists) throw new DomainError('NOT_FOUND', `Wallet ${state.id} does not exist`);
}

function assertOpen(state: WalletState): void {
  assertExists(state);
  if (state.status !== 'open') {
    throw new DomainError('WALLET_NOT_OPERABLE', `Wallet ${state.id} is ${state.status}`, {
      status: state.status,
    });
  }
}

function assertCovered(state: WalletState, amount: number): void {
  if (state.balance - amount < MIN_BALANCE) {
    throw new DomainError('INSUFFICIENT_FUNDS', 'Insufficient funds', {
      balance: state.balance,
      requested: amount,
    });
  }
}

// ---- Decision functions: (state, command) -> new events. Pure, no I/O, throw DomainError.

export function open(state: WalletState, ownerName: string, currency: string): WalletEvent[] {
  if (state.exists) {
    throw new DomainError('WALLET_ALREADY_EXISTS', `Wallet ${state.id} already exists`);
  }
  if (ownerName.trim().length === 0 || ownerName.length > 120) {
    throw new DomainError('VALIDATION', 'ownerName must be 1-120 characters');
  }
  if (!CURRENCY_PATTERN.test(currency)) {
    throw new DomainError('VALIDATION', 'currency must be a 3-letter upper-case ISO code');
  }
  return [{ type: 'WalletOpened', data: { ownerName: ownerName.trim(), currency } }];
}

export function deposit(
  state: WalletState,
  amount: number,
  reference: string | null,
): WalletEvent[] {
  assertAmount(amount);
  assertOpen(state);
  return [{ type: 'MoneyDeposited', data: { amount, reference } }];
}

export function withdraw(
  state: WalletState,
  amount: number,
  reference: string | null,
): WalletEvent[] {
  assertAmount(amount);
  assertOpen(state);
  assertCovered(state, amount);
  return [{ type: 'MoneyWithdrawn', data: { amount, reference } }];
}

export interface TransferDecision {
  sent: WalletEvent[];
  received: WalletEvent[];
}

/** A transfer touches two aggregates; both decisions are taken together and persisted atomically. */
export function transfer(
  from: WalletState,
  to: WalletState,
  amount: number,
  transferId: string,
  reference: string | null,
): TransferDecision {
  assertAmount(amount);
  if (from.id === to.id) {
    throw new DomainError('VALIDATION', 'Cannot transfer to the same wallet');
  }
  assertOpen(from);
  assertOpen(to);
  if (from.currency !== to.currency) {
    throw new DomainError('CURRENCY_MISMATCH', 'Wallets hold different currencies', {
      from: from.currency,
      to: to.currency,
    });
  }
  assertCovered(from, amount);
  return {
    sent: [{ type: 'TransferSent', data: { amount, toWalletId: to.id, transferId, reference } }],
    received: [
      { type: 'TransferReceived', data: { amount, fromWalletId: from.id, transferId, reference } },
    ],
  };
}

export function freeze(state: WalletState, reason: string): WalletEvent[] {
  assertExists(state);
  if (state.status === 'closed') throw new DomainError('WALLET_NOT_OPERABLE', 'Wallet is closed');
  if (state.status === 'frozen') return [];
  return [{ type: 'WalletFrozen', data: { reason } }];
}

export function unfreeze(state: WalletState): WalletEvent[] {
  assertExists(state);
  if (state.status === 'closed') throw new DomainError('WALLET_NOT_OPERABLE', 'Wallet is closed');
  if (state.status === 'open') return [];
  return [{ type: 'WalletUnfrozen', data: {} }];
}

export function close(state: WalletState): WalletEvent[] {
  assertExists(state);
  if (state.status === 'closed') return [];
  if (state.balance !== 0) {
    throw new DomainError('WALLET_NOT_OPERABLE', 'Only an empty wallet can be closed', {
      balance: state.balance,
    });
  }
  return [{ type: 'WalletClosed', data: {} }];
}
