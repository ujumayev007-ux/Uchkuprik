import { Router } from 'express';
import { z } from 'zod';
import type { Services } from '../../context.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { errors, parse } from '../../http/errors.js';
import {
  getAuth,
  requireAuth,
  requirePermission,
  requirePlatformAdmin,
} from '../auth/session.js';
import type { ReportDoc, SectionKey } from '../reports/document.js';
import { toDocx } from '../reports/export/docx.js';
import { toPdf } from '../reports/export/pdf.js';
import { toXlsx } from '../reports/export/xlsx.js';
import { audit } from './audit.js';
import { actionLabels } from './labels.js';

const query = z.object({
  // A full action ("menu.product.update") or its module ("menu" / "menu.product").
  action: z.string().trim().max(60).optional(),
  actorUserId: z.uuid().optional(),
  orderNumber: z.coerce.number().int().min(1).max(1_000_000).optional(),
  entityId: z.string().trim().max(60).optional(),
  entityType: z.string().trim().max(60).optional(),
  outcome: z.enum(['SUCCESS', 'DENIED', 'FAILURE']).optional(),
  // Role key of the actor at the time (owner, admin, cashier, waiter, kitchen...).
  role: z
    .string()
    .trim()
    .regex(/^[a-z0-9_-]{2,40}$/)
    .optional(),
  branchId: z.uuid().optional(),
  // Registered device (terminal) the action came from.
  deviceId: z.uuid().optional(),
  // A cash shift: its opening to its closing (or now).
  shiftId: z.uuid().optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  before: z.coerce.bigint().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const exportQuery = query.extend({
  format: z.enum(['xlsx', 'pdf', 'docx']),
  limit: z.coerce.number().int().min(1).max(5000).default(5000),
});

const formats = {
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

// Module of an action (its first part) in Uzbek, for filters and reports.
export const moduleLabels: Record<string, string> = {
  auth: 'Kirish va xavfsizlik',
  user: 'Xodimlar',
  role: 'Rollar va ruxsatlar',
  menu: 'Menyu',
  order: 'Buyurtmalar',
  orders: 'Buyurtmalar',
  payment: 'To‘lovlar',
  payments: 'To‘lovlar',
  inventory: 'Ombor',
  purchase: 'Bozorlik va xaridlar',
  purchases: 'Bozorlik va xaridlar',
  supplier: 'Ta’minotchilar',
  printer: 'Printerlar',
  printing: 'Printerlar',
  print: 'Printerlar',
  receipt: 'Cheklar',
  table: 'Zal va stollar',
  room: 'Zal va stollar',
  shift: 'Smena',
  device: 'Qurilmalar',
  devices: 'Qurilmalar',
  control: 'Dastur egasi (Owner)',
  settings: 'Sozlamalar',
  report: 'Hisobotlar',
  reports: 'Hisobotlar',
  replication: 'Sinxronlash',
  telegram: 'Telegram',
  notification: 'Xabarnomalar',
  kitchen: 'Oshxona',
  audit: 'Audit',
  backup: 'Zaxira nusxalar',
  billing: 'Balans va tarif',
  discount: 'Chegirmalar',
};
const outcomeLabels = {
  SUCCESS: 'Muvaffaqiyatli',
  FAILURE: 'Xato',
  DENIED: 'Rad etilgan',
} as const;

/** "2026-12-21 14:05:09" in the restaurant's time zone. */
function localDateTime(value: Date, timezone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(value);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`;
}

const brief = (value: unknown) => {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > 300 ? `${text.slice(0, 297)}…` : text;
};

export function auditRouter(services: Services) {
  const { db } = services;
  const router = Router();

  const where = async (
    tenantId: string | undefined,
    input: z.infer<typeof query>,
  ): Promise<Prisma.AuditLogWhereInput> => {
    // Order numbers repeat daily: match every order of the tenant with that number.
    const orderIds =
      input.orderNumber && tenantId
        ? (
            await db.order.findMany({
              where: { tenantId, number: input.orderNumber },
              select: { id: true },
              take: 200,
            })
          ).map((order) => order.id)
        : null;
    // Role: rows recorded with that role, or by an employee who holds it (sign-ins and
    // other actions taken before a session existed carry no roles).
    const roleUserIds =
      input.role && tenantId
        ? (
            await db.user.findMany({
              where: {
                tenantId,
                roles: { some: { role: { systemKey: input.role } } },
              },
              select: { id: true },
              take: 2000,
            })
          ).map((user) => user.id)
        : null;
    const sessionIds = input.deviceId
      ? (
          await db.session.findMany({
            where: {
              deviceId: input.deviceId,
              ...(tenantId ? { tenantId } : {}),
            },
            select: { id: true },
            take: 5000,
          })
        ).map((session) => session.id)
      : null;
    const shift =
      input.shiftId && tenantId
        ? await db.cashShift.findFirst({
            where: { id: input.shiftId, tenantId },
            select: { openedAt: true, closedAt: true },
          })
        : null;
    if (input.shiftId && !shift) throw errors.notFound();
    const from = shift?.openedAt ?? input.from;
    const to = shift ? (shift.closedAt ?? new Date()) : input.to;
    return {
      ...(tenantId ? { tenantId } : {}),
      ...(input.action ? { action: { startsWith: input.action } } : {}),
      ...(input.actorUserId ? { actorUserId: input.actorUserId } : {}),
      ...(input.outcome ? { outcome: input.outcome } : {}),
      ...(input.entityType ? { entityType: input.entityType } : {}),
      ...(input.branchId ? { branchId: input.branchId } : {}),
      ...(input.role
        ? {
            OR: [
              { roles: { contains: input.role } },
              ...(roleUserIds?.length
                ? [{ actorUserId: { in: roleUserIds } }]
                : []),
            ],
          }
        : {}),
      ...(sessionIds ? { sessionId: { in: sessionIds } } : {}),
      ...(orderIds
        ? { entityId: { in: orderIds } }
        : input.entityId
          ? { entityId: input.entityId }
          : {}),
      ...(from || to
        ? {
            createdAt: {
              ...(from ? { gte: from } : {}),
              ...(to ? { lte: to } : {}),
            },
          }
        : {}),
      ...(input.before ? { id: { lt: input.before } } : {}),
    };
  };

  const list = async (
    tenantId: string | undefined,
    input: z.infer<typeof query>,
  ) => {
    const rows = await db.auditLog.findMany({
      where: await where(tenantId, input),
      orderBy: { id: 'desc' },
      take: input.limit,
    });
    const actorIds = [
      ...new Set(
        rows.map((row) => row.actorUserId).filter((id) => id !== null),
      ),
    ];
    const sessionIds = [
      ...new Set(rows.map((row) => row.sessionId).filter((id) => id !== null)),
    ];
    const branchIds = [
      ...new Set(rows.map((row) => row.branchId).filter((id) => id !== null)),
    ];
    const [actors, sessions, branches] = await Promise.all([
      db.user.findMany({
        where: { id: { in: actorIds } },
        select: { id: true, displayName: true },
      }),
      db.session.findMany({
        where: { id: { in: sessionIds } },
        select: {
          id: true,
          deviceId: true,
          device: { select: { id: true, name: true } },
        },
      }),
      db.branch.findMany({
        where: { id: { in: branchIds } },
        select: { id: true, name: true },
      }),
    ]);
    const names = new Map(actors.map((actor) => [actor.id, actor.displayName]));
    const bySession = new Map(sessions.map((session) => [session.id, session]));
    const branchName = new Map(
      branches.map((branch) => [branch.id, branch.name]),
    );
    return {
      entries: rows.map((row) => {
        const session = row.sessionId ? bySession.get(row.sessionId) : null;
        const data =
          row.data && typeof row.data === 'object' && !Array.isArray(row.data)
            ? (row.data as Record<string, unknown>)
            : null;
        return {
          id: row.id.toString(),
          action: row.action,
          module: row.action.split('.')[0] ?? row.action,
          outcome: row.outcome,
          entityType: row.entityType,
          entityId: row.entityId,
          branchId: row.branchId,
          branchName: row.branchId
            ? (branchName.get(row.branchId) ?? null)
            : null,
          actorUserId: row.actorUserId,
          actorName: row.actorUserId
            ? (names.get(row.actorUserId) ?? null)
            : null,
          data: row.data,
          // Old and new values when the action recorded them.
          before: data && 'before' in data ? data.before : null,
          after: data && 'after' in data ? data.after : null,
          error:
            row.outcome !== 'SUCCESS' && data
              ? (data.reason ?? data.error ?? data.code ?? null)
              : null,
          ipAddress: row.ipAddress,
          roles: row.roles,
          session: row.sessionId ? row.sessionId.slice(-6) : null,
          deviceId: session?.device?.id ?? session?.deviceId ?? null,
          deviceName: session?.device?.name ?? null,
          createdAt: row.createdAt,
        };
      }),
      nextBefore:
        rows.length === input.limit ? rows.at(-1)!.id.toString() : null,
    };
  };

  router.get(
    '/audit-logs',
    requireAuth(),
    requirePermission('audit.view'),
    async (req, res) => {
      res.json(await list(getAuth(res).tenantId, parse(query, req.query)));
    },
  );

  /**
   * The audit report as Excel, PDF or Word: Uzbek title, period, filters, totals and the
   * person who made it. Making it is itself recorded (Owner access included).
   */
  router.get(
    '/audit-logs/export',
    requireAuth(),
    requirePermission('audit.view'),
    async (req, res) => {
      const auth = getAuth(res);
      const input = parse(exportQuery, req.query);
      const { entries } = await list(auth.tenantId, input);
      const [tenant, me, actorFilter, branchFilter] = await Promise.all([
        db.tenant.findUnique({
          where: { id: auth.tenantId },
          select: { name: true },
        }),
        db.user.findUnique({
          where: { id: auth.userId },
          select: { displayName: true },
        }),
        input.actorUserId
          ? db.user.findUnique({
              where: { id: input.actorUserId },
              select: { displayName: true },
            })
          : null,
        input.branchId
          ? db.branch.findUnique({
              where: { id: input.branchId },
              select: { name: true, timezone: true },
            })
          : null,
      ]);
      const timezone = branchFilter?.timezone ?? 'Asia/Tashkent';
      const day = (value: Date) => localDateTime(value, timezone).slice(0, 10);
      const filters = [
        input.action
          ? `Amal / modul: ${actionLabels[input.action] ?? moduleLabels[input.action] ?? input.action}`
          : null,
        actorFilter ? `Xodim: ${actorFilter.displayName}` : null,
        input.role ? `Rol: ${input.role}` : null,
        input.outcome ? `Natija: ${outcomeLabels[input.outcome]}` : null,
        input.entityType ? `Obyekt turi: ${input.entityType}` : null,
        branchFilter ? `Filial: ${branchFilter.name}` : null,
        input.deviceId ? `Qurilma: ${input.deviceId.slice(-6)}` : null,
        input.orderNumber ? `Buyurtma №${input.orderNumber}` : null,
        input.shiftId ? `Smena: ${input.shiftId.slice(-6)}` : null,
      ].filter((value): value is string => value !== null);
      const period =
        input.from || input.to
          ? `${input.from ? day(input.from) : '…'} — ${input.to ? day(input.to) : '…'}`
          : entries.length
            ? `${day(entries.at(-1)!.createdAt)} — ${day(entries[0]!.createdAt)}`
            : day(new Date());
      const count = (outcome: keyof typeof outcomeLabels) =>
        entries.filter((entry) => entry.outcome === outcome).length;
      const byModule = new Map<string, number>();
      for (const entry of entries)
        byModule.set(entry.module, (byModule.get(entry.module) ?? 0) + 1);
      const text = (label: string, key: string) => ({
        key,
        label,
        align: 'left' as const,
        kind: 'text' as const,
      });
      const doc: ReportDoc = {
        title: 'Audit hisoboti',
        restaurant: tenant?.name ?? '',
        branch: branchFilter?.name ?? 'Barcha filiallar',
        period,
        generatedAt: `${localDateTime(new Date(), timezone)} · Tuzdi: ${me?.displayName ?? ''}`,
        filters,
        notes: [
          `Jami yozuvlar: ${entries.length}${entries.length >= input.limit ? ` (birinchi ${input.limit} ta)` : ''}`,
          `Muvaffaqiyatli: ${count('SUCCESS')} · Rad etilgan: ${count('DENIED')} · Xato: ${count('FAILURE')}`,
        ],
        sections: [
          {
            // Audit sections are not report sections; exporters only show their title.
            key: 'audit-modules' as SectionKey,
            title: 'Modullar bo‘yicha',
            columns: [
              { ...text('Modul', 'module'), fixed: true },
              { key: 'count', label: 'Soni', align: 'right', kind: 'int' },
            ],
            rows: [...byModule.entries()]
              .sort((a, b) => b[1] - a[1])
              .map(([module, total]) => ({
                module: moduleLabels[module] ?? module,
                count: total,
              })),
            totals: { module: 'Jami', count: entries.length },
          },
          {
            key: 'audit-entries' as SectionKey,
            title: 'Amallar',
            columns: [
              { ...text('Vaqt', 'time'), fixed: true },
              text('Xodim', 'actor'),
              text('Rol', 'role'),
              text('Modul', 'module'),
              text('Amal', 'action'),
              text('Obyekt', 'object'),
              text('Eski qiymat', 'before'),
              text('Yangi qiymat', 'after'),
              text('Qurilma', 'device'),
              text('IP', 'ip'),
              text('Natija', 'outcome'),
            ],
            rows: entries.map((entry) => ({
              time: localDateTime(entry.createdAt, timezone),
              actor: entry.actorName ?? 'Tizim',
              role: entry.roles ?? '',
              module: moduleLabels[entry.module] ?? entry.module,
              action: actionLabels[entry.action] ?? entry.action,
              object: [entry.entityType, entry.entityId?.slice(-8)]
                .filter(Boolean)
                .join(' '),
              before: brief(entry.before),
              after: brief(entry.after ?? (entry.before ? null : entry.data)),
              device:
                entry.deviceName ?? (entry.session ? `#${entry.session}` : ''),
              ip: entry.ipAddress ?? '',
              outcome: `${outcomeLabels[entry.outcome as keyof typeof outcomeLabels] ?? entry.outcome}${entry.error ? `: ${brief(entry.error)}` : ''}`,
            })),
          },
        ],
      };
      const format = formats[input.format];
      const file = await format.build(doc);
      await audit(db, req, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'audit.export',
        entityType: 'report',
        data: { format: input.format, rows: entries.length, filters },
      });
      const stamp = period.replace(/[^0-9-]+/g, '_');
      res
        .status(200)
        .set({
          'Content-Type': format.mime,
          'Content-Disposition': `attachment; filename="audit-${stamp}.${input.format}"`,
          'Cache-Control': 'no-store',
        })
        .send(file);
    },
  );

  // Platform operators see security events across tenants for incident response.
  router.get(
    '/platform/audit-logs',
    requireAuth(),
    requirePlatformAdmin(),
    async (req, res) => {
      res.json(await list(undefined, parse(query, req.query)));
    },
  );

  return router;
}
