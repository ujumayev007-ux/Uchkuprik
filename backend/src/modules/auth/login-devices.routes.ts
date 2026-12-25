import { Router, type Request } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import type { Services } from '../../context.js';
import { AppError, errors, parse } from '../../http/errors.js';
import { sha256 } from '../../lib/crypto.js';
import { messages } from '../../messages.js';
import { audit } from '../audit/audit.js';
import { randomUUID } from 'node:crypto';
import {
  ADMIN_APPROVER_PERMISSION,
  TTL_MAX,
  TTL_MIN,
  isRemoteRequest,
  loginDeviceCookie,
  ownerApprovalRequired,
  ownerView,
  publicRequest,
} from './login-devices.js';
import {
  cookieNames,
  createSession,
  getAuth,
  parseCookie,
  requireAuth,
  requireRecentAuth,
  setCookie,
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

  // --- The waiting device, after the Owner approved: the sign-in finishes once ---
  // Proof: this browser's device key (cookie) + the request id + the one-time token the
  // waiting screen got instead of keeping the password. Bound to the restaurant, the
  // employee, this device and this request; a second use, another device, another
  // restaurant, an expired, rejected, revoked or blocked request never signs in.
  router.post(
    '/auth/login-device/complete',
    statusLimiter,
    async (req, res) => {
      const input = parse(
        z.object({
          requestId: z.uuid(),
          token: z.string().min(20).max(200),
        }),
        req.body,
      );
      const key = parseCookie(
        req.headers.cookie,
        loginDeviceCookie(services.secureCookies),
      );
      const refused = (
        reason: string,
        device?: { id: string; tenantId: string; userId: string },
      ) =>
        audit(db, req, {
          ...(device
            ? { tenantId: device.tenantId, actorUserId: device.userId }
            : {}),
          action: 'auth.device.complete',
          outcome: 'DENIED',
          ...(device
            ? { entityType: 'login_device', entityId: device.id }
            : {}),
          data: { reason },
        });
      if (!key) {
        await refused('no_device_key');
        throw errors.notFound();
      }
      const device = await db.loginDevice.findFirst({
        where: { id: input.requestId, keyHash: sha256(key) },
        include: { user: { include: { tenant: true } } },
      });
      if (
        !device ||
        !device.completionHash ||
        device.completionHash !== sha256(input.token)
      ) {
        await refused('unknown_request', device ?? undefined);
        throw errors.notFound();
      }
      const remote = isRemoteRequest(req);
      const relayTenant = (req as Request & { ffRelayTenant?: string })
        .ffRelayTenant;
      if (
        device.remote !== remote ||
        (remote && relayTenant !== device.tenantId)
      ) {
        await refused('other_network', device);
        throw new AppError(403, 'REQUEST_STALE', 'loginDeviceRequestStale');
      }
      if (device.status !== 'APPROVED') {
        await refused(`status_${device.status.toLowerCase()}`, device);
        throw new AppError(409, 'REQUEST_STALE', 'loginDeviceRequestStale');
      }
      if (device.completedAt) {
        await refused('already_used', device);
        throw new AppError(409, 'REQUEST_STALE', 'loginDeviceRequestStale');
      }
      // Approved for this request (not an older approval), within the answer time.
      const answerTtlMs = device.user.tenant.loginApprovalTtlMinutes * 60_000;
      if (
        !device.approvedAt ||
        !device.requestedAt ||
        device.approvedAt < device.requestedAt ||
        now().getTime() - device.approvedAt.getTime() > answerTtlMs
      ) {
        await refused('expired', device);
        throw new AppError(409, 'REQUEST_STALE', 'loginDeviceRequestStale');
      }
      const user = device.user;
      if (
        user.status !== 'ACTIVE' ||
        user.deletedAt ||
        (user.lockedUntil && user.lockedUntil > now()) ||
        user.tenant.status !== 'ACTIVE'
      ) {
        await refused('user_unavailable', device);
        throw new AppError(401, 'INVALID_CREDENTIALS', 'invalidCredentials');
      }
      const mfaPending = user.mfaEnabledAt !== null;
      const created = await db.$transaction(async (tx) => {
        // Used once: the first finish wins, a replay finds completedAt set.
        const used = await tx.loginDevice.updateMany({
          where: { id: device.id, completedAt: null, status: 'APPROVED' },
          data: {
            completedAt: now(),
            completionHash: null,
            lastUsedAt: now(),
            lastIp: req.ip ?? null,
          },
        });
        if (!used.count) return null;
        const branch = await tx.branch.findFirst({
          where: {
            tenantId: user.tenantId,
            isActive: true,
            deletedAt: null,
            ...(user.allBranches
              ? {}
              : { users: { some: { userId: user.id } } }),
          },
          orderBy: { createdAt: 'asc' },
          select: { id: true },
        });
        await tx.user.update({
          where: { id: user.id },
          data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: now() },
        });
        const session = await createSession(tx, services, {
          tenantId: user.tenantId,
          userId: user.id,
          authMethod: 'PASSWORD',
          mfaVerified: !mfaPending,
          branchId: branch?.id ?? null,
          deviceId: null,
          loginDeviceId: device.id,
          req,
        });
        await audit(tx, req, {
          tenantId: user.tenantId,
          actorUserId: user.id,
          action: 'auth.login',
          entityType: 'session',
          entityId: session.session.id,
          data: {
            via: 'device_approval_completion',
            loginDeviceId: device.id,
            device: device.name,
            remote: device.remote,
            mfaPending,
          },
        });
        return session;
      });
      if (!created) {
        await refused('already_used', device);
        throw new AppError(409, 'REQUEST_STALE', 'loginDeviceRequestStale');
      }
      setCookie(
        res,
        services,
        cookieNames(services.secureCookies).session,
        created.token,
        created.maxAgeMs,
      );
      res.json({ mfaRequired: mfaPending });
    },
  );

  // --- Admin and restaurant owner ---

  type Viewer = 'owner' | 'admin';
  /** Owner: every device. Admin (users.manage): devices of non-owner staff only. */
  const viewerOf = (auth: AuthContext): Viewer => {
    if (auth.tenantKind !== 'BUSINESS')
      throw new AppError(403, 'OWNER_ONLY', 'loginDeviceOwnerOnly');
    if (auth.roleKeys.includes('owner')) return 'owner';
    if (auth.permissions.has(ADMIN_APPROVER_PERMISSION)) return 'admin';
    throw new AppError(403, 'OWNER_ONLY', 'loginDeviceOwnerOnly');
  };
  const notYours = () =>
    new AppError(403, 'NOT_YOUR_REQUEST', 'loginDeviceNotYours');
  // Rows an Admin may see and answer: staff who are not owners, never the Admin's own.
  const adminScope = (auth: AuthContext) => ({
    userId: { not: auth.userId },
    user: { roles: { none: { role: { systemKey: 'owner' } } } },
  });
  const scopeFor = (auth: AuthContext, viewer: Viewer) =>
    viewer === 'owner' ? {} : adminScope(auth);
  const reasonSchema = z.string().trim().max(300).optional();

  router.get(
    '/auth/login-devices/pending',
    requireAuth(),
    async (_req, res) => {
      const auth = getAuth(res);
      const viewer = viewerOf(auth);
      const pending = await db.loginDevice.count({
        where: {
          tenantId: auth.tenantId,
          status: 'PENDING',
          expiresAt: { gt: now() },
          ...(viewer === 'admin'
            ? { ...adminScope(auth), stage: 'ADMIN' }
            : {}),
        },
      });
      res.json({ pending, viewer });
    },
  );

  router.get('/auth/login-devices', requireAuth(), async (req, res) => {
    const auth = getAuth(res);
    const viewer = viewerOf(auth);
    await expireOld(auth.tenantId, req);
    const [devices, tenant, roles] = await Promise.all([
      db.loginDevice.findMany({
        where: { tenantId: auth.tenantId, ...scopeFor(auth, viewer) },
        include: {
          user: {
            select: {
              displayName: true,
              username: true,
              roles: {
                select: { role: { select: { name: true, systemKey: true } } },
              },
            },
          },
        },
        orderBy: [{ requestedAt: 'desc' }, { createdAt: 'desc' }],
        take: 500,
      }),
      db.tenant.findUniqueOrThrow({
        where: { id: auth.tenantId },
        select: {
          loginApprovalTtlMinutes: true,
          loginOwnerApproval: true,
          loginOwnerRoleIds: true,
          remoteAccess: true,
        },
      }),
      db.role.findMany({
        where: { tenantId: auth.tenantId },
        select: { id: true, name: true, systemKey: true },
        orderBy: { name: 'asc' },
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
      viewer,
      ttlMinutes: tenant.loginApprovalTtlMinutes,
      ttlMin: TTL_MIN,
      ttlMax: TTL_MAX,
      policy: {
        ownerApproval: tenant.loginOwnerApproval,
        ownerRoleIds: tenant.loginOwnerRoleIds,
        remoteAccess: tenant.remoteAccess,
      },
      roles: roles.filter((role) => role.systemKey !== 'owner'),
      currentDeviceId: current?.loginDeviceId ?? null,
      devices: devices.map((device) =>
        ownerView(device, now(), active.get(device.id) ?? 0),
      ),
    });
  });

  const decision = z.object({
    requestNonce: z.uuid(),
    reason: reasonSchema,
  });

  /**
   * One answer to one request (the nonce): an old link or a repeated click changes
   * nothing. The owner's approval completes any stage; an Admin's approval completes
   * the ADMIN stage and, when the policy asks for it, hands the request to the owner
   * (new nonce, new answer time). Approving a device never changes the employee's roles.
   */
  async function approve(
    req: Request,
    auth: AuthContext,
    viewer: Viewer,
    id: string,
    requestNonce: string,
    reason: string | undefined,
  ) {
    return db.$transaction(async (tx) => {
      const device = await tx.loginDevice.findFirst({
        where: {
          id,
          tenantId: auth.tenantId,
          status: 'PENDING',
          requestNonce,
          expiresAt: { gt: now() },
        },
        include: {
          user: {
            select: {
              username: true,
              roles: {
                select: { role: { select: { name: true, systemKey: true } } },
              },
            },
          },
        },
      });
      if (!device) throw stale();
      const ownerUser = device.user.roles.some(
        (row) => row.role.systemKey === 'owner',
      );
      const roles = device.user.roles.map((row) => row.role.name);
      if (viewer === 'admin') {
        if (
          (device.stage ?? 'OWNER') !== 'ADMIN' ||
          ownerUser ||
          device.userId === auth.userId
        )
          throw notYours();
        if (await ownerApprovalRequired(tx, device)) {
          const tenant = await tx.tenant.findUniqueOrThrow({
            where: { id: auth.tenantId },
            select: { loginApprovalTtlMinutes: true },
          });
          const changed = await tx.loginDevice.updateMany({
            where: { id, status: 'PENDING', requestNonce },
            data: {
              stage: 'OWNER',
              adminApprovedAt: now(),
              adminApprovedById: auth.userId,
              decisionReason: reason ?? null,
              requestNonce: randomUUID(),
              expiresAt: new Date(
                now().getTime() + tenant.loginApprovalTtlMinutes * 60_000,
              ),
            },
          });
          if (!changed.count) throw stale();
          await audit(tx, req, {
            tenantId: auth.tenantId,
            actorUserId: auth.userId,
            action: 'auth.device.admin_approve',
            entityType: 'login_device',
            entityId: id,
            data: {
              userId: device.userId,
              username: device.user.username,
              device: device.name,
              ip: device.lastIp,
              remote: device.remote,
              // The employee's roles as confirmed; the approval changes none of them.
              roles,
              next: 'OWNER',
              ...(reason ? { reason } : {}),
            },
          });
          return 'OWNER' as const;
        }
      }
      const changed = await tx.loginDevice.updateMany({
        where: { id, status: 'PENDING', requestNonce },
        data: {
          status: 'APPROVED',
          approvedAt: now(),
          approvedVia: viewer,
          decidedAt: now(),
          decidedById: auth.userId,
          requestNonce: null,
          stage: null,
          decisionReason: reason ?? null,
          revokedAt: null,
          ...(viewer === 'admin'
            ? { adminApprovedAt: now(), adminApprovedById: auth.userId }
            : {}),
        },
      });
      if (!changed.count) throw stale();
      await audit(tx, req, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'auth.device.approve',
        entityType: 'login_device',
        entityId: id,
        data: {
          userId: device.userId,
          username: device.user.username,
          device: device.name,
          kind: device.kind,
          ip: device.lastIp,
          remote: device.remote,
          by: viewer,
          roles,
          ...(reason ? { reason } : {}),
        },
      });
      return 'APPROVED' as const;
    });
  }

  router.post(
    '/auth/login-devices/:id/approve',
    requireAuth(),
    requireRecentAuth(services),
    async (req, res) => {
      const auth = getAuth(res);
      const viewer = viewerOf(auth);
      const id = parse(z.uuid(), req.params.id);
      const { requestNonce, reason } = parse(decision, req.body);
      const result = await approve(req, auth, viewer, id, requestNonce, reason);
      res.json({
        ok: true,
        status: result === 'OWNER' ? 'PENDING' : 'APPROVED',
        stage: result === 'OWNER' ? 'OWNER' : null,
      });
    },
  );

  async function reject(
    req: Request,
    auth: AuthContext,
    viewer: Viewer,
    id: string,
    requestNonce: string,
    reason: string | undefined,
  ) {
    await db.$transaction(async (tx) => {
      const device = await tx.loginDevice.findFirst({
        where: {
          id,
          tenantId: auth.tenantId,
          status: 'PENDING',
          requestNonce,
          ...scopeFor(auth, viewer),
        },
      });
      if (!device) throw stale();
      if (viewer === 'admin' && (device.stage ?? 'OWNER') !== 'ADMIN')
        throw notYours();
      const changed = await tx.loginDevice.updateMany({
        where: { id, status: 'PENDING', requestNonce },
        data: {
          status: 'REJECTED',
          decidedAt: now(),
          decidedById: auth.userId,
          requestNonce: null,
          stage: null,
          decisionReason: reason ?? null,
        },
      });
      if (!changed.count) throw stale();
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
          remote: device.remote,
          by: viewer,
          ...(reason ? { reason } : {}),
        },
      });
    });
  }

  router.post(
    '/auth/login-devices/:id/reject',
    requireAuth(),
    async (req, res) => {
      const auth = getAuth(res);
      const viewer = viewerOf(auth);
      const id = parse(z.uuid(), req.params.id);
      const { requestNonce, reason } = parse(decision, req.body);
      await reject(req, auth, viewer, id, requestNonce, reason);
      res.json({ ok: true });
    },
  );

  // Several clearly selected requests at once; each one is answered (and audited) on
  // its own, with the same checks as a single answer. Failures are reported per row.
  router.post(
    '/auth/login-devices/bulk',
    requireAuth(),
    requireRecentAuth(services),
    async (req, res) => {
      const auth = getAuth(res);
      const viewer = viewerOf(auth);
      const input = parse(
        z.object({
          action: z.enum(['approve', 'reject']),
          reason: reasonSchema,
          items: z
            .array(z.object({ id: z.uuid(), requestNonce: z.uuid() }))
            .min(1)
            .max(50),
        }),
        req.body,
      );
      const results: {
        id: string;
        ok: boolean;
        status?: string;
        code?: string;
      }[] = [];
      for (const item of input.items) {
        try {
          if (input.action === 'approve') {
            const result = await approve(
              req,
              auth,
              viewer,
              item.id,
              item.requestNonce,
              input.reason,
            );
            results.push({
              id: item.id,
              ok: true,
              status: result === 'OWNER' ? 'PENDING' : 'APPROVED',
            });
          } else {
            await reject(
              req,
              auth,
              viewer,
              item.id,
              item.requestNonce,
              input.reason,
            );
            results.push({ id: item.id, ok: true, status: 'REJECTED' });
          }
        } catch (error) {
          results.push({
            id: item.id,
            ok: false,
            code: error instanceof AppError ? error.code : 'ERROR',
          });
        }
      }
      res.json({ results });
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
      const viewer = viewerOf(auth);
      const id = parse(z.uuid(), req.params.id);
      const { reason } = parse(
        z.object({ reason: reasonSchema }),
        req.body ?? {},
      );
      const ended = await db.$transaction(async (tx) => {
        const changed = await tx.loginDevice.updateMany({
          where: {
            id,
            tenantId: auth.tenantId,
            status: 'APPROVED',
            ...scopeFor(auth, viewer),
          },
          data: {
            status: 'REVOKED',
            revokedAt: now(),
            decidedAt: now(),
            decidedById: auth.userId,
            decisionReason: reason ?? null,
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
          data: {
            sessionsEnded: count,
            by: viewer,
            ...(reason ? { reason } : {}),
          },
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
      const viewer = viewerOf(auth);
      const id = parse(z.uuid(), req.params.id);
      const ended = await db.$transaction(async (tx) => {
        const device = await tx.loginDevice.findFirst({
          where: { id, tenantId: auth.tenantId, ...scopeFor(auth, viewer) },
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
          data: { sessionsEnded: count, by: viewer },
        });
        return count;
      });
      res.json({ ok: true, sessionsEnded: ended });
    },
  );

  // Owner only: a blocked device never asks again until it is unblocked.
  router.post(
    '/auth/login-devices/:id/block',
    requireAuth(),
    requireRecentAuth(services),
    async (req, res) => {
      const auth = getAuth(res);
      requireOwner(auth);
      const id = parse(z.uuid(), req.params.id);
      const { reason } = parse(
        z.object({ reason: reasonSchema }),
        req.body ?? {},
      );
      const ended = await db.$transaction(async (tx) => {
        const changed = await tx.loginDevice.updateMany({
          where: { id, tenantId: auth.tenantId, status: { not: 'BLOCKED' } },
          data: {
            status: 'BLOCKED',
            revokedAt: now(),
            decidedAt: now(),
            decidedById: auth.userId,
            requestNonce: null,
            stage: null,
            decisionReason: reason ?? null,
          },
        });
        if (!changed.count) throw errors.notFound();
        const count = await endSessions(
          tx,
          auth.tenantId,
          id,
          'login_device_blocked',
        );
        await audit(tx, req, {
          tenantId: auth.tenantId,
          actorUserId: auth.userId,
          action: 'auth.device.block',
          entityType: 'login_device',
          entityId: id,
          data: { sessionsEnded: count, ...(reason ? { reason } : {}) },
        });
        return count;
      });
      res.json({ ok: true, sessionsEnded: ended });
    },
  );

  router.patch('/auth/login-devices/:id', requireAuth(), async (req, res) => {
    const auth = getAuth(res);
    const viewer = viewerOf(auth);
    const id = parse(z.uuid(), req.params.id);
    const input = parse(
      z.object({
        name: z.string().trim().min(1).max(80).optional(),
        // The owner's own note about this device.
        ownerNote: z.string().trim().max(300).nullable().optional(),
      }),
      req.body,
    );
    if (input.ownerNote !== undefined) requireOwner(auth);
    if (input.name === undefined && input.ownerNote === undefined)
      throw errors.validation([{ path: 'name' }]);
    await db.$transaction(async (tx) => {
      const changed = await tx.loginDevice.updateMany({
        where: { id, tenantId: auth.tenantId, ...scopeFor(auth, viewer) },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.ownerNote !== undefined
            ? { ownerNote: input.ownerNote || null }
            : {}),
        },
      });
      if (!changed.count) throw errors.notFound();
      await audit(tx, req, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'auth.device.rename',
        entityType: 'login_device',
        entityId: id,
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.ownerNote !== undefined ? { note: true } : {}),
        },
      });
    });
    res.json({ ok: true });
  });

  // A rejected device may ask again (and a blocked one, by the owner only): the record
  // stays (history, and an Owner device once approved never counts as "the first owner
  // device" again), marked EXPIRED so the next sign-in there creates a new request.
  router.post(
    '/auth/login-devices/:id/reopen',
    requireAuth(),
    async (req, res) => {
      const auth = getAuth(res);
      const viewer = viewerOf(auth);
      const id = parse(z.uuid(), req.params.id);
      await db.$transaction(async (tx) => {
        const device = await tx.loginDevice.findFirst({
          where: {
            id,
            tenantId: auth.tenantId,
            status:
              viewer === 'owner' ? { in: ['REJECTED', 'BLOCKED'] } : 'REJECTED',
            ...scopeFor(auth, viewer),
          },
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
          action:
            device.status === 'BLOCKED'
              ? 'auth.device.unblock'
              : 'auth.device.reopen',
          entityType: 'login_device',
          entityId: id,
          data: { userId: device.userId, device: device.name, by: viewer },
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
      const input = parse(
        z.object({
          ttlMinutes: z.number().int().min(TTL_MIN).max(TTL_MAX).optional(),
          ownerApproval: z.enum(['ALL', 'ROLES', 'REMOTE_ONLY']).optional(),
          ownerRoleIds: z.array(z.uuid()).max(50).optional(),
          remoteAccess: z.boolean().optional(),
        }),
        req.body,
      );
      await db.$transaction(async (tx) => {
        if (input.ownerRoleIds?.length) {
          const found = await tx.role.count({
            where: { tenantId: auth.tenantId, id: { in: input.ownerRoleIds } },
          });
          if (found !== new Set(input.ownerRoleIds).size)
            throw errors.validation([{ path: 'ownerRoleIds' }]);
        }
        await tx.tenant.update({
          where: { id: auth.tenantId },
          data: {
            ...(input.ttlMinutes !== undefined
              ? { loginApprovalTtlMinutes: input.ttlMinutes }
              : {}),
            ...(input.ownerApproval !== undefined
              ? { loginOwnerApproval: input.ownerApproval }
              : {}),
            ...(input.ownerRoleIds !== undefined
              ? { loginOwnerRoleIds: [...new Set(input.ownerRoleIds)] }
              : {}),
            ...(input.remoteAccess !== undefined
              ? { remoteAccess: input.remoteAccess }
              : {}),
          },
        });
        await audit(tx, req, {
          tenantId: auth.tenantId,
          actorUserId: auth.userId,
          action:
            input.remoteAccess !== undefined
              ? 'auth.remote.settings'
              : 'auth.device.settings',
          entityType: 'tenant',
          entityId: auth.tenantId,
          data: input,
        });
      });
      res.json({ ok: true });
    },
  );

  return router;
}
