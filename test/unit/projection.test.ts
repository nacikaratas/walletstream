import { toReadModelChange } from '../../src/application/projection';
import { StoredEvent, WalletEvent } from '../../src/domain/events';

function stored(event: WalletEvent, streamId = 'w1'): StoredEvent {
  return {
    globalPosition: 1,
    eventId: 'e',
    streamId,
    version: 1,
    type: event.type,
    data: event.data,
    metadata: {},
    occurredAt: new Date(0),
  };
}

describe('toReadModelChange', () => {
  it('maps WalletOpened', () => {
    expect(
      toReadModelChange(
        stored({ type: 'WalletOpened', data: { ownerName: 'Ada', currency: 'EUR' } }),
      ),
    ).toEqual({
      kind: 'open',
      walletId: 'w1',
      ownerName: 'Ada',
      currency: 'EUR',
    });
  });

  it('maps money movements to signed deltas with counterparties', () => {
    expect(
      toReadModelChange(stored({ type: 'MoneyDeposited', data: { amount: 5, reference: 'x' } })),
    ).toMatchObject({
      kind: 'balance',
      delta: 5,
      transactionType: 'deposit',
      counterpartyWalletId: null,
      reference: 'x',
    });
    expect(
      toReadModelChange(stored({ type: 'MoneyWithdrawn', data: { amount: 7, reference: null } })),
    ).toMatchObject({
      delta: -7,
      transactionType: 'withdrawal',
    });
    expect(
      toReadModelChange(
        stored({
          type: 'TransferSent',
          data: { amount: 9, toWalletId: 'w2', transferId: 't', reference: null },
        }),
      ),
    ).toMatchObject({ delta: -9, transactionType: 'transfer_out', counterpartyWalletId: 'w2' });
    expect(
      toReadModelChange(
        stored({
          type: 'TransferReceived',
          data: { amount: 9, fromWalletId: 'w0', transferId: 't', reference: null },
        }),
      ),
    ).toMatchObject({ delta: 9, transactionType: 'transfer_in', counterpartyWalletId: 'w0' });
  });

  it('maps lifecycle events to status changes', () => {
    expect(toReadModelChange(stored({ type: 'WalletFrozen', data: { reason: 'r' } }))).toEqual({
      kind: 'status',
      walletId: 'w1',
      status: 'frozen',
    });
    expect(toReadModelChange(stored({ type: 'WalletUnfrozen', data: {} }))).toMatchObject({
      status: 'open',
    });
    expect(toReadModelChange(stored({ type: 'WalletClosed', data: {} }))).toMatchObject({
      status: 'closed',
    });
  });
});
