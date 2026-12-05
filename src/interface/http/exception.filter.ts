import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import { Response } from 'express';
import { DomainError, DomainErrorCode } from '../../domain/errors';

const STATUS_BY_CODE: Record<DomainErrorCode, number> = {
  VALIDATION: 400,
  NOT_FOUND: 404,
  CONCURRENCY_CONFLICT: 409,
  WALLET_NOT_OPERABLE: 409,
  WALLET_ALREADY_EXISTS: 409,
  INSUFFICIENT_FUNDS: 422,
  CURRENCY_MISMATCH: 422,
  IDEMPOTENCY_KEY_REUSED: 422,
};

interface PgError {
  code?: string;
  constraint?: string;
}

/** Central error handling: one JSON error shape, domain + PostgreSQL errors mapped to statuses. */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Errors');

  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    const { status, body } = this.translate(exception);
    if (status >= 500) {
      this.logger.error(exception instanceof Error ? exception.stack : exception);
    }
    if (body.code === 'CONCURRENCY_CONFLICT') response.setHeader('retry-after', '1');
    response.status(status).json({ error: body });
  }

  private translate(exception: unknown): {
    status: number;
    body: { code: string; message: unknown; details?: unknown };
  } {
    if (exception instanceof DomainError) {
      return {
        status: STATUS_BY_CODE[exception.code],
        body: { code: exception.code, message: exception.message, details: exception.details },
      };
    }
    if (exception instanceof HttpException) {
      const payload = exception.getResponse();
      const object =
        typeof payload === 'string' ? { message: payload } : (payload as Record<string, unknown>);
      return {
        status: exception.getStatus(),
        body: {
          code: (object.code as string) ?? exception.name,
          message: object.message,
          details: object.details,
        },
      };
    }
    const pg = exception as PgError;
    if (pg?.code === '23514') {
      return {
        status: 422,
        body: {
          code: 'CONSTRAINT_VIOLATION',
          message: `Check constraint violated: ${pg.constraint}`,
        },
      };
    }
    return { status: 500, body: { code: 'INTERNAL', message: 'Internal server error' } };
  }
}
