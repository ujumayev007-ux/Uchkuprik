import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import type { Services } from '../../context.js';
import type { Db, Tx } from '../../db.js';
import type {
  ControlActivation,
  ControlCustomer,
  ControlLicense,
  Prisma,
} from '../../generated/prisma/client.js';
import {
  AppError,
  errors,
  isUniqueViolation,
  parse,
} from '../../http/errors.js';
import { planFeatures } from '../billing/entitlements.js';
import {
  adjustBalance,
  billingView,
  settleCustomer,
  topUp,
} from './balance.js';
import { catalogByKey } from './catalog.js';
import { compareVersions, timing } from './grant.js';
import { loadPolicy } from './issue.js';
import { generateLicenseKey } from './keys.js';
import {
  controlAudit,
  getOwner,
  loadOwner,
  requireOwner,
  requireOwnerReauth,
} from './owner.js';
import { defaultNetwork, normalizeNetwork } from './network.js';
import { sanitizeFeatures } from './policy.js';
import { clearPolicyCache } from './view.js';
import { signDocument } from './keys.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBackup, verifyBackup } from '../../lib/backup.js';

const paramValues = z.record(
  z.string().max(40),
  z.union([z.number(), z.string().max(40), z.boolean()]),
);

const DAY = 86_400_000;

/** Drops undefined values (exactOptionalPropertyTypes-safe update payloads). */
function defined<T extends Record<string, unknown>>(value: T) {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined),
  ) as { [K in keyof T]: Exclude<T[K], undefined> };
}

/** End of a calendar day in Tashkent (UTC+5): a licence is valid through its last day. */
export function endOfDay(date: string): Date {
  return new Date(`${date}T23:59:59.999+05:00`);
}

function addMonths(from: Date, months: number): Date {
  const result = new Date(from.getTime());
  result.setUTCMonth(result.getUTCMonth() + months);
  return result;
}

export type Presence = 'ONLINE' | 'OFFLINE' | 'BLOCKED' | 'NEVER';

export type BlockReason = 'CUSTOMER' | 'LICENSE' | 'DEVICE';

/**
 * Why a customer's restaurant is blocked right now: the customer itself was stopped,
 * a licence was suspended, or a computer was blocked. (Replaced or revoked computers
 * and revoked licences are not blocks: they are not undone by unblocking.)
 */
export function blockReasons(input: {
  status: string;
  licenses: { status: string }[];
  activations: { status: string }[];
}): BlockReason[] {
  const reasons: BlockReason[] = [];
  if (input.status !== 'ACTIVE') reasons.push('CUSTOMER');
  if (input.licenses.some((license) => license.status === 'SUSPENDED'))
    reasons.push('LICENSE');
  if (input.activations.some((activation) => activation.status === 'BLOCKED'))
    reasons.push('DEVICE');
  return reasons;
}

export function presenceOf(
  activation: Pick<ControlActivation, 'status' | 'lastHeartbeatAt'>,
  at: Date,
): Presence {
  if (activation.status !== 'ACTIVE') return 'BLOCKED';
  if (!activation.lastHeartbeatAt) return 'NEVER';
  return at.getTime() - activation.lastHeartbeatAt.getTime() <=
    timing.presenceWindowMs
    ? 'ONLINE'
    : 'OFFLINE';
}

type Command =
  | {
      id: string;
      type: 'terminate_sessions';
      scope: string;
      username?: string;
      issuedAt: string;
    }
  | {
      id: string;
      type: 'device_approval';
      localId: string;
      approve: boolean;
      issuedAt: string;
    }
  // Switch a terminal on again (e.g. after the 7-day inactivity block) or off.
  | {
      id: string;
      type: 'device_switch';
      localId: string;
      enable: boolean;
      issuedAt: string;
    }
  // The install makes a new device key and registers it (PENDING until approved).
  | { id: string; type: 'reset_identity'; issuedAt: string }
  // Owner → Xodimlar: unlock an employee after wrong passwords / PINs.
  | { id: string; type: 'unlock_user'; localId: string; issuedAt: string }
  // Owner → Akkauntlar (1.19.0): a temporary password's hash only (shown once to the
  // Owner, never stored here in plain text), sessions, account on/off, sign-in devices.
  | {
      id: string;
      type: 'reset_password';
      localId: string;
      hash: string;
      issuedAt: string;
    }
  | { id: string; type: 'revoke_sessions'; localId: string; issuedAt: string }
  | {
      id: string;
      type: 'set_status';
      localId: string;
      enable: boolean;
      reason?: string;
      issuedAt: string;
    }
  | {
      id: string;
      type: 'login_device';
      localId: string;
      deviceId: string;
      action: 'revoke' | 'block' | 'reopen';
      reason?: string;
      issuedAt: string;
    }
  // The install asks its Admin before renaming the Windows computer.
  | {
      id: string;
      type: 'rename_host';
      requestId: string;
      name: string;
      issuedAt: string;
    };

export type CommandInput = Command extends infer C
  ? C extends Command
    ? Omit<C, 'id' | 'issuedAt'>
    : never
  : never;

// NetBIOS rules for a Windows computer name.
const HOSTNAME = /^(?!\d+$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,13}[A-Za-z0-9])?$/;

export async function queueCommand(
  tx: Db | Tx,
  activationId: string,
  command: CommandInput,
  at: Date,
) {
  const row = await tx.controlActivation.findUniqueOrThrow({
    where: { id: activationId },
    select: { pendingCommands: true },
  });
  const list = Array.isArray(row.pendingCommands)
    ? (row.pendingCommands as Command[])
    : [];
  list.push({ ...command, id: randomUUID(), issuedAt: at.toISOString() });
  await tx.controlActivation.update({
    where: { id: activationId },
    data: {
      pendingCommands: list.slice(-20) as unknown as Prisma.InputJsonValue,
    },
  });
}

const licenseTerms = z.object({
  maxInstalls: z.number().int().min(1).max(100).default(1),
  maxDevices: z.number().int().min(1).max(1000).nullable().default(null),
  maxBranches: z.number().int().min(1).max(1000).nullable().default(null),
  maxUsers: z.number().int().min(1).max(10_000).nullable().default(null),
  features: z.array(z.enum(planFeatures)).default([...planFeatures]),
  note: z.string().trim().max(500).nullable().default(null),
});

function licenseView(license: ControlLicense, at: Date) {
  const daysLeft = Math.ceil(
    (license.expiresAt.getTime() - at.getTime()) / DAY,
  );
  return {
    id: license.id,
    keyHint: license.keyHint,
    status: license.status,
    startsAt: license.startsAt,
    expiresAt: license.expiresAt,
    daysLeft: Math.max(daysLeft, 0),
    expired: daysLeft <= 0,
    maxInstalls: license.maxInstalls,
    maxDevices: license.maxDevices,
    maxBranches: license.maxBranches,
    maxUsers: license.maxUsers,
    features: license.features,
    note: license.note,
    renewedAt: license.renewedAt,
    createdAt: license.createdAt,
    trial: license.trialHours !== null,
    trialHours: license.trialHours,
    trialStartedAt: license.trialStartedAt,
    // A trial key that was never used has not started its clock yet.
    trialWaiting:
      license.trialHours !== null && license.trialStartedAt === null,
  };
}

export function deviceView(
  activation: ControlActivation & {
    customer?: Pick<ControlCustomer, 'name'>;
    terminals?: {
      id: string;
      localId: string;
      name: string;
      branchName: string | null;
      panel: string;
      status: string;
      appVersion: string | null;
      model: string | null;
      os: string | null;
      lastSeenAt: Date | null;
      lastIp: string | null;
      currentUser: string | null;
      blockedReason?: string | null;
      activeMinutes?: number;
    }[];
  },
  at: Date,
) {
  const idleDays = (last: Date | null) =>
    last ? Math.floor((at.getTime() - last.getTime()) / DAY) : null;
  return {
    id: activation.id,
    customerId: activation.customerId,
    customerName: activation.customer?.name ?? null,
    licenseId: activation.licenseId,
    deviceName: activation.deviceName,
    // Owner's name for the computer; the Windows name as reported, kept apart.
    displayName: activation.displayName,
    ownerNote: activation.ownerNote,
    remoteAllowed: activation.remoteAllowed,
    remoteCode: activation.remoteCode,
    hostname: activation.hostname,
    // FastFood application Device ID (the device key's fingerprint).
    deviceId: activation.fingerprint,
    installId: activation.installId,
    capabilities: activation.capabilities,
    hostRename: activation.hostRename,
    replacedAt: activation.replacedAt,
    archivedAt: activation.archivedAt,
    model: activation.model,
    os: activation.os,
    platform: activation.platform,
    appVersion: activation.appVersion,
    branchName: activation.branchName,
    status: activation.status,
    presence: presenceOf(activation, at),
    activatedAt: activation.activatedAt,
    // Hours online (heartbeats) and whole days since the last contact.
    activeHours: Math.round((activation.activeMinutes / 60) * 10) / 10,
    idleDays: idleDays(activation.lastHeartbeatAt),
    lastHeartbeatAt: activation.lastHeartbeatAt,
    // Network address as seen by the server; never a physical location.
    lastIp: activation.lastIp,
    currentUser: activation.currentUser,
    stats: activation.stats,
    blockedReason: activation.blockedReason,
    terminals: (activation.terminals ?? []).map((terminal) => ({
      ...terminal,
      activeHours: Math.round(((terminal.activeMinutes ?? 0) / 60) * 10) / 10,
      idleDays: idleDays(terminal.lastSeenAt),
      blockedReason: terminal.blockedReason ?? null,
      presence:
        terminal.status === 'PENDING'
          ? 'PENDING'
          : terminal.status !== 'ACTIVE' || terminal.blockedReason
            ? 'BLOCKED'
            : terminal.lastSeenAt &&
                at.getTime() - terminal.lastSeenAt.getTime() <=
                  timing.presenceWindowMs * 2
              ? 'ONLINE'
              : 'OFFLINE',
    })),
  };
}

/** Owner-facing management API: customers, licences, payments, devices, policy. */
export function manageRouter(services: Services) {
  const { db } = services;
  const router = Router();
  const now = () => services.now?.() ?? new Date();
  const authed = [loadOwner(services), requireOwner()];
  const sensitive = [...authed, requireOwnerReauth(services)];
  const idParam = (value: unknown) => parse(z.uuid(), value);

  router.get('/control/overview', ...authed, async (_req, res) => {
    const at = now();
    const soon = new Date(at.getTime() + 7 * DAY);
    const [customers, licenses, expiring, activations, conflicts, billing] =
      await Promise.all([
        db.controlCustomer.count({ where: { status: 'ACTIVE' } }),
        db.controlLicense.count({
          where: { status: 'ACTIVE', expiresAt: { gt: at } },
        }),
        db.controlLicense.count({
          where: { status: 'ACTIVE', expiresAt: { gt: at, lte: soon } },
        }),
        db.controlActivation.findMany({
          select: { status: true, lastHeartbeatAt: true },
        }),
        db.controlSyncOp.count({ where: { status: 'CONFLICT' } }),
        db.controlCustomer.groupBy({
          by: ['billingState'],
          _count: true,
          _sum: { balance: true },
        }),
      ]);
    const presence = { ONLINE: 0, OFFLINE: 0, BLOCKED: 0, NEVER: 0 };
    for (const activation of activations)
      presence[presenceOf(activation, at)]++;
    res.json({
      customers,
      activeLicenses: licenses,
      expiringSoon: expiring,
      devices: presence,
      syncConflicts: conflicts,
      billing: {
        low: billing.find((row) => row.billingState === 'LOW')?._count ?? 0,
        grace: billing.find((row) => row.billingState === 'GRACE')?._count ?? 0,
        blocked:
          billing.find((row) => row.billingState === 'BLOCKED')?._count ?? 0,
        totalBalance: billing.reduce(
          (sum, row) => sum + (row._sum.balance ?? 0),
          0,
        ),
      },
    });
  });

  // ---- customers ------------------------------------------------------------

  router.get('/control/customers', ...authed, async (_req, res) => {
    const at = now();
    const customers = await db.controlCustomer.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        licenses: { orderBy: { createdAt: 'desc' } },
        activations: {
          select: { status: true, lastHeartbeatAt: true, appVersion: true },
        },
        branches: { select: { id: true } },
      },
    });
    res.json({
      customers: customers.map((customer) => {
        const license =
          customer.licenses.find((item) => item.status === 'ACTIVE') ??
          customer.licenses[0] ??
          null;
        const presence = { ONLINE: 0, OFFLINE: 0, BLOCKED: 0, NEVER: 0 };
        for (const activation of customer.activations)
          presence[presenceOf(activation, at)]++;
        const reasons = blockReasons(customer);
        return {
          id: customer.id,
          name: customer.name,
          contactName: customer.contactName,
          phone: customer.phone,
          status: customer.status,
          blocked: reasons.length > 0,
          blockReasons: reasons,
          license: license ? licenseView(license, at) : null,
          devices: presence,
          branchCount: customer.branches.length,
          billing: billingView(customer, at),
          createdAt: customer.createdAt,
        };
      }),
    });
  });

  router.post('/control/customers', ...sensitive, async (req, res) => {
    const owner = getOwner(res);
    const input = parse(
      z.object({
        name: z.string().trim().min(2).max(120),
        contactName: z.string().trim().max(120).nullable().default(null),
        phone: z.string().trim().max(40).nullable().default(null),
        note: z.string().trim().max(1000).nullable().default(null),
      }),
      req.body,
    );
    const customer = await db.$transaction(async (tx) => {
      const created = await tx.controlCustomer.create({ data: input });
      await tx.controlPolicy.create({ data: { customerId: created.id } });
      await controlAudit(tx, req, {
        ownerId: owner.ownerId,
        customerId: created.id,
        action: 'customer.create',
        entityType: 'customer',
        entityId: created.id,
        data: { name: input.name },
      });
      return created;
    });
    res.status(201).json({ id: customer.id });
  });

  router.get('/control/customers/:id', ...authed, async (req, res) => {
    const id = idParam(req.params.id);
    const at = now();
    const customer = await db.controlCustomer.findUnique({
      where: { id },
      include: {
        licenses: { orderBy: { createdAt: 'desc' } },
        activations: {
          where: { archivedAt: null },
          orderBy: { activatedAt: 'desc' },
          include: { terminals: true },
        },
        branches: { orderBy: { name: 'asc' } },
        payments: { orderBy: { paidAt: 'desc' }, take: 50 },
        balanceEntries: { orderBy: { createdAt: 'desc' }, take: 100 },
      },
    });
    if (!customer) throw errors.notFound();
    const policy = await loadPolicy(db, id);
    res.json({
      id: customer.id,
      name: customer.name,
      contactName: customer.contactName,
      phone: customer.phone,
      note: customer.note,
      status: customer.status,
      blockReasons: blockReasons(customer),
      // The restaurant runs on this server: the Owner may browse its data.
      hosted: customer.tenantId !== null,
      createdAt: customer.createdAt,
      licenses: customer.licenses.map((license) => licenseView(license, at)),
      devices: customer.activations.map((activation) =>
        deviceView(activation, at),
      ),
      branches: customer.branches.map((branch) => ({
        id: branch.id,
        code: branch.code,
        name: branch.name,
        isActive: branch.isActive,
        lastReportedAt: branch.lastReportedAt,
      })),
      payments: customer.payments,
      billing: billingView(customer, at),
      ledger: customer.balanceEntries,
      policy,
    });
  });

  router.patch('/control/customers/:id', ...sensitive, async (req, res) => {
    const owner = getOwner(res);
    const id = idParam(req.params.id);
    const input = parse(
      z.object({
        name: z.string().trim().min(2).max(120).optional(),
        contactName: z.string().trim().max(120).nullable().optional(),
        phone: z.string().trim().max(40).nullable().optional(),
        note: z.string().trim().max(1000).nullable().optional(),
      }),
      req.body,
    );
    await db.$transaction(async (tx) => {
      const result = await tx.controlCustomer.updateMany({
        where: { id },
        data: defined(input),
      });
      if (result.count === 0) throw errors.notFound();
      await controlAudit(tx, req, {
        ownerId: owner.ownerId,
        customerId: id,
        action: 'customer.update',
        entityType: 'customer',
        entityId: id,
        data: { fields: Object.keys(input) },
      });
    });
    res.json({ ok: true });
  });

  router.post(
    '/control/customers/:id/status',
    ...sensitive,
    async (req, res) => {
      const owner = getOwner(res);
      const id = idParam(req.params.id);
      const { status } = parse(
        z.object({ status: z.enum(['ACTIVE', 'SUSPENDED', 'CLOSED']) }),
        req.body,
      );
      await db.$transaction(async (tx) => {
        const result = await tx.controlCustomer.updateMany({
          where: { id },
          data: { status },
        });
        if (result.count === 0) throw errors.notFound();
        await controlAudit(tx, req, {
          ownerId: owner.ownerId,
          customerId: id,
          action: `customer.status.${status.toLowerCase()}`,
          entityType: 'customer',
          entityId: id,
        });
      });
      res.json({ ok: true });
    },
  );

  /**
   * "Blokdan chiqarish": undoes every block of the customer at once — the customer
   * status, suspended licences and blocked computers — in the central database. The
   * restaurant receives it with its next check-in (about a minute). Licence end dates,
   * revoked licences, replaced computers and all restaurant data stay as they are.
   */
  router.post(
    '/control/customers/:id/unblock',
    ...sensitive,
    async (req, res) => {
      const owner = getOwner(res);
      const id = idParam(req.params.id);
      const result = await db.$transaction(async (tx) => {
        const customer = await tx.controlCustomer.findUnique({
          where: { id },
          select: { status: true },
        });
        if (!customer) throw errors.notFound();
        if (customer.status !== 'ACTIVE')
          await tx.controlCustomer.update({
            where: { id },
            data: { status: 'ACTIVE' },
          });
        const licenses = await tx.controlLicense.updateMany({
          where: { customerId: id, status: 'SUSPENDED' },
          data: { status: 'ACTIVE' },
        });
        const devices = await tx.controlActivation.updateMany({
          where: { customerId: id, status: 'BLOCKED' },
          data: { status: 'ACTIVE', blockedReason: null },
        });
        const changed = {
          customer: customer.status !== 'ACTIVE',
          licenses: licenses.count,
          devices: devices.count,
        };
        await controlAudit(tx, req, {
          ownerId: owner.ownerId,
          customerId: id,
          action: 'customer.unblock',
          entityType: 'customer',
          entityId: id,
          data: changed,
        });
        return changed;
      });
      res.json({ ok: true, ...result });
    },
  );

  // ---- licences ------------------------------------------------------------

  router.post(
    '/control/customers/:id/licenses',
    ...sensitive,
    async (req, res) => {
      const owner = getOwner(res);
      const customerId = idParam(req.params.id);
      const input = parse(
        licenseTerms.extend({
          months: z.number().int().min(1).max(60).optional(),
          expiresAt: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/)
            .optional(),
        }),
        req.body,
      );
      if (!input.months && !input.expiresAt)
        throw errors.validation([{ path: 'months' }]);
      const at = now();
      const expiresAt = input.expiresAt
        ? endOfDay(input.expiresAt)
        : endOfDay(addMonths(at, input.months!).toISOString().slice(0, 10));
      const customer = await db.controlCustomer.findUnique({
        where: { id: customerId },
      });
      if (!customer) throw errors.notFound();
      // The plaintext key exists only in this response; storage keeps its keyed hash.
      const key = generateLicenseKey();
      const license = await db.$transaction(async (tx) => {
        const created = await tx.controlLicense.create({
          data: {
            customerId,
            keyHash: services.secrets.keyedHash('license-key', key),
            keyHint: key.slice(-5),
            expiresAt,
            maxInstalls: input.maxInstalls,
            maxDevices: input.maxDevices,
            maxBranches: input.maxBranches,
            maxUsers: input.maxUsers,
            features: input.features,
            note: input.note,
            createdById: owner.ownerId,
          },
        });
        await controlAudit(tx, req, {
          ownerId: owner.ownerId,
          customerId,
          action: 'license.issue',
          entityType: 'license',
          entityId: created.id,
          data: {
            expiresAt: expiresAt.toISOString(),
            keyHint: created.keyHint,
          },
        });
        return created;
      });
      res
        .status(201)
        .json({ id: license.id, key, license: licenseView(license, at) });
    },
  );

  const licenseAction = (
    path: string,
    action: string,
    apply: (
      license: ControlLicense,
      body: Record<string, unknown>,
      at: Date,
    ) => Prisma.ControlLicenseUpdateInput | null,
  ) =>
    router.post(
      `/control/licenses/:id/${path}`,
      ...sensitive,
      async (req, res) => {
        const owner = getOwner(res);
        const id = idParam(req.params.id);
        const at = now();
        await db.$transaction(async (tx) => {
          const license = await tx.controlLicense.findUnique({ where: { id } });
          if (!license) throw errors.notFound();
          const data = apply(
            license,
            (req.body ?? {}) as Record<string, unknown>,
            at,
          );
          if (!data) throw errors.conflict();
          await tx.controlLicense.update({ where: { id }, data });
          await controlAudit(tx, req, {
            ownerId: owner.ownerId,
            customerId: license.customerId,
            action,
            entityType: 'license',
            entityId: id,
          });
        });
        res.json({ ok: true });
      },
    );

  licenseAction('suspend', 'license.suspend', (license, _body, at) =>
    license.status === 'ACTIVE'
      ? { status: 'SUSPENDED', suspendedAt: at }
      : null,
  );
  licenseAction('resume', 'license.resume', (license) =>
    license.status === 'SUSPENDED'
      ? { status: 'ACTIVE', suspendedAt: null }
      : null,
  );
  licenseAction('revoke', 'license.revoke', (license, _body, at) =>
    license.status !== 'REVOKED' ? { status: 'REVOKED', revokedAt: at } : null,
  );

  router.post('/control/licenses/:id/renew', ...sensitive, async (req, res) => {
    const owner = getOwner(res);
    const id = idParam(req.params.id);
    const input = parse(
      z.object({ months: z.number().int().min(1).max(60) }),
      req.body,
    );
    const at = now();
    const expiresAt = await db.$transaction(async (tx) => {
      const license = await tx.controlLicense.findUnique({ where: { id } });
      if (!license || license.status === 'REVOKED') throw errors.notFound();
      // Whole months from the later of today and the current end.
      // A trial converts into a paid term that starts now; a licence extends its end.
      const base =
        !license.trialHours && license.expiresAt > at ? license.expiresAt : at;
      const next = endOfDay(
        addMonths(base, input.months).toISOString().slice(0, 10),
      );
      await tx.controlLicense.update({
        where: { id },
        data: { expiresAt: next, renewedAt: at, trialHours: null },
      });
      await controlAudit(tx, req, {
        ownerId: owner.ownerId,
        customerId: license.customerId,
        action: 'license.renew',
        entityType: 'license',
        entityId: id,
        data: { months: input.months, expiresAt: next.toISOString() },
      });
      return next;
    });
    res.json({ expiresAt });
  });

  router.patch('/control/licenses/:id', ...sensitive, async (req, res) => {
    const owner = getOwner(res);
    const id = idParam(req.params.id);
    const input = parse(licenseTerms.partial(), req.body);
    await db.$transaction(async (tx) => {
      const license = await tx.controlLicense.findUnique({ where: { id } });
      if (!license) throw errors.notFound();
      await tx.controlLicense.update({ where: { id }, data: defined(input) });
      await controlAudit(tx, req, {
        ownerId: owner.ownerId,
        customerId: license.customerId,
        action: 'license.update',
        entityType: 'license',
        entityId: id,
        data: { fields: Object.keys(input) },
      });
    });
    res.json({ ok: true });
  });

  // ---- balance and tariff ---------------------------------------------------

  router.put(
    '/control/customers/:id/billing',
    ...sensitive,
    async (req, res) => {
      const owner = getOwner(res);
      const customerId = idParam(req.params.id);
      const input = parse(
        z.object({
          // Monthly price in so‘m; null switches automatic billing off.
          tariffMonthly: z.number().int().min(1000).max(100_000_000).nullable(),
          graceDays: z.number().int().min(0).max(60).default(3),
          // First (next) charge date, YYYY-MM-DD; default: the licence end or today.
          nextChargeDate: z.iso.date().optional(),
        }),
        req.body,
      );
      const at = now();
      const result = await db.$transaction(async (tx) => {
        const customer = await tx.controlCustomer.findUnique({
          where: { id: customerId },
          include: {
            licenses: {
              where: { status: 'ACTIVE' },
              orderBy: { expiresAt: 'desc' },
              take: 1,
            },
          },
        });
        if (!customer) throw errors.notFound();
        const licenseEnd = customer.licenses[0]?.expiresAt;
        const nextChargeAt =
          input.tariffMonthly === null
            ? null
            : input.nextChargeDate
              ? new Date(`${input.nextChargeDate}T00:00:00.000+05:00`)
              : (customer.nextChargeAt ??
                (licenseEnd && licenseEnd > at
                  ? new Date(
                      `${new Date(licenseEnd.getTime() + 5 * 3_600_000).toISOString().slice(0, 10)}T00:00:00.000+05:00`,
                    )
                  : at));
        await tx.controlCustomer.update({
          where: { id: customerId },
          data: {
            tariffMonthly: input.tariffMonthly,
            graceDays: input.graceDays,
            nextChargeAt,
            billingWarning: null,
          },
        });
        const settled = await settleCustomer(tx, customerId, at);
        await controlAudit(tx, req, {
          ownerId: owner.ownerId,
          customerId,
          action: 'billing.settings',
          entityType: 'customer',
          entityId: customerId,
          data: {
            before: {
              tariffMonthly: customer.tariffMonthly,
              graceDays: customer.graceDays,
              nextChargeAt: customer.nextChargeAt?.toISOString() ?? null,
            },
            after: {
              tariffMonthly: input.tariffMonthly,
              graceDays: input.graceDays,
              nextChargeAt: nextChargeAt?.toISOString() ?? null,
            },
            charged: settled.charged,
          },
        });
        return settled;
      });
      clearPolicyCache();
      res.json(result);
    },
  );

  router.post(
    '/control/customers/:id/topups',
    ...sensitive,
    async (req, res) => {
      const owner = getOwner(res);
      const customerId = idParam(req.params.id);
      const input = parse(
        z.object({
          // 150 000 / 200 000 / 300 000 or any other amount.
          amount: z.number().int().min(1000).max(1_000_000_000),
          method: z
            .enum(['CASH', 'TRANSFER', 'CARD', 'CLICK', 'PAYME', 'OTHER'])
            .default('CASH'),
          reference: z.string().trim().max(100).nullable().default(null),
          note: z.string().trim().max(500).nullable().default(null),
          // The same request sent twice (lost answer) adds the money once.
          requestId: z.uuid().optional(),
        }),
        req.body,
      );
      const at = now();
      const result = await db.$transaction(async (tx) => {
        const exists = await tx.controlCustomer.count({
          where: { id: customerId },
        });
        if (!exists) throw errors.notFound();
        const done = await topUp(
          tx,
          { customerId, ...input, ownerId: owner.ownerId },
          at,
        );
        if (!done.repeated)
          await controlAudit(tx, req, {
            ownerId: owner.ownerId,
            customerId,
            action: 'billing.topup',
            entityType: 'balance',
            entityId: done.txId,
            data: {
              amount: input.amount,
              method: input.method,
              balance: done.balance,
              charged: done.charged,
            },
          });
        return done;
      });
      clearPolicyCache();
      res.status(201).json(result);
    },
  );

  router.post(
    '/control/customers/:id/balance-adjust',
    ...sensitive,
    async (req, res) => {
      const owner = getOwner(res);
      const customerId = idParam(req.params.id);
      const input = parse(
        z.object({
          amount: z
            .number()
            .int()
            .min(-1_000_000_000)
            .max(1_000_000_000)
            .refine((value) => value !== 0),
          note: z.string().trim().min(3).max(500),
        }),
        req.body,
      );
      const at = now();
      const result = await db.$transaction(async (tx) => {
        const exists = await tx.controlCustomer.count({
          where: { id: customerId },
        });
        if (!exists) throw errors.notFound();
        const done = await adjustBalance(
          tx,
          { customerId, ...input, ownerId: owner.ownerId },
          at,
        );
        await controlAudit(tx, req, {
          ownerId: owner.ownerId,
          customerId,
          action: 'billing.adjust',
          entityType: 'balance',
          entityId: done.txId,
          data: {
            amount: input.amount,
            note: input.note,
            balance: done.balance,
          },
        });
        return done;
      });
      clearPolicyCache();
      res.json(result);
    },
  );

  router.get('/control/customers/:id/ledger', ...authed, async (req, res) => {
    const customerId = idParam(req.params.id);
    const entries = await db.controlBalanceEntry.findMany({
      where: { customerId },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    res.json({ entries });
  });

  // ---- payments --------------------------------------------------------------

  router.post(
    '/control/customers/:id/payments',
    ...sensitive,
    async (req, res) => {
      const owner = getOwner(res);
      const customerId = idParam(req.params.id);
      const input = parse(
        z.object({
          amount: z.number().int().min(0).max(1_000_000_000),
          method: z
            .enum(['CASH', 'TRANSFER', 'CARD', 'CLICK', 'PAYME', 'OTHER'])
            .default('TRANSFER'),
          periodMonths: z.number().int().min(0).max(60).default(0),
          licenseId: z.uuid().optional(),
          reference: z.string().trim().max(100).nullable().default(null),
          note: z.string().trim().max(500).nullable().default(null),
        }),
        req.body,
      );
      const at = now();
      const result = await db.$transaction(async (tx) => {
        const customer = await tx.controlCustomer.findUnique({
          where: { id: customerId },
        });
        if (!customer) throw errors.notFound();
        let license: ControlLicense | null = null;
        if (input.periodMonths > 0 || input.licenseId) {
          license = await tx.controlLicense.findFirst({
            where: {
              customerId,
              status: { not: 'REVOKED' },
              ...(input.licenseId ? { id: input.licenseId } : {}),
            },
            orderBy: { createdAt: 'desc' },
          });
          if (!license) throw errors.notFound();
        }
        let expiresAt: Date | null = null;
        if (license && input.periodMonths > 0) {
          const base = license.expiresAt > at ? license.expiresAt : at;
          expiresAt = endOfDay(
            addMonths(base, input.periodMonths).toISOString().slice(0, 10),
          );
          await tx.controlLicense.update({
            where: { id: license.id },
            data: { expiresAt, renewedAt: at },
          });
        }
        const payment = await tx.controlPayment.create({
          data: {
            customerId,
            licenseId: license?.id ?? null,
            amount: input.amount,
            method: input.method,
            periodMonths: input.periodMonths,
            reference: input.reference,
            note: input.note,
            paidAt: at,
            recordedById: owner.ownerId,
          },
        });
        await controlAudit(tx, req, {
          ownerId: owner.ownerId,
          customerId,
          action: 'payment.record',
          entityType: 'payment',
          entityId: payment.id,
          data: {
            amount: input.amount,
            periodMonths: input.periodMonths,
            expiresAt: expiresAt?.toISOString() ?? null,
          },
        });
        return { id: payment.id, expiresAt };
      });
      res.status(201).json(result);
    },
  );

  router.get('/control/payments', ...authed, async (req, res) => {
    const { customerId } = parse(
      z.object({ customerId: z.uuid().optional() }),
      req.query,
    );
    const payments = await db.controlPayment.findMany({
      where: customerId ? { customerId } : {},
      orderBy: { paidAt: 'desc' },
      take: 200,
      include: { customer: { select: { name: true } } },
    });
    res.json({
      payments: payments.map((payment) => ({
        id: payment.id,
        customerId: payment.customerId,
        customerName: payment.customer.name,
        amount: payment.amount,
        currency: payment.currency,
        method: payment.method,
        periodMonths: payment.periodMonths,
        reference: payment.reference,
        paidAt: payment.paidAt,
      })),
    });
  });

  // ---- devices --------------------------------------------------------------

  router.get('/control/devices', ...authed, async (req, res) => {
    const query = parse(
      z.object({
        customerId: z.uuid().optional(),
        presence: z.enum(['ONLINE', 'OFFLINE', 'BLOCKED', 'NEVER']).optional(),
        q: z.string().trim().max(80).optional(),
        archived: z.enum(['true', 'false']).default('false'),
      }),
      req.query,
    );
    const at = now();
    const activations = await db.controlActivation.findMany({
      where: {
        archivedAt: query.archived === 'true' ? { not: null } : null,
        ...(query.customerId ? { customerId: query.customerId } : {}),
        ...(query.q
          ? {
              OR: [
                { deviceName: { contains: query.q, mode: 'insensitive' } },
                { displayName: { contains: query.q, mode: 'insensitive' } },
                { hostname: { contains: query.q, mode: 'insensitive' } },
                { fingerprint: { contains: query.q, mode: 'insensitive' } },
                { currentUser: { contains: query.q, mode: 'insensitive' } },
                {
                  customer: {
                    name: { contains: query.q, mode: 'insensitive' },
                  },
                },
              ],
            }
          : {}),
      },
      orderBy: { lastHeartbeatAt: 'desc' },
      take: 500,
      include: { customer: { select: { name: true } }, terminals: true },
    });
    const rows = activations
      .map((activation) => deviceView(activation, at))
      .filter((row) => !query.presence || row.presence === query.presence);
    res.json({ devices: rows });
  });

  const deviceAction = (
    path: string,
    action: string,
    apply: (
      tx: Tx,
      activation: ControlActivation,
      body: Record<string, unknown>,
      at: Date,
    ) => Promise<void>,
  ) =>
    router.post(
      `/control/devices/:id/${path}`,
      ...sensitive,
      async (req, res) => {
        const owner = getOwner(res);
        const id = idParam(req.params.id);
        const at = now();
        await db.$transaction(async (tx) => {
          const activation = await tx.controlActivation.findUnique({
            where: { id },
          });
          if (!activation) throw errors.notFound();
          await apply(
            tx,
            activation,
            (req.body ?? {}) as Record<string, unknown>,
            at,
          );
          await controlAudit(tx, req, {
            ownerId: owner.ownerId,
            customerId: activation.customerId,
            action,
            entityType: 'device',
            entityId: id,
          });
        });
        res.json({ ok: true });
      },
    );

  const conflict = () =>
    new AppError(409, 'DEVICE_STATE', 'deviceStateConflict');
  const agentCan = (activation: ControlActivation, ability: string) => {
    if (!activation.capabilities.includes(ability))
      throw new AppError(409, 'AGENT_UNAVAILABLE', 'agentUnavailable');
  };

  // "Qurilma nomini o‘zgartirish": the Owner's own name; the Windows name stays as
  // reported by the computer and keeps updating on every check-in.
  router.patch('/control/devices/:id', ...sensitive, async (req, res) => {
    const owner = getOwner(res);
    const id = idParam(req.params.id);
    const { displayName, ownerNote } = parse(
      z.object({
        displayName: z.string().trim().max(80).nullable().optional(),
        // The Owner's own note about this computer (1.19.0).
        ownerNote: z.string().trim().max(300).nullable().optional(),
      }),
      req.body,
    );
    await db.$transaction(async (tx) => {
      const activation = await tx.controlActivation.findUnique({
        where: { id },
      });
      if (!activation) throw errors.notFound();
      if (displayName !== undefined) {
        const next = displayName || null;
        await tx.controlActivation.update({
          where: { id },
          data: { displayName: next },
        });
        await controlAudit(tx, req, {
          ownerId: owner.ownerId,
          customerId: activation.customerId,
          action: 'device.rename',
          entityType: 'device',
          entityId: id,
          data: { from: activation.displayName, to: next },
        });
      }
      if (ownerNote !== undefined) {
        await tx.controlActivation.update({
          where: { id },
          data: { ownerNote: ownerNote || null },
        });
        await controlAudit(tx, req, {
          ownerId: owner.ownerId,
          customerId: activation.customerId,
          action: 'device.note',
          entityType: 'device',
          entityId: id,
        });
      }
    });
    res.json({ ok: true });
  });

  // "Device ID yangilash": the computer makes a new FastFood device key on its next
  // check-in; the old registration is then replaced and the new one waits for the
  // Owner's approval. Windows identifiers (MachineGuid, hardware UUID) are untouched.
  deviceAction(
    'reset-id',
    'device.reset_id.request',
    async (tx, activation, _body, at) => {
      if (activation.status !== 'ACTIVE' && activation.status !== 'BLOCKED')
        throw conflict();
      agentCan(activation, 'rekey');
      const pending = Array.isArray(activation.pendingCommands)
        ? (activation.pendingCommands as { type?: string }[])
        : [];
      if (!pending.some((command) => command.type === 'reset_identity'))
        await queueCommand(tx, activation.id, { type: 'reset_identity' }, at);
    },
  );

  // "Eski qurilmani o‘chirish": an old (replaced or revoked) registration leaves the
  // lists; customer data, licences and history stay.
  deviceAction(
    'archive',
    'device.archive',
    async (tx, activation, _body, at) => {
      if (activation.status !== 'REPLACED' && activation.status !== 'REVOKED')
        throw conflict();
      await tx.controlActivation.update({
        where: { id: activation.id },
        data: { archivedAt: at, pendingCommands: [] },
      });
    },
  );

  // "Qayta ulash": an old registration may work again only after "Tasdiqlash".
  deviceAction('reconnect', 'device.reconnect', async (tx, activation) => {
    if (activation.status !== 'REPLACED' && activation.status !== 'REVOKED')
      throw conflict();
    const license = await tx.controlLicense.findUniqueOrThrow({
      where: { id: activation.licenseId },
    });
    if (license.status === 'REVOKED') throw conflict();
    await tx.controlActivation.update({
      where: { id: activation.id },
      data: { status: 'PENDING', archivedAt: null },
    });
  });

  // "Tasdiqlash": within the licence's computer limit only.
  deviceAction('approve', 'device.approve', async (tx, activation) => {
    if (activation.status !== 'PENDING') throw conflict();
    const license = await tx.controlLicense.findUniqueOrThrow({
      where: { id: activation.licenseId },
    });
    if (license.status === 'REVOKED') throw conflict();
    const used = await tx.controlActivation.count({
      where: {
        licenseId: license.id,
        id: { not: activation.id },
        status: { in: ['ACTIVE', 'BLOCKED'] },
      },
    });
    if (used >= license.maxInstalls)
      throw new AppError(409, 'ACTIVATION_LIMIT', 'activationLimit');
    await tx.controlActivation.update({
      where: { id: activation.id },
      data: { status: 'ACTIVE' },
    });
  });

  // "Rad etish": the waiting registration never works.
  deviceAction('reject', 'device.reject', async (tx, activation) => {
    if (activation.status !== 'PENDING') throw conflict();
    await tx.controlActivation.update({
      where: { id: activation.id },
      data: { status: 'REVOKED' },
    });
  });

  // Windows computer name: only through the installed agent, and only after the
  // restaurant's Admin agrees on that computer (a Windows administrator prompt follows).
  router.post(
    '/control/devices/:id/rename-host',
    ...sensitive,
    async (req, res) => {
      const owner = getOwner(res);
      const id = idParam(req.params.id);
      const { name } = parse(z.object({ name: z.string().trim() }), req.body);
      if (!HOSTNAME.test(name))
        throw new AppError(400, 'HOSTNAME_INVALID', 'hostnameInvalid');
      const at = now();
      const requestId = randomUUID();
      await db.$transaction(async (tx) => {
        const activation = await tx.controlActivation.findUnique({
          where: { id },
        });
        if (!activation) throw errors.notFound();
        if (activation.status !== 'ACTIVE') throw conflict();
        agentCan(activation, 'rename_host');
        await tx.controlActivation.update({
          where: { id },
          data: {
            hostRename: {
              id: requestId,
              name,
              status: 'REQUESTED',
              at: at.toISOString(),
            },
          },
        });
        await queueCommand(
          tx,
          id,
          { type: 'rename_host', requestId, name },
          at,
        );
        await controlAudit(tx, req, {
          ownerId: owner.ownerId,
          customerId: activation.customerId,
          action: 'device.hostname.rename_request',
          entityType: 'device',
          entityId: id,
          data: { from: activation.hostname, to: name },
        });
      });
      res.json({ ok: true, requestId });
    },
  );

  deviceAction('block', 'device.block', async (tx, activation, body, at) => {
    await tx.controlActivation.update({
      where: { id: activation.id },
      data: {
        status: 'BLOCKED',
        blockedReason:
          typeof body.reason === 'string' ? body.reason.slice(0, 200) : null,
      },
    });
    await queueCommand(
      tx,
      activation.id,
      { type: 'terminate_sessions', scope: 'all' },
      at,
    );
  });
  deviceAction('unblock', 'device.unblock', async (tx, activation) => {
    if (activation.status !== 'BLOCKED') throw errors.conflict();
    await tx.controlActivation.update({
      where: { id: activation.id },
      data: { status: 'ACTIVE', blockedReason: null },
    });
  });
  // Replacement frees the licence slot; the old installation is revoked on its next
  // check-in and a new computer can activate with the same key.
  deviceAction(
    'replace',
    'device.replace',
    async (tx, activation, _body, at) => {
      if (activation.status === 'REPLACED') throw errors.conflict();
      await tx.controlActivation.update({
        where: { id: activation.id },
        data: { status: 'REPLACED', replacedAt: at },
      });
      await queueCommand(
        tx,
        activation.id,
        { type: 'terminate_sessions', scope: 'all' },
        at,
      );
    },
  );
  deviceAction(
    'terminate-sessions',
    'device.sessions.terminate',
    async (tx, activation, body, at) => {
      const username =
        typeof body.username === 'string'
          ? body.username.slice(0, 40)
          : undefined;
      await queueCommand(
        tx,
        activation.id,
        {
          type: 'terminate_sessions',
          scope: username ? 'user' : 'all',
          ...(username ? { username } : {}),
        },
        at,
      );
    },
  );

  // ---- terminals waiting for the Owner ------------------------------------
  // A restaurant terminal (Kassa, Oshxona, TV, Ofitsiant EXE/APK) registered by the
  // restaurant Admin works only after the Owner approves it here; the decision reaches
  // the install as a signed command on its next check-in and is audited on both sides.
  for (const [path, approve] of [
    ['approve', true],
    ['reject', false],
  ] as const)
    router.post(
      `/control/devices/:id/terminals/:localId/${path}`,
      ...sensitive,
      async (req, res) => {
        const owner = getOwner(res);
        const id = idParam(req.params.id);
        const localId = String(req.params.localId ?? '').slice(0, 64);
        const at = now();
        await db.$transaction(async (tx) => {
          const terminal = await tx.controlTerminal.findUnique({
            where: { activationId_localId: { activationId: id, localId } },
            include: { activation: true },
          });
          if (!terminal) throw errors.notFound();
          if (terminal.status !== 'PENDING') throw errors.conflict();
          await tx.controlTerminal.update({
            where: { id: terminal.id },
            data: { status: approve ? 'ACTIVE' : 'REVOKED' },
          });
          await queueCommand(
            tx,
            id,
            { type: 'device_approval', localId, approve },
            at,
          );
          await controlAudit(tx, req, {
            ownerId: owner.ownerId,
            customerId: terminal.activation.customerId,
            action: approve ? 'terminal.approve' : 'terminal.reject',
            entityType: 'terminal',
            entityId: terminal.id,
            data: { name: terminal.name, panel: terminal.panel, localId },
          });
        });
        res.json({ ok: true });
      },
    );

  // The Owner switches an approved terminal off or on again (a terminal the restaurant
  // server blocked after 7 unused days included). Delivered as a signed command.
  for (const [path, enable] of [
    ['enable', true],
    ['disable', false],
  ] as const)
    router.post(
      `/control/devices/:id/terminals/:localId/${path}`,
      ...sensitive,
      async (req, res) => {
        const owner = getOwner(res);
        const id = idParam(req.params.id);
        const localId = String(req.params.localId ?? '').slice(0, 64);
        const at = now();
        await db.$transaction(async (tx) => {
          const terminal = await tx.controlTerminal.findUnique({
            where: { activationId_localId: { activationId: id, localId } },
            include: { activation: true },
          });
          if (!terminal) throw errors.notFound();
          if (terminal.status !== 'ACTIVE') throw errors.conflict();
          if (!terminal.activation.capabilities.includes('terminal_switch'))
            throw new AppError(409, 'AGENT_OUTDATED', 'agentOutdated');
          await tx.controlTerminal.update({
            where: { id: terminal.id },
            data: { blockedReason: enable ? null : 'owner' },
          });
          await queueCommand(
            tx,
            id,
            { type: 'device_switch', localId, enable },
            at,
          );
          await controlAudit(tx, req, {
            ownerId: owner.ownerId,
            customerId: terminal.activation.customerId,
            action: enable ? 'terminal.enable' : 'terminal.disable',
            entityType: 'terminal',
            entityId: terminal.id,
            data: {
              name: terminal.name,
              localId,
              before: { blockedReason: terminal.blockedReason },
            },
          });
        });
        res.json({ ok: true });
      },
    );

  // ---- employees and sign-ins (Owner → Qurilmalar → Xodimlar va kirishlar) ----
  // Reported by the restaurant server's heartbeat. Never a password, PIN, hash or token:
  // only whether one is set, when the employee last signed in and from which device.
  router.get('/control/devices/:id/staff', ...authed, async (req, res) => {
    const id = idParam(req.params.id);
    const activation = await db.controlActivation.findUnique({
      where: { id },
      select: {
        id: true,
        customerId: true,
        stats: true,
        lastHeartbeatAt: true,
      },
    });
    if (!activation) throw errors.notFound();
    const failuresOnly = req.query.failed === '1';
    const [staff, logins] = await Promise.all([
      db.controlStaff.findMany({
        where: { activationId: id },
        orderBy: [{ removedAt: 'asc' }, { displayName: 'asc' }],
        take: 300,
      }),
      db.controlLoginEvent.findMany({
        where: {
          activationId: id,
          ...(failuresOnly ? { outcome: { not: 'SUCCESS' } } : {}),
        },
        orderBy: { at: 'desc' },
        take: 200,
      }),
    ]);
    const stats = (activation.stats ?? {}) as Record<string, unknown>;
    res.json({
      reportedAt: activation.lastHeartbeatAt,
      agreement: stats.agreement ?? null,
      staff: staff.map((person) => ({
        localId: person.localId,
        username: person.username,
        displayName: person.displayName,
        roles: person.roles,
        status: person.removedAt ? 'DELETED' : person.status,
        hasPassword: person.hasPassword,
        hasPin: person.hasPin,
        lastLoginAt: person.lastLoginAt,
        lastActiveAt: person.lastActiveAt,
        lastDevice: person.lastDevice,
        failedLogins: person.failedLogins,
        failedPins: person.failedPins,
        lockedUntil: person.lockedUntil,
        devices: person.devices ?? [],
        restaurant: person.restaurant,
        disabledReason: person.disabledReason,
        mustChangePassword: person.mustChangePassword,
        updatedAt: person.updatedAt,
      })),
      logins: logins.map((event) => ({
        id: event.id,
        at: event.at,
        method: event.method,
        outcome: event.outcome,
        reason: event.reason,
        username: event.username,
        device: event.device,
        ip: event.ip,
        agent: event.agent,
      })),
    });
  });

  // Unlock an employee locked out after wrong passwords / PINs (a signed command; the
  // restaurant server audits it too). Passwords and PINs are reset by the restaurant
  // Admin on its own server: they never travel through the central server.
  router.post(
    '/control/devices/:id/staff/:localId/unlock',
    ...sensitive,
    async (req, res) => {
      const owner = getOwner(res);
      const id = idParam(req.params.id);
      const localId = String(req.params.localId ?? '').slice(0, 64);
      const at = now();
      await db.$transaction(async (tx) => {
        const person = await tx.controlStaff.findUnique({
          where: { activationId_localId: { activationId: id, localId } },
          include: { activation: { select: { customerId: true } } },
        });
        if (!person || person.removedAt) throw errors.notFound();
        await queueCommand(tx, id, { type: 'unlock_user', localId }, at);
        await tx.controlStaff.update({
          where: { id: person.id },
          data: { lockedUntil: null, failedLogins: 0, failedPins: 0 },
        });
        await controlAudit(tx, req, {
          ownerId: owner.ownerId,
          customerId: person.activation.customerId,
          action: 'staff.unlock',
          entityType: 'staff',
          entityId: person.id,
          data: { username: person.username, localId },
        });
      });
      res.json({ ok: true });
    },
  );

  // Sign-in attempts made on the central server itself (a terminal pointed at the
  // Owner address instead of the restaurant's Kassa computer): who tried and from what.
  router.get('/control/central-logins', ...authed, async (_req, res) => {
    const rows = await db.auditLog.findMany({
      where: { tenantId: null, action: { in: ['auth.login', 'auth.pin'] } },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: {
        uid: true,
        createdAt: true,
        action: true,
        outcome: true,
        data: true,
        ipAddress: true,
      },
    });
    res.json({
      attempts: rows.map((row) => {
        const data = (row.data ?? {}) as Record<string, unknown>;
        const str = (value: unknown) =>
          typeof value === 'string' ? value.slice(0, 80) : null;
        return {
          id: row.uid,
          at: row.createdAt,
          outcome: row.outcome,
          reason: str(data.reason),
          business: str(data.tenant),
          username: str(data.username),
          agent: str(data.agent),
          ip: row.ipAddress,
        };
      }),
    });
  });

  // ---- policy ------------------------------------------------------------

  router.get('/control/customers/:id/policy', ...authed, async (req, res) => {
    const id = idParam(req.params.id);
    if (
      !(await db.controlCustomer.findUnique({
        where: { id },
        select: { id: true },
      }))
    )
      throw errors.notFound();
    res.json(await loadPolicy(db, id));
  });

  router.put(
    '/control/customers/:id/policy',
    ...sensitive,
    async (req, res) => {
      const owner = getOwner(res);
      const customerId = idParam(req.params.id);
      const input = parse(
        z.object({
          features: z.record(
            z.string().refine((key) => catalogByKey.has(key)),
            z.object({
              mode: z.enum(['ON', 'OFF', 'ADMIN']).optional(),
              online: z.boolean().optional(),
              offline: z.boolean().optional(),
              params: paramValues.optional(),
              roles: z
                .record(
                  z.string().max(40),
                  z.object({
                    enabled: z.boolean().optional(),
                    params: paramValues.optional(),
                  }),
                )
                .optional(),
            }),
          ),
          offlineEnabled: z.boolean(),
          maxOfflineMinutes: z
            .number()
            .int()
            .min(0)
            .max(30 * 24 * 60),
          minAppVersion: z
            .string()
            .regex(/^\d+\.\d+\.\d+$/)
            .nullable()
            .default(null),
          minVersionFrom: z.iso.datetime().nullable().default(null),
          // Omitted = keep what is stored. null = revoke the exception.
          networkOverride: z
            .object({
              days: z.number().int().min(1).max(90),
              roles: z
                .array(z.string().regex(/^[a-z0-9_-]{1,40}$/))
                .max(20)
                .default([]),
              reason: z.string().trim().min(3).max(200),
            })
            .nullable()
            .optional(),
        }),
        req.body,
      );
      const features = sanitizeFeatures(input.features);
      const version = await db.$transaction(async (tx) => {
        const customer = await tx.controlCustomer.findUnique({
          where: { id: customerId },
        });
        if (!customer) throw errors.notFound();
        const before = await tx.controlPolicy.findUnique({
          where: { customerId },
        });
        const at = services.now?.() ?? new Date();
        const network =
          input.networkOverride === undefined
            ? normalizeNetwork(before?.network)
            : input.networkOverride === null
              ? defaultNetwork()
              : {
                  override: {
                    grantedAt: at.toISOString(),
                    expiresAt: new Date(
                      at.getTime() + input.networkOverride.days * 86_400_000,
                    ).toISOString(),
                    roles: input.networkOverride.roles,
                    reason: input.networkOverride.reason,
                  },
                };
        const data = {
          network: network as unknown as Prisma.InputJsonValue,
          features: features as unknown as Prisma.InputJsonValue,
          offlineEnabled: input.offlineEnabled,
          maxOfflineMinutes: input.offlineEnabled ? input.maxOfflineMinutes : 0,
          minAppVersion: input.minAppVersion,
          minVersionFrom: input.minVersionFrom
            ? new Date(input.minVersionFrom)
            : null,
          updatedById: owner.ownerId,
        };
        const saved = await tx.controlPolicy.upsert({
          where: { customerId },
          create: { customerId, ...data },
          update: { ...data, version: { increment: 1 } },
        });
        const changed = new Set<string>();
        const prior = sanitizeFeatures(before?.features ?? {});
        for (const key of new Set([
          ...Object.keys(prior),
          ...Object.keys(features),
        ]))
          if (JSON.stringify(prior[key]) !== JSON.stringify(features[key]))
            changed.add(key);
        await controlAudit(tx, req, {
          ownerId: owner.ownerId,
          customerId,
          action: 'policy.update',
          entityType: 'policy',
          entityId: customerId,
          data: {
            version: saved.version,
            changedFeatures: [...changed].slice(0, 100),
            offlineEnabled: input.offlineEnabled,
            maxOfflineMinutes: data.maxOfflineMinutes,
            minAppVersion: input.minAppVersion,
            ...(input.networkOverride !== undefined
              ? {
                  networkOverride: network.override
                    ? {
                        expiresAt: network.override.expiresAt,
                        roles: network.override.roles,
                        reason: network.override.reason,
                      }
                    : 'revoked',
                }
              : {}),
          },
        });
        return saved.version;
      });
      // Hosted restaurants see the change at once; installs get it with the next
      // heartbeat and announce it to their own panels then.
      clearPolicyCache();
      const linked = await db.controlCustomer.findUnique({
        where: { id: customerId },
        select: { tenantId: true },
      });
      if (linked?.tenantId)
        services.events?.publish({
          type: 'config.changed',
          tenantId: linked.tenantId,
        });
      res.json({ version });
    },
  );

  // ---- audit and synchronisation ledger ------------------------------------

  router.get('/control/audit', ...authed, async (req, res) => {
    const query = parse(
      z.object({
        customerId: z.uuid().optional(),
        action: z.string().trim().max(60).optional(),
        outcome: z.enum(['SUCCESS', 'DENIED', 'FAILURE']).optional(),
        before: z.coerce.number().int().optional(),
        limit: z.coerce.number().int().min(1).max(200).default(100),
      }),
      req.query,
    );
    const rows = await db.controlAuditLog.findMany({
      where: {
        ...(query.customerId ? { customerId: query.customerId } : {}),
        ...(query.action ? { action: { startsWith: query.action } } : {}),
        ...(query.outcome ? { outcome: query.outcome } : {}),
        ...(query.before ? { id: { lt: BigInt(query.before) } } : {}),
      },
      orderBy: { id: 'desc' },
      take: query.limit,
    });
    res.json({
      entries: rows.map((row) => ({ ...row, id: Number(row.id) })),
    });
  });

  router.get('/control/customers/:id/sync', ...authed, async (req, res) => {
    const id = idParam(req.params.id);
    const rows = await db.controlSyncOp.findMany({
      where: { customerId: id },
      orderBy: { receivedAt: 'desc' },
      take: 100,
      select: {
        opId: true,
        type: true,
        status: true,
        result: true,
        receivedAt: true,
        activationId: true,
      },
    });
    res.json({ operations: rows });
  });

  // ---- backups ------------------------------------------------------------

  // Writes a fresh backup, restores it into a scratch database and compares every
  // table: the answer proves the backup can actually be restored.
  router.post('/control/backup/verify', ...sensitive, async (req, res) => {
    const owner = getOwner(res);
    const url = services.databaseUrl;
    if (!url) throw errors.notFound();
    const dir = await mkdtemp(join(tmpdir(), 'ff-verify-'));
    const started = Date.now();
    try {
      const file = join(dir, 'backup.ndjson.gz');
      const summary = await createBackup(url, file);
      const result = await verifyBackup(url, file, summary);
      await controlAudit(db, req, {
        ownerId: owner.ownerId,
        action: 'backup.verify',
        outcome: result.ok ? 'SUCCESS' : 'FAILURE',
        data: {
          tables: result.tables,
          rows: result.rows,
          mismatches: result.mismatches.length,
        },
      });
      res.json({
        ...result,
        bytes: summary.bytes,
        seconds: Math.round((Date.now() - started) / 1000),
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // ---- releases and staged updates ------------------------------------------

  router.get('/control/releases', ...authed, async (_req, res) => {
    const releases = await db.controlRelease.findMany({
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    const activations = await db.controlActivation.findMany({
      where: { status: 'ACTIVE' },
      select: { appVersion: true, platform: true },
    });
    const adoption = new Map<string, number>();
    for (const activation of activations)
      if (activation.appVersion)
        adoption.set(
          activation.appVersion,
          (adoption.get(activation.appVersion) ?? 0) + 1,
        );
    res.json({
      releases: releases.map((release) => ({
        ...release,
        installs: adoption.get(release.version) ?? 0,
      })),
      versions: [...adoption.entries()].map(([version, count]) => ({
        version,
        count,
      })),
    });
  });

  router.post('/control/releases', ...sensitive, async (req, res) => {
    const owner = getOwner(res);
    const input = parse(
      z.object({
        // TERMINAL: the FastFood Terminal installer (1.19.0), offered by each restaurant
        // server to its terminals, never newer than that server.
        platform: z.enum(['EXE', 'APK', 'TERMINAL']),
        version: z.string().regex(/^\d+\.\d+\.\d+$/),
        url: z
          .string()
          .url()
          .refine((value) => value.startsWith('https://')),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        size: z.number().int().positive().nullable().default(null),
        notes: z.string().trim().max(2000).nullable().default(null),
      }),
      req.body,
    );
    const key = services.control?.signingKeyPem;
    if (!key) throw errors.forbidden();
    try {
      const release = await db.$transaction(async (tx) => {
        const created = await tx.controlRelease.create({
          data: {
            ...input,
            signature: signDocument(key, {
              t: 'release',
              platform: input.platform,
              version: input.version,
              url: input.url,
              sha256: input.sha256,
              size: input.size,
            }),
            createdById: owner.ownerId,
          },
        });
        await controlAudit(tx, req, {
          ownerId: owner.ownerId,
          action: 'release.create',
          entityType: 'release',
          entityId: created.id,
          data: { platform: input.platform, version: input.version },
        });
        return created;
      });
      res.status(201).json({ id: release.id });
    } catch (error) {
      if (isUniqueViolation(error)) throw errors.conflict();
      throw error;
    }
  });

  router.post('/control/releases/:id/stage', ...sensitive, async (req, res) => {
    const owner = getOwner(res);
    const id = idParam(req.params.id);
    const input = parse(
      z.object({
        stage: z.enum(['DRAFT', 'STAGED', 'ALL', 'WITHDRAWN']),
        rolloutPercent: z.number().int().min(0).max(100).default(0),
        minVersion: z
          .string()
          .regex(/^\d+\.\d+\.\d+$/)
          .nullable()
          .default(null),
      }),
      req.body,
    );
    if (input.minVersion) {
      const release = await db.controlRelease.findUnique({ where: { id } });
      if (release && compareVersions(input.minVersion, release.version) > 0)
        throw errors.validation([{ path: 'minVersion' }]);
    }
    await db.$transaction(async (tx) => {
      const result = await tx.controlRelease.updateMany({
        where: { id },
        data: {
          stage: input.stage,
          rolloutPercent: input.stage === 'ALL' ? 100 : input.rolloutPercent,
          minVersion: input.minVersion,
        },
      });
      if (result.count === 0) throw errors.notFound();
      await controlAudit(tx, req, {
        ownerId: owner.ownerId,
        action: 'release.stage',
        entityType: 'release',
        entityId: id,
        data: input,
      });
    });
    res.json({ ok: true });
  });

  return router;
}
