import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBody, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { ProjectionControl, ReadModel, TransactionView, WalletView } from '../../application/ports';
import { WalletService } from '../../application/wallet-service';
import { AppConfig } from '../../config';
import { DomainError } from '../../domain/errors';
import { StoredEvent } from '../../domain/events';
import { WalletState } from '../../domain/wallet';
import { APP_CONFIG, PROJECTION_CONTROL, READ_MODEL, WALLETS } from '../../tokens';
import {
  consistentSchema,
  freezeSchema,
  idParamSchema,
  idempotencyKeySchema,
  limitSchema,
  moneySchema,
  openWalletSchema,
  timeTravelSchema,
  transferSchema,
} from './schemas';
import { ZodPipe } from './zod.pipe';

const id = () => new ZodPipe(idParamSchema);
const idemPipe = new ZodPipe(idempotencyKeySchema);
const cmd = (header?: string) => ({
  commandId: idemPipe.transform(header, { type: 'custom' }),
});

function walletView(v: WalletView) {
  return {
    walletId: v.walletId,
    ownerName: v.ownerName,
    currency: v.currency,
    balance: v.balance,
    status: v.status,
    version: v.version,
    openedAt: v.openedAt.toISOString(),
    updatedAt: v.updatedAt.toISOString(),
  };
}

function stateView(s: WalletState) {
  return {
    walletId: s.id,
    ownerName: s.ownerName,
    currency: s.currency,
    balance: s.balance,
    status: s.status,
    version: s.version,
  };
}

function txView(t: TransactionView) {
  return { ...t, occurredAt: t.occurredAt.toISOString() };
}

function eventView(e: StoredEvent) {
  return { ...e, occurredAt: e.occurredAt.toISOString() };
}

const IDEMPOTENCY_HEADER = {
  name: 'Idempotency-Key',
  required: false,
  description: 'Repeating a command with the same key never appends events twice.',
};

@ApiTags('wallets')
@Controller()
export class WalletController {
  constructor(
    @Inject(WALLETS) private readonly wallets: WalletService,
    @Inject(READ_MODEL) private readonly readModel: ReadModel,
  ) {}

  // ---- commands (write side)

  @Post('wallets')
  @ApiOperation({ summary: 'Open a wallet (appends WalletOpened)' })
  @ApiBody({ schema: { example: { ownerName: 'Ada Lovelace', currency: 'EUR' } } })
  async open(
    @Body(new ZodPipe(openWalletSchema)) body: { ownerName: string; currency: string },
    @Headers('idempotency-key') idem?: string,
  ) {
    return this.wallets.openWallet(body.ownerName, body.currency, cmd(idem));
  }

  @Post('wallets/:id/deposit')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Deposit money (appends MoneyDeposited)',
    parameters: [IDEMPOTENCY_HEADER as never],
  })
  @ApiBody({ schema: { example: { amount: 12_500, reference: 'salary' } } })
  deposit(
    @Param('id', id()) walletId: string,
    @Body(new ZodPipe(moneySchema)) body: { amount: number; reference: string | null },
    @Headers('idempotency-key') idem?: string,
  ) {
    return this.wallets.deposit(walletId, body.amount, body.reference, cmd(idem));
  }

  @Post('wallets/:id/withdraw')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Withdraw money; overdrafts are rejected',
    parameters: [IDEMPOTENCY_HEADER as never],
  })
  @ApiBody({ schema: { example: { amount: 2_000, reference: 'atm' } } })
  withdraw(
    @Param('id', id()) walletId: string,
    @Body(new ZodPipe(moneySchema)) body: { amount: number; reference: string | null },
    @Headers('idempotency-key') idem?: string,
  ) {
    return this.wallets.withdraw(walletId, body.amount, body.reference, cmd(idem));
  }

  @Post('transfers')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Transfer between two wallets: TransferSent + TransferReceived in ONE transaction',
    parameters: [IDEMPOTENCY_HEADER as never],
  })
  @ApiBody({
    schema: {
      example: { fromWalletId: '<uuid>', toWalletId: '<uuid>', amount: 4_000, reference: 'rent' },
    },
  })
  transfer(
    @Body(new ZodPipe(transferSchema))
    body: { fromWalletId: string; toWalletId: string; amount: number; reference: string | null },
    @Headers('idempotency-key') idem?: string,
  ) {
    return this.wallets.transfer(
      body.fromWalletId,
      body.toWalletId,
      body.amount,
      body.reference,
      cmd(idem),
    );
  }

  @Post('wallets/:id/freeze')
  @HttpCode(200)
  @ApiBody({ schema: { example: { reason: 'suspicious activity' } } })
  freeze(
    @Param('id', id()) walletId: string,
    @Body(new ZodPipe(freezeSchema)) body: { reason: string },
    @Headers('idempotency-key') idem?: string,
  ) {
    return this.wallets.freeze(walletId, body.reason, cmd(idem));
  }

  @Post('wallets/:id/unfreeze')
  @HttpCode(200)
  unfreeze(@Param('id', id()) walletId: string, @Headers('idempotency-key') idem?: string) {
    return this.wallets.unfreeze(walletId, cmd(idem));
  }

  @Post('wallets/:id/close')
  @HttpCode(200)
  @ApiOperation({ summary: 'Close an empty wallet (terminal)' })
  close(@Param('id', id()) walletId: string, @Headers('idempotency-key') idem?: string) {
    return this.wallets.close(walletId, cmd(idem));
  }

  // ---- queries (read side, eventually consistent)

  @Get('wallets')
  @ApiOperation({ summary: 'List wallets from the read model' })
  async list(@Query('limit', new ZodPipe(limitSchema)) limit: number) {
    return (await this.readModel.listWallets(limit)).map(walletView);
  }

  @Get('wallets/:id')
  @ApiOperation({
    summary: 'Wallet balance',
    description:
      'Default: served from the projection (fast, eventually consistent). ' +
      '`?consistent=true` folds the wallet from the event store instead (read-your-writes).',
  })
  @ApiQuery({ name: 'consistent', required: false, enum: ['true', 'false'] })
  async get(
    @Param('id', id()) walletId: string,
    @Query('consistent', new ZodPipe(consistentSchema)) consistent: boolean,
  ) {
    if (consistent)
      return { ...stateView(await this.wallets.getState(walletId)), source: 'event-store' };
    const view = await this.readModel.getWallet(walletId);
    if (!view) {
      throw new DomainError(
        'NOT_FOUND',
        `Wallet ${walletId} is not in the read model (unknown, or the projection has not caught up yet)`,
      );
    }
    return { ...walletView(view), source: 'projection' };
  }

  @Get('wallets/:id/transactions')
  @ApiOperation({ summary: 'Transaction history with running balance (projection)' })
  async transactions(
    @Param('id', id()) walletId: string,
    @Query('limit', new ZodPipe(limitSchema)) limit: number,
  ) {
    return (await this.readModel.transactions(walletId, limit)).map(txView);
  }

  @Get('wallets/:id/events')
  @ApiOperation({ summary: 'The raw event stream of one wallet' })
  async events(@Param('id', id()) walletId: string) {
    return (await this.wallets.getEvents(walletId)).map(eventView);
  }

  @Get('wallets/:id/at')
  @ApiOperation({
    summary: 'Time travel: the wallet as it was at a version or a point in time',
    description: 'Provide exactly one of `?at=<ISO timestamp>` or `?version=<n>`.',
  })
  @ApiQuery({ name: 'at', required: false, example: '2026-12-01T10:00:00Z' })
  @ApiQuery({ name: 'version', required: false })
  async at(
    @Param('id', id()) walletId: string,
    @Query(new ZodPipe(timeTravelSchema)) point: { at?: Date; version?: number },
  ) {
    return stateView(await this.wallets.getStateAt(walletId, point));
  }
}

@ApiTags('operations')
@Controller()
export class OpsController {
  constructor(
    @Inject(PROJECTION_CONTROL) private readonly projection: ProjectionControl,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Get('health')
  health() {
    return { status: 'ok' };
  }

  @Get('admin/projections')
  @ApiOperation({ summary: 'Projection checkpoint, head of the log and lag in events' })
  status() {
    return this.projection.status();
  }

  @Post('admin/projections/rebuild')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Drop the read model and rebuild it by replaying every event',
    description: 'Disabled unless ENABLE_ADMIN=true.',
  })
  rebuild() {
    if (!this.config.ENABLE_ADMIN)
      throw new DomainError('NOT_FOUND', 'Admin endpoints are disabled');
    return this.projection.rebuild();
  }
}
