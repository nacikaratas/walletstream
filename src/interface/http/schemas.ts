import { z } from 'zod';
import { CURRENCY_PATTERN, MAX_AMOUNT } from '../../domain/wallet';

const amount = z.number().int().positive().max(MAX_AMOUNT);
const reference = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .nullish()
  .transform((v) => v ?? null);

export const openWalletSchema = z.object({
  ownerName: z.string().trim().min(1).max(120),
  currency: z.string().regex(CURRENCY_PATTERN, 'must be a 3-letter upper-case ISO code'),
});

export const moneySchema = z.object({ amount, reference });

export const transferSchema = z.object({
  fromWalletId: z.string().uuid(),
  toWalletId: z.string().uuid(),
  amount,
  reference,
});

export const freezeSchema = z.object({ reason: z.string().trim().min(1).max(200) });

export const idParamSchema = z.string().uuid();

export const limitSchema = z.coerce.number().int().min(1).max(500).default(50);

export const timeTravelSchema = z
  .object({
    at: z.coerce.date().optional(),
    version: z.coerce.number().int().min(1).optional(),
  })
  .refine((v) => (v.at === undefined) !== (v.version === undefined), {
    message: 'provide exactly one of ?at=<ISO timestamp> or ?version=<n>',
  });

export const idempotencyKeySchema = z.string().trim().min(1).max(200).optional();

export const consistentSchema = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');
