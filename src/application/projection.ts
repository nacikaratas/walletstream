import { StoredEvent } from '../domain/events';
import { WalletStatus } from '../domain/wallet';

/**
 * What one event does to the read model. Keeping this a pure function (event -> change) means the
 * projection logic is unit-testable without a database, and replay is just "apply every event again".
 */
export type ReadModelChange =
  | { kind: 'open'; walletId: string; ownerName: string; currency: string }
  | {
      kind: 'balance';
      walletId: string;
      /** Signed change in minor units. */
      delta: number;
      transactionType: 'deposit' | 'withdrawal' | 'transfer_out' | 'transfer_in';
      counterpartyWalletId: string | null;
      reference: string | null;
    }
  | { kind: 'status'; walletId: string; status: WalletStatus };

export function toReadModelChange(event: StoredEvent): ReadModelChange {
  const walletId = event.streamId;
  const data = event.data as Record<string, unknown>;
  switch (event.type) {
    case 'WalletOpened':
      return {
        kind: 'open',
        walletId,
        ownerName: data.ownerName as string,
        currency: data.currency as string,
      };
    case 'MoneyDeposited':
      return balance(walletId, +1, 'deposit', null, data);
    case 'MoneyWithdrawn':
      return balance(walletId, -1, 'withdrawal', null, data);
    case 'TransferSent':
      return balance(walletId, -1, 'transfer_out', data.toWalletId as string, data);
    case 'TransferReceived':
      return balance(walletId, +1, 'transfer_in', data.fromWalletId as string, data);
    case 'WalletFrozen':
      return { kind: 'status', walletId, status: 'frozen' };
    case 'WalletUnfrozen':
      return { kind: 'status', walletId, status: 'open' };
    case 'WalletClosed':
      return { kind: 'status', walletId, status: 'closed' };
  }
}

function balance(
  walletId: string,
  sign: 1 | -1,
  transactionType: 'deposit' | 'withdrawal' | 'transfer_out' | 'transfer_in',
  counterpartyWalletId: string | null,
  data: Record<string, unknown>,
): ReadModelChange {
  return {
    kind: 'balance',
    walletId,
    delta: sign * (data.amount as number),
    transactionType,
    counterpartyWalletId,
    reference: (data.reference as string | null) ?? null,
  };
}
