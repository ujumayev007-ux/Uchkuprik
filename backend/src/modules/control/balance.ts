import { randomUUID } from 'node:crypto';
import type { Services } from '../../context.js';
import type { Db, Tx } from '../../db.js';
import type { ControlCustomer } from '../../generated/prisma/client.js';
import { AppError } from '../../http/errors.js';
import { recordEvent } from './registry.js';

/**
 * Customer balance and monthly tariff (Owner panel, 2026-12-21).
 *
 * The Owner tops up a customer's prepaid balance. On each charge date the monthly
 * tariff is taken from it and the licence runs one month further (plus the grace
 * days). A short balance raises warnings 7 and 3 days before the date; after the date
 * the restaurant keeps working for the grace days, then the licence ends (blocked).
 * A top-up immediately pays what is due, so access returns by itself. The balance
 * never goes negative (database CHECK) and every change is an append-only ledger
 * entry with a unique transaction id.
 */

const DAY = 86_400_000;

export type BillingState = 'OFF' | 'OK' | 'LOW' | 'GRACE' | 'BLOCKED';

export const topUpPresets = [150_000, 200_000, 300_000] as const;

/** End of a calendar day in Tashkent (UTC+5). */
const endOfDay = (date: Date) => new Date(`${day(date)}T23:59:59.999+05:00`);
const day = (date: Date) =>
  new Date(date.getTime() + 5 * 3_600_000).toISOString().slice(0, 10);

function addMonths(from: Date, months: number): Date {
  const result = new Date(from.getTime());
  result.setUTCMonth(result.getUTCMonth() + months);
  return result;
}

/** «PAY-20261221-3F9A1C» style id shown to the Owner and printed on receipts. */
export const newTxId = (prefix: 'TOP' | 'ADJ', at: Date) =>
  `${prefix}-${day(at).replaceAll('-', '')}-${randomUUID().slice(0, 8).toUpperCase()}`;

/** Billing figures for lists and the customer card. */
export function billingView(customer: ControlCustomer, at: Date) {
  const daysToCharge = customer.nextChargeAt
    ? Math.ceil((customer.nextChargeAt.getTime() - at.getTime()) / DAY)
    : null;
  return {
    balance: customer.balance,
    tariffMonthly: customer.tariffMonthly,
    graceDays: customer.graceDays,
    nextChargeAt: customer.nextChargeAt,
    daysToCharge,
    state: customer.billingState as BillingState,
    blockedAt: customer.billingBlockedAt,
    // Months the current balance pays for.
    monthsCovered: customer.tariffMonthly
      ? Math.floor(customer.balance / customer.tariffMonthly)
      : null,
  };
}

/** The licence billing keeps running: the newest active, non-trial one. */
async function billedLicense(tx: Tx, customerId: string) {
  return tx.controlLicense.findFirst({
    where: { customerId, status: 'ACTIVE' },
    orderBy: [
      { trialHours: { sort: 'asc', nulls: 'first' } },
      { createdAt: 'desc' },
    ],
  });
}

/** Licence end follows the paid period: never shortened by billing. */
async function extendLicense(tx: Tx, customerId: string, until: Date) {
  const license = await billedLicense(tx, customerId);
  if (!license) return null;
  if (license.expiresAt >= until && license.trialHours === null)
    return license.expiresAt;
  await tx.controlLicense.update({
    where: { id: license.id },
    data: { expiresAt: until, trialHours: null, renewedAt: new Date() },
  });
  return until;
}

/**
 * Takes every tariff that is due and paid for, then updates the state (warnings,
 * grace, block). Idempotent: each charge date has one ledger id, so a repeated run
 * (or two workers) never charges twice.
 */
export async function settleCustomer(
  tx: Tx,
  customerId: string,
  at: Date,
): Promise<{ charged: number; state: BillingState }> {
  // Row lock: one settlement per customer at a time.
  await tx.$queryRaw`SELECT id FROM control_customers WHERE id = ${customerId}::uuid FOR UPDATE`;
  let customer = await tx.controlCustomer.findUniqueOrThrow({
    where: { id: customerId },
  });
  if (!customer.tariffMonthly || !customer.nextChargeAt) {
    if (customer.billingState !== 'OFF')
      await tx.controlCustomer.update({
        where: { id: customerId },
        data: { billingState: 'OFF', billingBlockedAt: null },
      });
    return { charged: 0, state: 'OFF' };
  }
  let charged = 0;
  // Charge every due period the balance covers (at most a year in one go).
  for (let i = 0; i < 12; i++) {
    const due = customer.nextChargeAt!;
    if (due > at || customer.balance < customer.tariffMonthly!) break;
    const periodTo = addMonths(due, 1);
    const balanceAfter = customer.balance - customer.tariffMonthly!;
    const txId = `CHG-${customerId}-${day(due)}`;
    const exists = await tx.controlBalanceEntry.findUnique({ where: { txId } });
    if (!exists) {
      await tx.controlBalanceEntry.create({
        data: {
          customerId,
          kind: 'CHARGE',
          amount: -customer.tariffMonthly!,
          balanceAfter,
          txId,
          note: 'Oylik tarif',
          periodFrom: due,
          periodTo,
        },
      });
      customer = await tx.controlCustomer.update({
        where: { id: customerId },
        data: { balance: balanceAfter, nextChargeAt: periodTo },
      });
      charged += 1;
    } else {
      customer = await tx.controlCustomer.update({
        where: { id: customerId },
        data: { nextChargeAt: periodTo },
      });
    }
    await extendLicense(
      tx,
      customerId,
      endOfDay(new Date(periodTo.getTime() + customer.graceDays * DAY)),
    );
  }

  const due = customer.nextChargeAt!;
  const tariff = customer.tariffMonthly!;
  const graceEnd = new Date(due.getTime() + customer.graceDays * DAY);
  let state: BillingState;
  let warning: string | null = customer.billingWarning;
  if (due <= at) {
    // Unpaid charge date: grace days, then the licence ends.
    state = at < endOfDay(graceEnd) ? 'GRACE' : 'BLOCKED';
    if (state === 'GRACE')
      await extendLicense(tx, customerId, endOfDay(graceEnd));
  } else if (
    customer.balance < tariff &&
    due.getTime() - at.getTime() <= 7 * DAY
  ) {
    state = 'LOW';
  } else state = 'OK';

  // Owner notifications, once per stage and charge date.
  const daysLeft = Math.ceil((due.getTime() - at.getTime()) / DAY);
  const stage =
    state === 'BLOCKED'
      ? 'blocked'
      : state === 'GRACE'
        ? 'grace'
        : state === 'LOW'
          ? daysLeft <= 3
            ? '3'
            : '7'
          : null;
  if (stage) {
    const key = `${stage}:${day(due)}`;
    if (warning !== key) {
      warning = key;
      await recordEvent(tx, {
        type:
          stage === 'blocked'
            ? 'billing.blocked'
            : stage === 'grace'
              ? 'billing.grace'
              : 'billing.warning',
        dedupeKey: `billing:${customerId}:${key}`,
        customerId,
        data: {
          customer: customer.name,
          balance: customer.balance,
          tariff,
          chargeDate: day(due),
          daysLeft: Math.max(daysLeft, 0),
          graceDays: customer.graceDays,
        },
      });
    }
  }
  await tx.controlCustomer.update({
    where: { id: customerId },
    data: {
      billingState: state,
      billingWarning: warning,
      billingBlockedAt:
        state === 'BLOCKED' ? (customer.billingBlockedAt ?? at) : null,
    },
  });
  return { charged, state };
}

/** Adds money to the balance (Owner's top-up) and pays what is due at once. */
export async function topUp(
  tx: Tx,
  input: {
    customerId: string;
    amount: number;
    method: string;
    reference: string | null;
    note: string | null;
    ownerId: string | null;
    // Client request id: a retried request is not counted twice.
    requestId?: string | undefined;
  },
  at: Date,
) {
  if (input.amount <= 0)
    throw new AppError(422, 'VALIDATION_FAILED', 'validation');
  const txId = input.requestId ? `TOP-${input.requestId}` : newTxId('TOP', at);
  const repeated = await tx.controlBalanceEntry.findUnique({ where: { txId } });
  if (repeated)
    return { txId, balance: repeated.balanceAfter, repeated: true, charged: 0 };
  await tx.$queryRaw`SELECT id FROM control_customers WHERE id = ${input.customerId}::uuid FOR UPDATE`;
  const customer = await tx.controlCustomer.update({
    where: { id: input.customerId },
    data: { balance: { increment: input.amount } },
  });
  await tx.controlBalanceEntry.create({
    data: {
      customerId: input.customerId,
      kind: 'TOPUP',
      amount: input.amount,
      balanceAfter: customer.balance,
      txId,
      method: input.method,
      reference: input.reference,
      note: input.note,
      createdById: input.ownerId,
    },
  });
  // Kept in the payments list as well (record only: months come from the tariff).
  await tx.controlPayment.create({
    data: {
      customerId: input.customerId,
      amount: input.amount,
      method: input.method,
      periodMonths: 0,
      reference: input.reference ?? txId,
      note: input.note ?? 'Balans to‘ldirildi',
      paidAt: at,
      recordedById: input.ownerId,
    },
  });
  const settled = await settleCustomer(tx, input.customerId, at);
  const after = await tx.controlCustomer.findUniqueOrThrow({
    where: { id: input.customerId },
    select: { balance: true },
  });
  return {
    txId,
    balance: after.balance,
    repeated: false,
    charged: settled.charged,
    state: settled.state,
  };
}

/** Owner's correction (+/-), with a reason; refused if the balance would go below zero. */
export async function adjustBalance(
  tx: Tx,
  input: {
    customerId: string;
    amount: number;
    note: string;
    ownerId: string | null;
  },
  at: Date,
) {
  await tx.$queryRaw`SELECT id FROM control_customers WHERE id = ${input.customerId}::uuid FOR UPDATE`;
  const current = await tx.controlCustomer.findUniqueOrThrow({
    where: { id: input.customerId },
    select: { balance: true },
  });
  if (current.balance + input.amount < 0)
    throw new AppError(409, 'BALANCE_NEGATIVE', 'balanceNegative');
  const customer = await tx.controlCustomer.update({
    where: { id: input.customerId },
    data: { balance: { increment: input.amount } },
  });
  const txId = newTxId('ADJ', at);
  await tx.controlBalanceEntry.create({
    data: {
      customerId: input.customerId,
      kind: 'ADJUST',
      amount: input.amount,
      balanceAfter: customer.balance,
      txId,
      note: input.note,
      createdById: input.ownerId,
    },
  });
  await settleCustomer(tx, input.customerId, at);
  return { txId, balance: customer.balance };
}

/** Every customer with a tariff, settled (central server worker). */
export async function runBalanceCycle(db: Db, at: Date) {
  const customers = await db.controlCustomer.findMany({
    where: {
      OR: [{ tariffMonthly: { not: null } }, { billingState: { not: 'OFF' } }],
    },
    select: { id: true },
  });
  let charged = 0;
  for (const customer of customers)
    charged += (
      await db.$transaction((tx) => settleCustomer(tx, customer.id, at))
    ).charged;
  return { customers: customers.length, charged };
}

export function startBalanceWorker(
  services: Services,
  intervalMs = 10 * 60_000,
) {
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    runBalanceCycle(services.db, services.now?.() ?? new Date())
      .catch(() => services.logger.error('Customer balance worker failed'))
      .finally(() => {
        running = false;
      });
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  const first = setTimeout(tick, 20_000);
  first.unref();
  return () => {
    clearInterval(timer);
    clearTimeout(first);
  };
}

/**
 * What the restaurant's own Admin panel shows about its balance (sent in every signed
 * heartbeat answer, 1.19.0). Only this customer's figures and its latest ledger entries;
 * `asOf` (the centre's clock) lets the install ignore an older answer.
 */
export async function billingSnapshot(
  db: Db | Tx,
  customerId: string,
  at: Date,
) {
  const customer = await db.controlCustomer.findUnique({
    where: { id: customerId },
  });
  if (!customer) return null;
  const entries = await db.controlBalanceEntry.findMany({
    where: { customerId },
    orderBy: { createdAt: 'desc' },
    take: 30,
    select: {
      txId: true,
      kind: true,
      amount: true,
      balanceAfter: true,
      method: true,
      note: true,
      periodFrom: true,
      periodTo: true,
      createdAt: true,
    },
  });
  const view = billingView(customer, at);
  return {
    asOf: at.toISOString(),
    balance: view.balance,
    tariffMonthly: view.tariffMonthly,
    graceDays: view.graceDays,
    nextChargeAt: view.nextChargeAt?.toISOString() ?? null,
    state: view.state,
    warning: customer.billingWarning,
    monthsCovered: view.monthsCovered,
    entries: entries.map((entry) => ({
      txId: entry.txId,
      kind: entry.kind,
      amount: entry.amount,
      balanceAfter: entry.balanceAfter,
      method: entry.method,
      note: entry.note,
      periodFrom: entry.periodFrom?.toISOString() ?? null,
      periodTo: entry.periodTo?.toISOString() ?? null,
      at: entry.createdAt.toISOString(),
    })),
  };
}

export type BillingSnapshot = NonNullable<
  Awaited<ReturnType<typeof billingSnapshot>>
>;
