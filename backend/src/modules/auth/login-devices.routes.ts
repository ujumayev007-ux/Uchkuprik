import { Router, type Request } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import type { Services } from '../../context.js';
import { AppError, errors, parse } from '../../http/errors.js';
import { sha256 } from '../../lib/crypto.js';
import { messages } from '../../messages.js';
import { audit } from '../audit/audit.js';
import {
  TTL_MAX,
  TTL_MIN,
  loginDeviceCookie,
  ownerView,
  publicRequest,
} from './login-devices.js';
import {
  getAuth,
  parseCookie,
  requireAuth,
  requireRecentAuth,
  type AuthContext,
} from './session.js';

/**
 * Restaurant Owner: sign-in requests from new computers and phones, approved devices
 * (rename, revoke, end their sessions) and the answer time. Every query is limited to
 * the Owner's own restaurant (tenantId of the session), never another one.
 */
export function loginDevicesRouter(services: Services) {
  const { db } = services;
  const router = Router();
  const now = () => services.now?.() ?? new Date();
  const statusLimiter = rateLimit({
    windowMs: 60_000,
    limit: 60,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { code: 'RATE_LIMITED', message: messages.rateLimited },
  });

  const requireOwner = (auth: AuthContext) => {
    if (auth.tenantKind !== 'BUSINESS' || !auth.roleKeys.includes('owner'))
      throw new AppError(403, 'OWNER_ONLY', 'loginDeviceOwnerOnly');
  };
  const stale = () =>
    new AppError(409, 'REQUEST_STALE', 'loginDeviceRequestStale');

  /** Requests nobody answered in time become EXPIRED (recorded once each). */
  async function expireOld(tenantId: string, req: Request) {
    const old = await db.loginDevice.findMany({
      where: { tenantId, status: 'PENDING', expiresAt: { lte: now() } },
      select: { id: true, userId: true },
    });
    for (const row of old) {
      const changed = await db.loginDevice.updateMany({
        where: { id: row.id, status: 'PENDING', expiresAt: { lte: now() } },
        data: { status: 'EXPIRED' },
      });
      if (changed.count)
        await audit(db, req, {
          tenantId,
          actorUserId: row.userId,
          action: 'auth.device.expired',
          entityType: 'login_device',
          entityId: row.id,
        });
    }
  }

  // --- The waiting device: what happened to its request (its own key only) ---
  router.get('/auth/login-device/status', statusLimiter, async (req, res) => {
    const id = parse(z.uuid(), req.query.requestId);
    const key = parseCookie(
      req.headers.cookie,
      loginDeviceCookie(services.secureCookies),
    );
    if (!key) throw errors.notFound();
    const device = await db.loginDevice.findFirst({
      where: { id, keyHash: sha256(key) },
    });
    if (!device) throw errors.notFound();
    res.json(publicRequest(device, now()));
  });

  // --- Owner ---
  router.get(
    '/auth/login-devices/pending',
    requireAuth(),
    async (_req, res) => {
      const auth = getAuth(res);
      requireOwner(auth);
      const pending = await db.loginDevice.count({
        where: {
          tenantId: auth.tenantId,
          status: 'PENDING',
          expiresAt: { gt: now() },
        },
      });
      res.json({ pending });
    },
  );

  router.get('/auth/login-devices', requireAuth(), async (req, res) => {
    const auth = getAuth(res);
    requireOwner(auth);
    await expireOld(auth.tenantId, req);
    const [devices, tenant] = await Promise.all([
      db.loginDevice.findMany({
        where: { tenantId: auth.tenantId },
        include: { user: { select: { displayName: true, username: true } } },
        orderBy: [{ requestedAt: 'desc' }, { createdAt: 'desc' }],
        take: 500,
      }),
      db.tenant.findUniqueOrThrow({
        where: { id: auth.tenantId },
        select: { loginApprovalTtlMinutes: true },
      }),
    ]);
    const sessions = await db.session.groupBy({
      by: ['loginDeviceId'],
      where: {
        tenantId: auth.tenantId,
        loginDeviceId: { in: devices.map((device) => device.id) },
        revokedAt: null,
        expiresAt: { gt: now() },
        idleExpiresAt: { gt: now() },
      },
      _count: { _all: true },
    });
    const active = new Map(
      sessions.map((row) => [row.loginDeviceId, row._count._all]),
    );
    const current = await db.session.findUnique({
      where: { id: auth.sessionId },
      select: { loginDeviceId: true },
    });
    res.json({
      ttlMinutes: tenant.loginApprovalTtlMinutes,
      currentDeviceId: current?.loginDeviceId ?? null,
      devices: devices.map((device) =>
        ownerView(device, now(), active.get(device.id) ?? 0),
      ),
    });
  });

  const decision = z.object({ requestNonce: z.uuid() });

  router.post(
    '/auth/login-devices/:id/approve',
    requireAuth(),
    requireRecentAuth(services),
    async (req, res) => {
      const auth = getAuth(res);
      requireOwner(auth);
      const id = parse(z.uuid(), req.params.id);
      const { requestNonce } = parse(decision, req.body);
      await db.$transaction(async (tx) => {
        // One answer per request: an old link or a repeated click changes nothing.
        const changed = await tx.loginDevice.updateMany({
          where: {
            id,
            tenantId: auth.tenantId,
            status: 'PENDING',
            requestNonce,
            expiresAt: { gt: now() },
          },
          data: {
            status: 'APPROVED',
            approvedAt: now(),
            approvedVia: 'owner',
            decidedAt: now(),
            decidedById: auth.userId,
            requestNonce: null,
            revokedAt: null,
          },
        });
        if (!changed.count) throw stale();
        const device = await tx.loginDevice.findUniqueOrThrow({
          where: { id },
        });
        await audit(tx, req, {
          tenantId: auth.tenantId,
          actorUserId: auth.userId,
          action: 'auth.device.approve',
          entityType: 'login_device',
          entityId: id,
          data: {
            userId: device.userId,
            device: device.name,
            kind: device.kind,
            ip: device.lastIp,
          },
        });
      });
      res.json({ ok: true });
    },
  );

  router.post(
    '/auth/login-devices/:id/reject',
    requireAuth(),
    async (req, res) => {
      const auth = getAuth(res);
      requireOwner(auth);
      const id = parse(z.uuid(), req.params.id);
      const { requestNonce } = parse(decision, req.body);
      await db.$transaction(async (tx) => {
        const changed = await tx.loginDevice.updateMany({
          where: {
            id,
            tenantId: auth.tenantId,
            status: 'PENDING',
            requestNonce,
          },
          data: {
            status: 'REJECTED',
            decidedAt: now(),
            decidedById: auth.userId,
            requestNonce: null,
          },
        });
        if (!changed.count) throw stale();
        const device = await tx.loginDevice.findUniqueOrThrow({
          where: { id },
        });
        await audit(tx, req, {
          tenantId: auth.tenantId,
          actorUserId: auth.userId,
          action: 'auth.device.reject',
          entityType: 'login_device',
          entityId: id,
          data: {
            userId: device.userId,
            device: device.name,
            ip: device.lastIp,
          },
        });
      });
      res.json({ ok: true });
    },
  );

  /** Ends every open session that was signed in on this device. */
  async function endSessions(
    tx: Parameters<Parameters<typeof db.$transaction>[0]>[0],
    tenantId: string,
    id: string,
    reason: string,
  ) {
    const result = await tx.session.updateMany({
      where: { tenantId, loginDeviceId: id, revokedAt: null },
      data: { revokedAt: now(), revokeReason: reason },
    });
    return result.count;
  }

  router.post(
    '/auth/login-devices/:id/revoke',
    requireAuth(),
    requireRecentAuth(services),
    async (req, res) => {
      const auth = getAuth(res);
      requireOwner(auth);
      const id = parse(z.uuid(), req.params.id);
      const ended = await db.$transaction(async (tx) => {
        const changed = await tx.loginDevice.updateMany({
          where: { id, tenantId: auth.tenantId, status: 'APPROVED' },
          data: {
            status: 'REVOKED',
            revokedAt: now(),
            decidedAt: now(),
            decidedById: auth.userId,
          },
        });
        if (!changed.count) throw errors.notFound();
        const count = await endSessions(
          tx,
          auth.tenantId,
          id,
          'login_device_revoked',
        );
        await audit(tx, req, {
          tenantId: auth.tenantId,
          actorUserId: auth.userId,
          action: 'auth.device.revoke',
          entityType: 'login_device',
          entityId: id,
          data: { sessionsEnded: count },
        });
        return count;
      });
      res.json({ ok: true, sessionsEnded: ended });
    },
  );

  router.post(
    '/auth/login-devices/:id/end-sessions',
    requireAuth(),
    requireRecentAuth(services),
    async (req, res) => {
      const auth = getAuth(res);
      requireOwner(auth);
      const id = parse(z.uuid(), req.params.id);
      const ended = await db.$transaction(async (tx) => {
        const device = await tx.loginDevice.findFirst({
          where: { id, tenantId: auth.tenantId },
          select: { id: true },
        });
        if (!device) throw errors.notFound();
        const count = await endSessions(
          tx,
          auth.tenantId,
          id,
          'login_device_sessions_ended',
        );
        await audit(tx, req, {
          tenantId: auth.tenantId,
          actorUserId: auth.userId,
          action: 'auth.device.end_sessions',
          entityType: 'login_device',
          entityId: id,
          data: { sessionsEnded: count },
        });
        return count;
      });
      res.json({ ok: true, sessionsEnded: ended });
    },
  );

  router.patch('/auth/login-devices/:id', requireAuth(), async (req, res) => {
    const auth = getAuth(res);
    requireOwner(auth);
    const id = parse(z.uuid(), req.params.id);
    const { name } = parse(
      z.object({ name: z.string().trim().min(1).max(80) }),
      req.body,
    );
    await db.$transaction(async (tx) => {
      const changed = await tx.loginDevice.updateMany({
        where: { id, tenantId: auth.tenantId },
        data: { name },
      });
      if (!changed.count) throw errors.notFound();
      await audit(tx, req, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'auth.device.rename',
        entityType: 'login_device',
        entityId: id,
        data: { name },
      });
    });
    res.json({ ok: true });
  });

  // A rejected device may ask again: the record stays (history, and an Owner device
  // once approved never counts as "the first owner device" again), marked EXPIRED so
  // the next sign-in there creates a new request. Revoked and expired ones ask anyway.
  router.post(
    '/auth/login-devices/:id/reopen',
    requireAuth(),
    async (req, res) => {
      const auth = getAuth(res);
      requireOwner(auth);
      const id = parse(z.uuid(), req.params.id);
      await db.$transaction(async (tx) => {
        const device = await tx.loginDevice.findFirst({
          where: { id, tenantId: auth.tenantId, status: 'REJECTED' },
        });
        if (!device) throw errors.notFound();
        await tx.loginDevice.update({
          where: { id },
          data: {
            status: 'EXPIRED',
            decidedAt: now(),
            decidedById: auth.userId,
          },
        });
        await audit(tx, req, {
          tenantId: auth.tenantId,
          actorUserId: auth.userId,
          action: 'auth.device.reopen',
          entityType: 'login_device',
          entityId: id,
          data: { userId: device.userId, device: device.name },
        });
      });
      res.json({ ok: true });
    },
  );

  router.put(
    '/auth/login-devices/settings',
    requireAuth(),
    async (req, res) => {
      const auth = getAuth(res);
      requireOwner(auth);
      const { ttlMinutes } = parse(
        z.object({ ttlMinutes: z.number().int().min(TTL_MIN).max(TTL_MAX) }),
        req.body,
      );
      await db.$transaction(async (tx) => {
        await tx.tenant.update({
          where: { id: auth.tenantId },
          data: { loginApprovalTtlMinutes: ttlMinutes },
        });
        await audit(tx, req, {
          tenantId: auth.tenantId,
          actorUserId: auth.userId,
          action: 'auth.device.settings',
          entityType: 'tenant',
          entityId: auth.tenantId,
          data: { ttlMinutes },
        });
      });
      res.json({ ok: true });
    },
  );

  return router;
}
