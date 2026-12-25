import type { Prisma } from '../../generated/prisma/client.js';
import { Router, type Request } from 'express';
import { z } from 'zod';
import { toDocx } from '../reports/export/docx.js';
import { toPdf } from '../reports/export/pdf.js';
import { toXlsx } from '../reports/export/xlsx.js';
import {
  buildZSnapshot,
  canSeeProfit,
  ensureZReport,
  nextZNumber,
  viewSnapshot,
  zReportDoc,
  type ZSnapshot,
} from './zreport.js';
import type { Services } from '../../context.js';
import type { Db, Tx } from '../../db.js';
import {
  AppError,
  errors,
  isUniqueViolation,
  parse,
} from '../../http/errors.js';
import { audit } from '../audit/audit.js';
import {
  notifyShiftClosed,
  notifyShiftOpened,
} from '../notifications/hooks.js';
import {
  getAuth,
  requireAuth,
  requirePermission,
  type AuthContext,
} from '../auth/session.js';
import { resolveBranch } from '../branches/access.js';
import { printZReport } from '../../printing/auto.js';
import { loadPrintRules, printPlan } from '../../printing/rules.js';

const amount = z.number().int().min(0).max(1_000_000_000);

/** Register identity: a registered device, or the signed-in user on a plain browser. */
export const registerKey = (auth: AuthContext) =>
  auth.deviceId ?? `user:${auth.userId}`;

export async function findOpenShift(
  db: Db | Tx,
  auth: AuthContext,
  branchId: string,
) {
  return db.cashShift.findFirst({
    where: {
      tenantId: auth.tenantId,
      branchId,
      registerKey: registerKey(auth),
      status: 'OPEN',
    },
  });
}

/** Totals for a shift; expected cash = opening + cash sales − cash refunds + movements. */
export async function shiftSummary(db: Db | Tx, shiftId: string) {
  const shift = await db.cashShift.findUniqueOrThrow({
    where: { id: shiftId },
  });
  const [payments, refunds, movements, orders] = await Promise.all([
    db.payment.groupBy({
      by: ['method'],
      where: { shiftId },
      _sum: { amount: true },
      _count: true,
    }),
    db.refund.groupBy({
      by: ['method'],
      where: { shiftId },
      _sum: { amount: true },
      _count: true,
    }),
    db.cashMovement.findMany({
      where: { shiftId },
      orderBy: { createdAt: 'asc' },
    }),
    db.payment.findMany({
      where: { shiftId },
      distinct: ['orderId'],
      select: { orderId: true },
    }),
  ]);
  const byMethod = (rows: typeof payments, method: string) =>
    rows.find((row) => row.method === method)?._sum.amount ?? 0;
  const movementTotal = movements.reduce(
    (sum, movement) => sum + movement.amount,
    0,
  );
  const expectedCash =
    shift.openingCash +
    byMethod(payments, 'CASH') -
    byMethod(refunds, 'CASH') +
    movementTotal;
  return {
    shift: {
      id: shift.id,
      branchId: shift.branchId,
      status: shift.status,
      openedAt: shift.openedAt,
      openedById: shift.openedById,
      closedAt: shift.closedAt,
      closedById: shift.closedById,
      openingCash: shift.openingCash,
      countedCash: shift.countedCash,
      variance: shift.variance,
      closeNote: shift.closeNote,
    },
    payments: payments.map((row) => ({
      method: row.method,
      amount: row._sum.amount ?? 0,
      count: row._count,
    })),
    refunds: refunds.map((row) => ({
      method: row.method,
      amount: row._sum.amount ?? 0,
      count: row._count,
    })),
    movements: movements.map((movement) => ({
      id: movement.id,
      amount: movement.amount,
      reason: movement.reason,
      createdAt: movement.createdAt,
    })),
    ordersPaid: orders.length,
    totalPayments: payments.reduce(
      (sum, row) => sum + (row._sum.amount ?? 0),
      0,
    ),
    totalRefunds: refunds.reduce((sum, row) => sum + (row._sum.amount ?? 0), 0),
    expectedCash:
      shift.status === 'CLOSED'
        ? (shift.expectedCash ?? expectedCash)
        : expectedCash,
  };
}

export function shiftsRouter(services: Services) {
  const { db } = services;
  const router = Router();
  const manage = [requireAuth(), requirePermission('shifts.manage')];
  const now = () => services.now?.() ?? new Date();

  router.get('/shifts/current', ...manage, async (req, res) => {
    const auth = getAuth(res);
    const { branchId } = parse(
      z.object({ branchId: z.uuid().optional() }),
      req.query,
    );
    const branch = await resolveBranch(db, auth, branchId);
    const shift = await findOpenShift(db, auth, branch.id);
    res.json({ shift: shift ? await shiftSummary(db, shift.id) : null });
  });

  router.post('/shifts/open', ...manage, async (req, res) => {
    const auth = getAuth(res);
    const input = parse(
      z.object({ branchId: z.uuid().optional(), openingCash: amount }),
      req.body,
    );
    const branch = await resolveBranch(db, auth, input.branchId);
    try {
      const shift = await db.$transaction(async (tx) => {
        const created = await tx.cashShift.create({
          data: {
            tenantId: auth.tenantId,
            branchId: branch.id,
            registerKey: registerKey(auth),
            deviceId: auth.deviceId,
            openedById: auth.userId,
            openingCash: input.openingCash,
          },
        });
        await audit(tx, req, {
          tenantId: auth.tenantId,
          branchId: branch.id,
          actorUserId: auth.userId,
          action: 'shift.open',
          entityType: 'shift',
          entityId: created.id,
          data: { openingCash: input.openingCash },
        });
        await notifyShiftOpened(tx, {
          id: created.id,
          tenantId: auth.tenantId,
          branchId: branch.id,
          cashier: auth.displayName,
          opening: input.openingCash,
        });
        return created;
      });
      res.status(201).json({ id: shift.id });
    } catch (error) {
      if (isUniqueViolation(error))
        throw new AppError(409, 'SHIFT_ALREADY_OPEN', 'shiftAlreadyOpen');
      throw error;
    }
  });

  // Pay-in (positive) or pay-out (negative) cash movement with a mandatory reason.
  router.post('/shifts/current/movements', ...manage, async (req, res) => {
    const auth = getAuth(res);
    const input = parse(
      z.object({
        branchId: z.uuid().optional(),
        amount: z
          .number()
          .int()
          .min(-1_000_000_000)
          .max(1_000_000_000)
          .refine((value) => value !== 0),
        reason: z.string().trim().min(3).max(200),
      }),
      req.body,
    );
    const branch = await resolveBranch(db, auth, input.branchId);
    await db.$transaction(async (tx) => {
      const shift = await findOpenShift(tx, auth, branch.id);
      if (!shift) throw new AppError(409, 'SHIFT_REQUIRED', 'shiftRequired');
      const movement = await tx.cashMovement.create({
        data: {
          tenantId: auth.tenantId,
          shiftId: shift.id,
          amount: input.amount,
          reason: input.reason,
          createdById: auth.userId,
        },
      });
      await audit(tx, req, {
        tenantId: auth.tenantId,
        branchId: branch.id,
        actorUserId: auth.userId,
        action: 'shift.cash_movement',
        entityType: 'shift',
        entityId: shift.id,
        data: {
          movementId: movement.id,
          amount: input.amount,
          reason: input.reason,
        },
      });
    });
    res.status(201).json({ ok: true });
  });

  router.post('/shifts/:id/close', ...manage, async (req, res) => {
    const auth = getAuth(res);
    const id = parse(z.uuid(), req.params.id);
    const input = parse(
      z.object({
        countedCash: amount,
        note: z.string().trim().max(500).nullable().optional(),
        // The same key on a retried request (timeout): the first result, no second close.
        idempotencyKey: z.string().trim().min(8).max(80).optional(),
      }),
      req.body,
    );
    const result = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM cash_shifts WHERE id = ${id}::uuid FOR UPDATE`;
      const shift = await tx.cashShift.findFirst({
        where: { id, tenantId: auth.tenantId },
        include: { zReport: { select: { id: true, number: true } } },
      });
      if (!shift) throw errors.notFound();
      await resolveBranch(tx, auth, shift.branchId);
      // Only the register's own session or a finance manager may close a shift.
      if (
        shift.registerKey !== registerKey(auth) &&
        !auth.permissions.has('finance.view')
      )
        throw errors.forbidden();
      if (shift.status !== 'OPEN') {
        // A retry of the very close that succeeded: the same answer, nothing new.
        if (
          input.idempotencyKey &&
          shift.closeRequestKey === input.idempotencyKey &&
          shift.closedById === auth.userId &&
          shift.zReport
        )
          return {
            expectedCash: shift.expectedCash ?? 0,
            variance: shift.variance ?? 0,
            reportId: shift.zReport.id,
            number: shift.zReport.number,
            replayed: true,
          };
        throw new AppError(409, 'INVALID_TRANSITION', 'invalidTransition');
      }
      const summary = await shiftSummary(tx, id);
      const variance = input.countedCash - summary.expectedCash;
      await tx.cashShift.update({
        where: { id },
        data: {
          status: 'CLOSED',
          closedAt: now(),
          closedById: auth.userId,
          expectedCash: summary.expectedCash,
          countedCash: input.countedCash,
          variance,
          closeNote: input.note ?? null,
          closeRequestKey: input.idempotencyKey ?? null,
        },
      });
      // The final Z-report: saved once, in the same transaction as the close.
      const number = await nextZNumber(tx, shift.branchId);
      const snapshot = await buildZSnapshot(tx, id, { number, now: now() });
      const report = await tx.zReport.create({
        data: {
          tenantId: auth.tenantId,
          branchId: shift.branchId,
          shiftId: id,
          number,
          data: snapshot as unknown as Prisma.InputJsonValue,
          createdById: auth.userId,
        },
      });
      await audit(tx, req, {
        tenantId: auth.tenantId,
        branchId: shift.branchId,
        actorUserId: auth.userId,
        action: 'shift.close',
        entityType: 'shift',
        entityId: id,
        data: {
          expectedCash: summary.expectedCash,
          countedCash: input.countedCash,
          variance,
          zReportId: report.id,
          zReportNumber: number,
        },
      });
      await notifyShiftClosed(tx, {
        id,
        tenantId: auth.tenantId,
        branchId: shift.branchId,
        cashier: auth.displayName,
        expected: summary.expectedCash,
        counted: input.countedCash,
        variance,
      });
      return {
        expectedCash: summary.expectedCash,
        variance,
        reportId: report.id,
        number,
        replayed: false,
      };
    });
    // Z-report on the network printer of the «Smena hisoboti» rule, once. Without such a
    // printer the screen prints it on the Kassa printer (or the browser) and reports back.
    let networkPrint: 'QUEUED' | 'NONE' | 'FAILED' = 'NONE';
    if (!result.replayed) {
      try {
        const job = await printZReport(services, result.reportId, {
          seq: 0,
          reprint: false,
        });
        if (job) {
          networkPrint = 'QUEUED';
          await recordPrint(req, auth, result.reportId, {
            kind: 'CLOSE',
            channel: 'NETWORK',
            status: 'QUEUED',
            printJobId: job.id,
          });
        }
      } catch {
        networkPrint = 'FAILED';
        services.logger.warn('Z-report network printing failed');
        await recordPrint(req, auth, result.reportId, {
          kind: 'CLOSE',
          channel: 'NETWORK',
          status: 'FAILED',
          error: 'Printer navbatiga qo‘yib bo‘lmadi',
        }).catch(() => {});
      }
    }
    res.json({ ...result, networkPrint });
  });

  /** One print attempt of a Z-report: its own row and an audit record. */
  async function recordPrint(
    req: Request,
    auth: AuthContext,
    reportId: string,
    entry: {
      kind: 'CLOSE' | 'REPRINT';
      channel: 'TERMINAL' | 'NETWORK' | 'BROWSER';
      status: 'OK' | 'FAILED' | 'QUEUED';
      error?: string | null;
      printJobId?: string | null;
    },
  ) {
    await db.$transaction(async (tx) => {
      const report = await tx.zReport.findFirstOrThrow({
        where: { id: reportId, tenantId: auth.tenantId },
        select: { id: true, branchId: true, shiftId: true, number: true },
      });
      await tx.zReportPrint.create({
        data: {
          tenantId: auth.tenantId,
          reportId,
          kind: entry.kind,
          channel: entry.channel,
          status: entry.status,
          error: entry.error?.slice(0, 300) ?? null,
          printJobId: entry.printJobId ?? null,
          actorUserId: auth.userId,
        },
      });
      await audit(tx, req, {
        tenantId: auth.tenantId,
        branchId: report.branchId,
        actorUserId: auth.userId,
        action:
          entry.kind === 'CLOSE'
            ? 'shift.zreport.print'
            : 'shift.zreport.reprint',
        outcome: entry.status === 'FAILED' ? 'FAILURE' : 'SUCCESS',
        entityType: 'shift',
        entityId: report.shiftId,
        data: {
          zReportId: report.id,
          number: report.number,
          channel: entry.channel,
          status: entry.status,
          ...(entry.error ? { error: entry.error.slice(0, 300) } : {}),
        },
      });
    });
  }

  /** The cashier of that shift (with shifts.manage) or a report viewer of the branch. */
  async function zAccess(auth: AuthContext, shiftId: string) {
    const shift = await db.cashShift.findFirst({
      where: { id: shiftId, tenantId: auth.tenantId },
    });
    if (!shift) throw errors.notFound();
    await resolveBranch(db, auth, shift.branchId);
    const own =
      (shift.openedById === auth.userId || shift.closedById === auth.userId) &&
      auth.permissions.has('shifts.manage');
    if (!own && !auth.permissions.has('reports.view')) throw errors.forbidden();
    if (shift.status !== 'CLOSED')
      throw new AppError(409, 'SHIFT_NOT_CLOSED', 'shiftNotClosed');
    return shift;
  }

  async function zView(auth: AuthContext, shiftId: string) {
    const shift = await zAccess(auth, shiftId);
    const report = await ensureZReport(db, shift.id, now());
    const prints = await db.zReportPrint.findMany({
      where: { reportId: report.id, tenantId: auth.tenantId },
      orderBy: { createdAt: 'asc' },
      take: 100,
    });
    const actors = await db.user.findMany({
      where: {
        tenantId: auth.tenantId,
        id: {
          in: prints.flatMap((row) =>
            row.actorUserId ? [row.actorUserId] : [],
          ),
        },
      },
      select: { id: true, displayName: true },
    });
    return {
      report,
      snapshot: report.data as unknown as ZSnapshot,
      prints: prints.map((row) => ({
        id: row.id,
        kind: row.kind,
        channel: row.channel,
        status: row.status,
        error: row.error,
        at: row.createdAt,
        by:
          actors.find((user) => user.id === row.actorUserId)?.displayName ??
          null,
      })),
    };
  }

  // The saved Z-report of a closed shift (rebuilt once for shifts closed before 1.20).
  router.get('/shifts/:id/z-report', requireAuth(), async (req, res) => {
    const auth = getAuth(res);
    const id = parse(z.uuid(), req.params.id);
    const { report, snapshot, prints } = await zView(auth, id);
    res.json({
      id: report.id,
      number: report.number,
      shiftId: report.shiftId,
      reconstructed: report.reconstructed,
      createdAt: report.createdAt,
      report: viewSnapshot(snapshot, auth),
      prints,
      printRule: printPlan(
        await loadPrintRules(db, auth.tenantId),
        'SHIFT_REPORT',
      ),
    });
  });

  const exportFormats = {
    xlsx: {
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      build: toXlsx,
    },
    docx: {
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      build: toDocx,
    },
    pdf: { mime: 'application/pdf', build: toPdf },
  } as const;

  // Excel, Word or PDF of exactly the saved snapshot.
  router.get('/shifts/:id/z-report/export', requireAuth(), async (req, res) => {
    const auth = getAuth(res);
    const id = parse(z.uuid(), req.params.id);
    const { format } = parse(
      z.object({ format: z.enum(['xlsx', 'docx', 'pdf']) }),
      req.query,
    );
    const { report, snapshot } = await zView(auth, id);
    const doc = zReportDoc(snapshot, {
      showProfit: canSeeProfit(auth),
      generatedAt: now(),
    });
    const kind = exportFormats[format];
    const file = await kind.build(doc);
    await audit(db, req, {
      tenantId: auth.tenantId,
      branchId: report.branchId,
      actorUserId: auth.userId,
      action: 'shift.zreport.export',
      entityType: 'shift',
      entityId: report.shiftId,
      data: { zReportId: report.id, number: report.number, format },
    });
    const day = (snapshot.closedAt ?? snapshot.openedAt).slice(0, 10);
    res
      .status(200)
      .set({
        'Content-Type': kind.mime,
        'Content-Disposition': `attachment; filename="z-hisobot-${report.number}-${day}.${format}"`,
        'Cache-Control': 'no-store',
      })
      .send(file);
  });

  // «Qayta chop etish»: the network printer of the rule when there is one (else the
  // screen prints on the Kassa printer and reports the result below).
  router.post(
    '/shifts/:id/z-report/reprint',
    requireAuth(),
    async (req, res) => {
      const auth = getAuth(res);
      const id = parse(z.uuid(), req.params.id);
      const { report } = await zView(auth, id);
      const seq =
        (await db.zReportPrint.count({
          where: { reportId: report.id, channel: 'NETWORK', kind: 'REPRINT' },
        })) + 1;
      let network: 'QUEUED' | 'NONE' = 'NONE';
      const job = await printZReport(services, report.id, {
        seq,
        reprint: true,
      });
      if (job) {
        network = 'QUEUED';
        await recordPrint(req, auth, report.id, {
          kind: 'REPRINT',
          channel: 'NETWORK',
          status: 'QUEUED',
          printJobId: job.id,
        });
      }
      res.json({ network });
    },
  );

  // What the Kassa application (or the browser) did with the print: saved and audited.
  router.post(
    '/shifts/:id/z-report/prints',
    requireAuth(),
    async (req, res) => {
      const auth = getAuth(res);
      const id = parse(z.uuid(), req.params.id);
      const input = parse(
        z.object({
          kind: z.enum(['CLOSE', 'REPRINT']),
          channel: z.enum(['TERMINAL', 'BROWSER']),
          ok: z.boolean(),
          error: z.string().trim().max(300).nullable().optional(),
        }),
        req.body,
      );
      const { report } = await zView(auth, id);
      await recordPrint(req, auth, report.id, {
        kind: input.kind,
        channel: input.channel,
        status: input.ok ? 'OK' : 'FAILED',
        error: input.ok ? null : (input.error ?? 'Chop etilmadi'),
      });
      res.status(201).json({ ok: true });
    },
  );

  // Z-hisobotlar: closed shifts of the branch with their saved report, newest first.
  router.get('/z-reports', requireAuth(), async (req, res) => {
    const auth = getAuth(res);
    if (
      !auth.permissions.has('shifts.manage') &&
      !auth.permissions.has('reports.view')
    )
      throw errors.forbidden();
    const query = parse(
      z.object({
        branchId: z.uuid().optional(),
        from: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
        to: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
        cashierId: z.uuid().optional(),
        number: z.coerce.number().int().min(1).optional(),
      }),
      req.query,
    );
    const branch = await resolveBranch(db, auth, query.branchId);
    // Day borders in the branch's timezone (dates as the restaurant sees them).
    const offset = (date: string) => {
      const probe = new Date(`${date}T12:00:00Z`);
      const local = new Date(
        probe.toLocaleString('en-US', { timeZone: branch.timezone }),
      );
      const utc = new Date(probe.toLocaleString('en-US', { timeZone: 'UTC' }));
      return new Date(
        new Date(`${date}T00:00:00Z`).getTime() -
          (local.getTime() - utc.getTime()),
      );
    };
    const from = query.from ? offset(query.from) : undefined;
    const to = query.to
      ? new Date(offset(query.to).getTime() + 86_400_000)
      : undefined;
    const reportsViewer = auth.permissions.has('reports.view');
    const shifts = await db.cashShift.findMany({
      where: {
        tenantId: auth.tenantId,
        branchId: branch.id,
        status: 'CLOSED',
        ...(from || to
          ? {
              closedAt: {
                ...(from ? { gte: from } : {}),
                ...(to ? { lt: to } : {}),
              },
            }
          : {}),
        ...(query.cashierId ? { openedById: query.cashierId } : {}),
        ...(query.number ? { zReport: { number: query.number } } : {}),
        ...(reportsViewer
          ? {}
          : { OR: [{ openedById: auth.userId }, { closedById: auth.userId }] }),
      },
      include: {
        zReport: {
          select: {
            id: true,
            number: true,
            reconstructed: true,
            createdAt: true,
            prints: {
              orderBy: { createdAt: 'desc' },
              take: 1,
              select: { status: true, channel: true, createdAt: true },
            },
          },
        },
      },
      orderBy: { closedAt: 'desc' },
      take: 200,
    });
    const users = await db.user.findMany({
      where: {
        tenantId: auth.tenantId,
        id: {
          in: [
            ...new Set(
              shifts.flatMap((shift) =>
                [shift.openedById, shift.closedById].filter(
                  (value): value is string => !!value,
                ),
              ),
            ),
          ],
        },
      },
      select: { id: true, displayName: true },
    });
    const names = new Map(users.map((user) => [user.id, user.displayName]));
    const totals = await db.payment.groupBy({
      by: ['shiftId'],
      where: { shiftId: { in: shifts.map((shift) => shift.id) } },
      _sum: { amount: true },
      _count: true,
    });
    res.json({
      branch: { id: branch.id, name: branch.name },
      reports: shifts.map((shift) => {
        const paid = totals.find((row) => row.shiftId === shift.id);
        const last = shift.zReport?.prints[0] ?? null;
        return {
          shiftId: shift.id,
          reportId: shift.zReport?.id ?? null,
          number: shift.zReport?.number ?? null,
          reconstructed: shift.zReport?.reconstructed ?? false,
          openedAt: shift.openedAt,
          closedAt: shift.closedAt,
          openedBy: names.get(shift.openedById) ?? null,
          closedBy: shift.closedById
            ? (names.get(shift.closedById) ?? null)
            : null,
          totalPayments: paid?._sum.amount ?? 0,
          payments: paid?._count ?? 0,
          countedCash: shift.countedCash,
          variance: shift.variance,
          lastPrint: last
            ? { status: last.status, channel: last.channel, at: last.createdAt }
            : null,
        };
      }),
      cashiers: reportsViewer
        ? (
            await db.user.findMany({
              where: {
                tenantId: auth.tenantId,
                id: {
                  in: (
                    await db.cashShift.findMany({
                      where: { tenantId: auth.tenantId, branchId: branch.id },
                      distinct: ['openedById'],
                      select: { openedById: true },
                    })
                  ).map((row) => row.openedById),
                },
              },
              select: { id: true, displayName: true },
              orderBy: { displayName: 'asc' },
            })
          ).map((user) => ({ id: user.id, name: user.displayName }))
        : [],
    });
  });

  router.get('/shifts', requireAuth(), async (req, res) => {
    const auth = getAuth(res);
    if (
      !auth.permissions.has('shifts.manage') &&
      !auth.permissions.has('reports.view')
    )
      throw errors.forbidden();
    const { branchId } = parse(
      z.object({ branchId: z.uuid().optional() }),
      req.query,
    );
    const branch = await resolveBranch(db, auth, branchId);
    // Cashiers see their own register; report viewers see the branch.
    const shifts = await db.cashShift.findMany({
      where: {
        tenantId: auth.tenantId,
        branchId: branch.id,
        ...(auth.permissions.has('reports.view')
          ? {}
          : { openedById: auth.userId }),
      },
      orderBy: { openedAt: 'desc' },
      take: 50,
    });
    const users = await db.user.findMany({
      where: {
        id: {
          in: [
            ...new Set(
              shifts.flatMap((shift) => [
                shift.openedById,
                shift.closedById ?? shift.openedById,
              ]),
            ),
          ],
        },
      },
      select: { id: true, displayName: true },
    });
    const names = new Map(users.map((user) => [user.id, user.displayName]));
    res.json({
      shifts: shifts.map((shift) => ({
        id: shift.id,
        status: shift.status,
        openedAt: shift.openedAt,
        closedAt: shift.closedAt,
        openedBy: names.get(shift.openedById) ?? null,
        openingCash: shift.openingCash,
        expectedCash: shift.expectedCash,
        countedCash: shift.countedCash,
        variance: shift.variance,
      })),
    });
  });

  // Z-report data for printing at shift close.
  router.get('/shifts/:id/report', requireAuth(), async (req, res) => {
    const auth = getAuth(res);
    const id = parse(z.uuid(), req.params.id);
    const shift = await db.cashShift.findFirst({
      where: { id, tenantId: auth.tenantId },
    });
    if (!shift) throw errors.notFound();
    await resolveBranch(db, auth, shift.branchId);
    const own =
      shift.openedById === auth.userId && auth.permissions.has('shifts.manage');
    if (!own && !auth.permissions.has('reports.view')) throw errors.forbidden();
    const [summary, branch, tenant, users] = await Promise.all([
      shiftSummary(db, id),
      db.branch.findUniqueOrThrow({ where: { id: shift.branchId } }),
      db.tenant.findUniqueOrThrow({
        where: { id: auth.tenantId },
        include: { profile: true },
      }),
      db.user.findMany({
        where: {
          id: { in: [shift.openedById, shift.closedById ?? shift.openedById] },
        },
        select: { id: true, displayName: true },
      }),
    ]);
    const names = new Map(users.map((user) => [user.id, user.displayName]));
    res.json({
      ...summary,
      business: {
        name: tenant.name,
        legalName: tenant.profile?.legalName ?? null,
        taxId: tenant.profile?.taxId ?? null,
      },
      branch: { name: branch.name, address: branch.address },
      openedBy: names.get(shift.openedById) ?? null,
      closedBy: shift.closedById ? (names.get(shift.closedById) ?? null) : null,
      // Smena hisoboti rule: on/off and copies for the printed page.
      printRule: printPlan(
        await loadPrintRules(db, auth.tenantId),
        'SHIFT_REPORT',
      ),
    });
  });

  return router;
}
