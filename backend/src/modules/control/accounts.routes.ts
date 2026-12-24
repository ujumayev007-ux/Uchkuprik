import { randomInt } from 'node:crypto';
import { Router } from 'express';
import { relayCodeSchema } from '../relay/hub.js';
import { z } from 'zod';
import type { Services } from '../../context.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { AppError, errors, parse } from '../../http/errors.js';
import { hashSecret } from '../../lib/crypto.js';
import { queueCommand } from './manage.routes.js';
import {
  controlAudit,
  getOwner,
  loadOwner,
  requireOwner,
  requireOwnerReauth,
} from './owner.js';

/**
 * Owner → Akkauntlar (1.19.0): every restaurant's employees and their sign-in devices
 * in one list, with secure account actions. The central server never holds or shows a
 * password: it knows only whether one is set. A reset makes a temporary password that
 * the Owner sees ONCE in the answer (it is not stored or logged); the restaurant server
 * receives only its hash in a signed command and asks for a new password at sign-in.
 */

// Letters without look-alikes (no l, I, O, 0, 1).
const LETTERS = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ';
const DIGITS = '23456789';

export function temporaryPassword(): string {
  const pick = (set: string) => set[randomInt(set.length)]!;
  const chars = [pick(DIGITS), pick(DIGITS)];
  while (chars.length < 12) chars.push(pick(LETTERS + DIGITS));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  const text = chars.join('');
  return `${text.slice(0, 4)}-${text.slice(4, 8)}-${text.slice(8)}`;
}

type DeviceJson = {
  id?: string;
  name: string;
  kind: string;
  status: string;
  stage?: string | null;
  remote?: boolean;
  lastUsedAt: string | null;
  requestedAt?: string | null;
  lastIp?: string | null;
};

const csvCell = (value: unknown) => {
  const text = value === null || value === undefined ? '' : String(value);
  // Spreadsheet formula injection: a leading = + - @ is made plain text.
  const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
  return /[",\n;]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};

export function accountsRouter(services: Services) {
  const { db } = services;
  const router = Router();
  const now = () => services.now?.() ?? new Date();
  const authed = [loadOwner(services), requireOwner()];
  const sensitive = [...authed, requireOwnerReauth(services)];
  const reasonSchema = z.string().trim().max(300).optional();

  const filters = z.object({
    q: z.string().trim().max(80).optional(),
    status: z
      .enum([
        'ACTIVE',
        'DISABLED',
        'DELETED',
        'LOCKED',
        'PENDING',
        'REMOTE',
        'MUST_CHANGE',
      ])
      .optional(),
    customerId: z.uuid().optional(),
    deviceStatus: z
      .enum([
        'PENDING',
        'APPROVED',
        'REJECTED',
        'EXPIRED',
        'REVOKED',
        'BLOCKED',
      ])
      .optional(),
  });

  async function listAccounts(input: z.infer<typeof filters>) {
    const at = now();
    const rows = await db.controlStaff.findMany({
      where: {
        activation: {
          status: { in: ['ACTIVE', 'BLOCKED'] },
          archivedAt: null,
          ...(input.customerId ? { customerId: input.customerId } : {}),
        },
        ...(input.q
          ? {
              OR: [
                { username: { contains: input.q, mode: 'insensitive' } },
                { displayName: { contains: input.q, mode: 'insensitive' } },
                { restaurant: { contains: input.q, mode: 'insensitive' } },
                { roles: { has: input.q } },
                { lastDevice: { contains: input.q, mode: 'insensitive' } },
                {
                  activation: {
                    customer: {
                      name: { contains: input.q, mode: 'insensitive' },
                    },
                  },
                },
              ],
            }
          : {}),
      },
      include: {
        activation: {
          select: {
            id: true,
            displayName: true,
            deviceName: true,
            appVersion: true,
            lastHeartbeatAt: true,
            customer: { select: { id: true, name: true } },
          },
        },
      },
      orderBy: [{ removedAt: 'asc' }, { displayName: 'asc' }],
      take: 2000,
    });
    const view = rows.map((person) => {
      const devices = (Array.isArray(person.devices)
        ? person.devices
        : []) as unknown as DeviceJson[];
      const status = person.removedAt ? 'DELETED' : person.status;
      return {
        activationId: person.activationId,
        localId: person.localId,
        customerId: person.activation.customer.id,
        customer: person.activation.customer.name,
        restaurant: person.restaurant,
        server: person.activation.displayName ?? person.activation.deviceName,
        serverVersion: person.activation.appVersion,
        serverSeenAt: person.activation.lastHeartbeatAt,
        username: person.username,
        displayName: person.displayName,
        roles: person.roles,
        status,
        disabledReason: person.disabledReason,
        mustChangePassword: person.mustChangePassword,
        hasPassword: person.hasPassword,
        hasPin: person.hasPin,
        locked: !!person.lockedUntil && person.lockedUntil > at,
        lockedUntil: person.lockedUntil,
        failedLogins: person.failedLogins,
        failedPins: person.failedPins,
        lastLoginAt: person.lastLoginAt,
        lastActiveAt: person.lastActiveAt,
        lastDevice: person.lastDevice,
        devices,
        reportedAt: person.updatedAt,
      };
    });
    return view.filter((row) => {
      if (input.status === 'LOCKED' && !row.locked) return false;
      if (input.status === 'MUST_CHANGE' && !row.mustChangePassword)
        return false;
      if (
        input.status === 'PENDING' &&
        !row.devices.some((device) => device.status === 'PENDING')
      )
        return false;
      if (
        input.status === 'REMOTE' &&
        !row.devices.some((device) => device.remote)
      )
        return false;
      if (
        input.status &&
        ['ACTIVE', 'DISABLED', 'DELETED'].includes(input.status) &&
        row.status !== input.status
      )
        return false;
      if (
        input.deviceStatus &&
        !row.devices.some((device) => device.status === input.deviceStatus)
      )
        return false;
      return true;
    });
  }

  router.get('/control/accounts', ...authed, async (req, res) => {
    const input = parse(filters, req.query);
    const accounts = await listAccounts(input);
    const customers = await db.controlCustomer.findMany({
      where: { activations: { some: { staff: { some: {} } } } },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
    res.json({ accounts, customers });
  });

  // Access report for a spreadsheet: names, roles, status and devices. No password,
  // PIN, hash, token or secret exists here to be exported.
  router.get('/control/accounts/export', ...authed, async (req, res) => {
    const owner = getOwner(res);
    const input = parse(filters, req.query);
    const accounts = await listAccounts(input);
    const header = [
      'Mijoz',
      'Restoran',
      'Server',
      'Login',
      'Xodim',
      'Rollar',
      'Holati',
      'O‘chirish sababi',
      'Parol o‘rnatilgan',
      'PIN o‘rnatilgan',
      'Qulflangan',
      'Oxirgi kirish',
      'Oxirgi faollik',
      'Oxirgi qurilma',
      'Kirish qurilmalari',
    ];
    const lines = [header.map(csvCell).join(';')];
    for (const row of accounts)
      lines.push(
        [
          row.customer,
          row.restaurant,
          row.server,
          row.username,
          row.displayName,
          row.roles.join(', '),
          row.status,
          row.disabledReason,
          row.hasPassword ? 'ha' : 'yo‘q',
          row.hasPin ? 'ha' : 'yo‘q',
          row.locked ? 'ha' : 'yo‘q',
          row.lastLoginAt?.toISOString(),
          row.lastActiveAt?.toISOString(),
          row.lastDevice,
          row.devices
            .map(
              (device) =>
                `${device.name} [${device.status}${device.remote ? ', masofaviy' : ''}]`,
            )
            .join(' | '),
        ]
          .map(csvCell)
          .join(';'),
      );
    await controlAudit(db, req, {
      ownerId: owner.ownerId,
      action: 'staff.export',
      data: { rows: accounts.length, filters: input },
    });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="kirish-hisoboti-${now().toISOString().slice(0, 10)}.csv"`,
    );
    res.send(`\uFEFF${lines.join('\r\n')}\r\n`);
  });

  /** The employee (reported by that server), or 404. */
  async function person(
    tx: Prisma.TransactionClient,
    activationId: string,
    localId: string,
  ) {
    const found = await tx.controlStaff.findUnique({
      where: { activationId_localId: { activationId, localId } },
      include: {
        activation: { select: { customerId: true, status: true } },
      },
    });
    if (!found || found.removedAt || found.activation.status !== 'ACTIVE')
      throw errors.notFound();
    return found;
  }

  const ids = (params: Record<string, unknown>) => ({
    id: parse(z.uuid(), params.id),
    localId: parse(z.string().min(1).max(64), params.localId),
  });

  // Temporary password, shown once in this answer; the employee changes it at sign-in.
  router.post(
    '/control/devices/:id/staff/:localId/reset-password',
    ...sensitive,
    async (req, res) => {
      const owner = getOwner(res);
      const { id, localId } = ids(req.params);
      const password = temporaryPassword();
      const hash = await hashSecret(password);
      await db.$transaction(async (tx) => {
        const found = await person(tx, id, localId);
        await queueCommand(
          tx,
          id,
          { type: 'reset_password', localId, hash },
          now(),
        );
        await tx.controlStaff.update({
          where: { id: found.id },
          data: {
            mustChangePassword: true,
            lockedUntil: null,
            failedLogins: 0,
          },
        });
        await controlAudit(tx, req, {
          ownerId: owner.ownerId,
          customerId: found.activation.customerId,
          action: 'staff.password.reset',
          entityType: 'staff',
          entityId: found.id,
          // Never the password or its hash.
          data: { username: found.username, localId, temporary: true },
        });
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true, temporaryPassword: password });
    },
  );

  router.post(
    '/control/devices/:id/staff/:localId/revoke-sessions',
    ...sensitive,
    async (req, res) => {
      const owner = getOwner(res);
      const { id, localId } = ids(req.params);
      await db.$transaction(async (tx) => {
        const found = await person(tx, id, localId);
        await queueCommand(tx, id, { type: 'revoke_sessions', localId }, now());
        await controlAudit(tx, req, {
          ownerId: owner.ownerId,
          customerId: found.activation.customerId,
          action: 'staff.sessions.revoke',
          entityType: 'staff',
          entityId: found.id,
          data: { username: found.username, localId },
        });
      });
      res.json({ ok: true });
    },
  );

  router.post(
    '/control/devices/:id/staff/:localId/status',
    ...sensitive,
    async (req, res) => {
      const owner = getOwner(res);
      const { id, localId } = ids(req.params);
      const { enable, reason } = parse(
        z.object({ enable: z.boolean(), reason: reasonSchema }),
        req.body,
      );
      if (!enable && !reason) throw errors.validation([{ path: 'reason' }]);
      await db.$transaction(async (tx) => {
        const found = await person(tx, id, localId);
        await queueCommand(
          tx,
          id,
          {
            type: 'set_status',
            localId,
            enable,
            ...(reason ? { reason } : {}),
          },
          now(),
        );
        await controlAudit(tx, req, {
          ownerId: owner.ownerId,
          customerId: found.activation.customerId,
          action: enable ? 'staff.enable' : 'staff.disable',
          entityType: 'staff',
          entityId: found.id,
          data: {
            username: found.username,
            localId,
            ...(reason ? { reason } : {}),
          },
        });
      });
      res.json({ ok: true });
    },
  );

  router.post(
    '/control/devices/:id/staff/:localId/login-devices/:deviceId',
    ...sensitive,
    async (req, res) => {
      const owner = getOwner(res);
      const { id, localId } = ids(req.params);
      const deviceId = parse(z.uuid(), req.params.deviceId);
      const { action, reason } = parse(
        z.object({
          action: z.enum(['revoke', 'block', 'reopen']),
          reason: reasonSchema,
        }),
        req.body,
      );
      await db.$transaction(async (tx) => {
        const found = await person(tx, id, localId);
        const devices = (Array.isArray(found.devices)
          ? found.devices
          : []) as unknown as DeviceJson[];
        const device = devices.find((row) => row.id === deviceId);
        if (!device) throw errors.notFound();
        await queueCommand(
          tx,
          id,
          {
            type: 'login_device',
            localId,
            deviceId,
            action,
            ...(reason ? { reason } : {}),
          },
          now(),
        );
        await controlAudit(tx, req, {
          ownerId: owner.ownerId,
          customerId: found.activation.customerId,
          action: `staff.login_device.${action}`,
          entityType: 'staff',
          entityId: found.id,
          data: {
            username: found.username,
            device: device.name,
            deviceId,
            ...(reason ? { reason } : {}),
          },
        });
      });
      res.json({ ok: true });
    },
  );

  // Remote access through the central address for one restaurant server: the
  // SUPER_OWNER's switch and the business code remote users type. The restaurant's own
  // Owner must also switch it on (Admin → Kirish qurilmalari); new devices still wait
  // for that Owner's approval.
  router.put('/control/devices/:id/remote', ...sensitive, async (req, res) => {
    const owner = getOwner(res);
    const id = parse(z.uuid(), req.params.id);
    const input = parse(
      z.object({
        allowed: z.boolean(),
        code: relayCodeSchema.nullable().optional(),
      }),
      req.body,
    );
    if (input.allowed && !input.code)
      throw errors.validation([{ path: 'code' }]);
    const activation = await db.controlActivation.findUnique({ where: { id } });
    if (!activation) throw errors.notFound();
    const code = input.allowed ? input.code! : activation.remoteCode;
    if (input.allowed) {
      const taken = await db.controlActivation.findFirst({
        where: { remoteCode: code, id: { not: id } },
        select: { id: true },
      });
      if (taken) throw new AppError(409, 'RELAY_CODE_TAKEN', 'relayCodeTaken');
    }
    await db.$transaction(async (tx) => {
      await tx.controlActivation.update({
        where: { id },
        data: { remoteAllowed: input.allowed, remoteCode: code },
      });
      await controlAudit(tx, req, {
        ownerId: owner.ownerId,
        customerId: activation.customerId,
        action: input.allowed ? 'device.remote.allow' : 'device.remote.deny',
        entityType: 'device',
        entityId: id,
        data: { code },
      });
    });
    if (!input.allowed) services.relayHub?.disconnect(id);
    res.json({
      ok: true,
      remoteAllowed: input.allowed,
      remoteCode: code,
      online: !!code && !!services.relayHub?.connected(code),
    });
  });

  return router;
}
