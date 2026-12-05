export type DomainErrorCode =
  | 'VALIDATION'
  | 'NOT_FOUND'
  | 'CONCURRENCY_CONFLICT'
  | 'INSUFFICIENT_FUNDS'
  | 'WALLET_NOT_OPERABLE'
  | 'WALLET_ALREADY_EXISTS'
  | 'CURRENCY_MISMATCH'
  | 'IDEMPOTENCY_KEY_REUSED';

/** Base class for every business-rule violation. The HTTP layer maps `code` to a status. */
export class DomainError extends Error {
  constructor(
    readonly code: DomainErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

/**
 * Another writer appended to the same stream first (UNIQUE(stream_id, version) violated).
 * The command handler catches this, reloads the aggregate and decides again.
 */
export class ConcurrencyError extends DomainError {
  constructor(
    readonly streamId: string,
    readonly expectedVersion: number,
  ) {
    super(
      'CONCURRENCY_CONFLICT',
      `Stream ${streamId} moved past version ${expectedVersion} while the command was being processed`,
      { streamId, expectedVersion },
    );
  }
}
