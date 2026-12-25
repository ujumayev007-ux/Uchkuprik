import { randomBytes, randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import type { Services } from '../../context.js';
import type { Db, Tx } from '../../db.js';
import type { LoginDevice } from '../../generated/prisma/client.js';
import { randomToken, sha256 } from '../../lib/crypto.js';
import { audit } from '../audit/audit.js';
import { localTime, notify } from '../notifications/notify.js';
import { cookieNames, parseCookie, setCookie } from './session.js';

/**
 * Sign-in with username and password from several computers and phones.
 *
 * Every browser (the FastFood windows, the Android apps and ordinary browsers alike)
 * keeps a random key in an httpOnly cookie; only its SHA-256 is stored. The first
 * password sign-in of a user on a key the restaurant Owner has not approved creates a
 * PENDING request instead of a session. The Owner approves or rejects it; after an
 * approval the same account signs in there again without asking, until the Owner
 * revokes the device or it stays unused for IDLE_DAYS.
 *
 * Approved without asking (recorded in the audit log, never silently):
 * - a terminal the Owner already approved (registered FastFood terminal cookie);
 * - the restaurant server computer itself (loopback address on a self-hosted install);
 * - the very first device of the restaurant's owners (nobody could approve it), only
 *   while no owner device was ever approved.
 */

const DAY = 24 * 60 * 60_000;
// Cookies live at most 400 days in browsers; the key is renewed on every sign-in.
const KEY_MAX_AGE_MS = 400 * DAY;
// An approved device unused this long must be approved again.
export const IDLE_DAYS = 180;
// How long an unanswered sign-in request waits for the Owner: 15 minutes to 1 year.
export const TTL_MIN = 15;
export const TTL_MAX = 365 * 24 * 60;

export function loginDeviceCookie(secure: boolean) {
  return secure ? '__Host-ff_ldev' : 'ff_ldev';
}

/** Short, readable device description from the user agent (never trusted for security). */
export function describeAgent(userAgent: string | undefined) {
  const ua = userAgent ?? '';
  const app =
    /FastFood ?(Server|Terminal|Kassa|Admin|Oshxona|Ofitsiant|Owner)/i.exec(
      ua,
    )?.[0];
  let kind = 'BROWSER';
  let label = 'Brauzer';
  if (/iPad|Tablet/i.test(ua)) {
    kind = 'TABLET';
    label = 'Planshet';
  } else if (/Android/i.test(ua)) {
    kind = /Mobile/i.test(ua) ? 'PHONE' : 'TABLET';
    label = kind === 'PHONE' ? 'Android telefon' : 'Android planshet';
  } else if (/iPhone/i.test(ua)) {
    kind = 'PHONE';
    label = 'iPhone';
  } else if (/Windows/i.test(ua)) {
    kind = 'DESKTOP';
    label = 'Windows kompyuter';
  } else if (/Macintosh|Mac OS/i.test(ua)) {
    kind = 'DESKTOP';
    label = 'Mac kompyuter';
  } else if (/Linux/i.test(ua)) {
    kind = 'DESKTOP';
    label = 'Linux kompyuter';
  }
  if (/Electron/i.test(ua) && kind === 'DESKTOP')
    label += ' (FastFood ilovasi)';
  else if (/; wv\)/.test(ua)) label += ' (FastFood ilovasi)';
  else if (app) label += ` (${app})`;
  else {
    const browser = /Edg\//.test(ua)
      ? 'Edge'
      : /OPR\//.test(ua)
        ? 'Opera'
        : /Firefox\//.test(ua)
          ? 'Firefox'
          : /Chrome\//.test(ua)
            ? 'Chrome'
            : /Safari\//.test(ua)
              ? 'Safari'
              : null;
    if (browser) label += ` · ${browser}`;
  }
  return { kind, label: label.slice(0, 80) };
}

const isLoopback = (ip: string | undefined) =>
  !!ip && (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1');

/** This browser's key (created and stored in the cookie when missing). */
export function deviceKey(services: Services, req: Request, res: Response) {
  const name = loginDeviceCookie(services.secureCookies);
  let key = parseCookie(req.headers.cookie, name);
  if (!key) key = randomToken();
  // Renewed on every sign-in so an active device never loses its key.
  setCookie(res, services, name, key, KEY_MAX_AGE_MS);
  return key;
}

export type LoginGate =
  | { status: 'approved'; device: LoginDevice }
  | {
      status: 'pending';
      device: LoginDevice;
      // False when an unanswered request was already waiting (no new notification).
      created: boolean;
      // One-time token the waiting screen keeps instead of the password (1.20.0).
      completionToken: string;
    }
  | { status: 'rejected'; device: LoginDevice }
  | { status: 'blocked'; device: LoginDevice };

/**
 * A request relayed through fastfood.azum.uz (remote access). Set only by the relay
 * middleware after it checked the relay's secret; never from a client header.
 */
export const isRemoteRequest = (req: Request) =>
  (req as Request & { ffRemote?: boolean }).ffRemote === true;

/** Permission that lets an Admin answer sign-in requests of the staff they manage. */
export const ADMIN_APPROVER_PERMISSION = 'users.manage';

/**
 * Who answers a new request first: an Admin (users.manage, not an owner) when the
 * restaurant has one besides the employee; the restaurant owner otherwise, and always
 * for an owner's own devices.
 */
export async function firstStage(
  db: Db | Tx,
  user: { id: string; tenantId: string },
  remote = false,
): Promise<'ADMIN' | 'OWNER'> {
  // Signing in from the internet (fastfood.azum.uz) waits for the Owner only (1.20.0).
  if (remote) return 'OWNER';
  if (await isOwner(db, user.tenantId, user.id)) return 'OWNER';
  const admin = await db.user.findFirst({
    where: {
      tenantId: user.tenantId,
      id: { not: user.id },
      status: 'ACTIVE',
      deletedAt: null,
      roles: {
        some: { role: { permissions: { has: ADMIN_APPROVER_PERMISSION } } },
        none: { role: { systemKey: 'owner' } },
      },
    },
    select: { id: true },
  });
  return admin ? 'ADMIN' : 'OWNER';
}

/** After an Admin approved: does the restaurant's policy also ask the owner? */
export async function ownerApprovalRequired(
  db: Db | Tx,
  device: { tenantId: string; userId: string; remote: boolean },
): Promise<boolean> {
  const tenant = await db.tenant.findUniqueOrThrow({
    where: { id: device.tenantId },
    select: { loginOwnerApproval: true, loginOwnerRoleIds: true },
  });
  if (device.remote || tenant.loginOwnerApproval === 'ALL') return true;
  if (tenant.loginOwnerApproval === 'REMOTE_ONLY') return false;
  if (!tenant.loginOwnerRoleIds.length) return false;
  const role = await db.userRole.findFirst({
    where: {
      tenantId: device.tenantId,
      userId: device.userId,
      roleId: { in: tenant.loginOwnerRoleIds },
    },
    select: { userId: true },
  });
  return !!role;
}

type User = {
  id: string;
  tenantId: string;
  username: string;
  displayName: string;
};

export async function isOwner(db: Db | Tx, tenantId: string, userId: string) {
  const role = await db.userRole.findFirst({
    where: { tenantId, userId, role: { systemKey: 'owner' } },
    select: { userId: true },
  });
  return !!role;
}

/** Why this device may be approved without asking the Owner (or null). */
async function automaticApproval(
  services: Services,
  tx: Tx,
  req: Request,
  user: User,
): Promise<string | null> {
  // Remote access (fastfood.azum.uz) is never approved automatically: a known password
  // alone does not open the restaurant from the internet.
  if (isRemoteRequest(req)) return null;
  // A FastFood terminal the Owner already approved (its own device cookie).
  const terminalToken = parseCookie(
    req.headers.cookie,
    cookieNames(services.secureCookies).device,
  );
  if (terminalToken) {
    const terminal = await tx.device.findUnique({
      where: { tokenHash: sha256(terminalToken) },
      select: { tenantId: true, status: true, disabledAt: true },
    });
    if (
      terminal &&
      terminal.tenantId === user.tenantId &&
      terminal.status === 'ACTIVE' &&
      !terminal.disabledAt
    )
      return 'terminal';
  }
  // The restaurant server computer itself (FastFood Server window, localhost).
  if (services.selfHosted && isLoopback(req.ip)) return 'server_console';
  // The first device of the restaurant's owners: there is nobody to ask yet. Only
  // while no owner device was EVER approved — revoking every device later does not
  // open this door again (then: server computer, a terminal, or support).
  if (await isOwner(tx, user.tenantId, user.id)) {
    const ownerDevice = await tx.loginDevice.findFirst({
      where: {
        tenantId: user.tenantId,
        approvedAt: { not: null },
        user: { roles: { some: { role: { systemKey: 'owner' } } } },
      },
      select: { id: true },
    });
    if (!ownerDevice) return 'first_owner_device';
  }
  return null;
}

/**
 * Decides a password sign-in whose password was already verified. Runs inside the
 * caller's transaction; the request row is locked by its unique key.
 */
export async function gateLogin(
  services: Services,
  tx: Tx,
  req: Request,
  key: string,
  user: User,
  now: Date,
): Promise<LoginGate> {
  const keyHash = sha256(key);
  const ip = req.ip ?? null;
  const userAgent = req.get('user-agent')?.slice(0, 200) ?? null;
  const described = describeAgent(userAgent ?? undefined);
  let device = await tx.loginDevice.findUnique({
    where: { userId_keyHash: { userId: user.id, keyHash } },
  });
  const idle =
    device?.status === 'APPROVED' &&
    (device.lastUsedAt ?? device.approvedAt ?? device.createdAt).getTime() <
      now.getTime() - IDLE_DAYS * DAY;
  // A device approved on the restaurant network is not approved for the internet: a
  // remote sign-in from it asks the Owner again (bound to this device and request).
  const remoteNow = isRemoteRequest(req);
  const lanOnly = device?.status === 'APPROVED' && remoteNow && !device.remote;
  if (device?.status === 'APPROVED' && !idle && !lanOnly) {
    device = await tx.loginDevice.update({
      where: { id: device.id },
      data: { lastUsedAt: now, lastIp: ip, userAgent },
    });
    return { status: 'approved', device };
  }
  if (device?.status === 'REJECTED') return { status: 'rejected', device };
  if (device?.status === 'BLOCKED') return { status: 'blocked', device };
  if (
    device?.status === 'PENDING' &&
    device.expiresAt &&
    device.expiresAt > now
  ) {
    const completionToken = randomBytes(32).toString('base64url');
    device = await tx.loginDevice.update({
      where: { id: device.id },
      data: { lastIp: ip, completionHash: sha256(completionToken) },
    });
    return { status: 'pending', device, created: false, completionToken };
  }
  if (device?.status === 'PENDING') {
    // Nobody answered in time.
    await tx.loginDevice.update({
      where: { id: device.id },
      data: { status: 'EXPIRED' },
    });
    await audit(tx, req, {
      tenantId: user.tenantId,
      actorUserId: user.id,
      action: 'auth.device.expired',
      entityType: 'login_device',
      entityId: device.id,
    });
  }
  const automatic = await automaticApproval(services, tx, req, user);
  if (automatic) {
    const data = {
      status: 'APPROVED' as const,
      approvedAt: now,
      approvedVia: automatic,
      decidedAt: now,
      decidedById: null,
      requestNonce: null,
      expiresAt: null,
      lastUsedAt: now,
      lastIp: ip,
      userAgent,
      revokedAt: null,
    };
    device = device
      ? await tx.loginDevice.update({ where: { id: device.id }, data })
      : await tx.loginDevice.create({
          data: {
            ...data,
            tenantId: user.tenantId,
            userId: user.id,
            keyHash,
            name: described.label,
            kind: described.kind,
            firstIp: ip,
          },
        });
    await audit(tx, req, {
      tenantId: user.tenantId,
      actorUserId: user.id,
      action: 'auth.device.auto_approve',
      entityType: 'login_device',
      entityId: device.id,
      data: { via: automatic, device: device.name, kind: device.kind },
    });
    return { status: 'approved', device };
  }
  const tenant = await tx.tenant.findUniqueOrThrow({
    where: { id: user.tenantId },
    select: { name: true, loginApprovalTtlMinutes: true },
  });
  const expiresAt = new Date(
    now.getTime() + tenant.loginApprovalTtlMinutes * 60_000,
  );
  const remote = remoteNow;
  const stage = await firstStage(tx, user, remote);
  const completionToken = randomBytes(32).toString('base64url');
  const request = {
    status: 'PENDING' as const,
    requestNonce: randomUUID(),
    requestedAt: now,
    expiresAt,
    decidedAt: null,
    decidedById: null,
    stage,
    adminApprovedAt: null,
    adminApprovedById: null,
    decisionReason: null,
    remote,
    lastIp: ip,
    userAgent,
    completionHash: sha256(completionToken),
    completedAt: null,
  };
  device = device
    ? await tx.loginDevice.update({
        where: { id: device.id },
        data: { ...request, requestCount: { increment: 1 } },
      })
    : await tx.loginDevice.create({
        data: {
          ...request,
          requestCount: 1,
          tenantId: user.tenantId,
          userId: user.id,
          keyHash,
          name: described.label,
          kind: described.kind,
          firstIp: ip,
        },
      });
  await audit(tx, req, {
    tenantId: user.tenantId,
    actorUserId: user.id,
    action: 'auth.device.request',
    entityType: 'login_device',
    entityId: device.id,
    data: {
      device: device.name,
      kind: device.kind,
      ip,
      stage,
      remote,
      expiresAt: expiresAt.toISOString(),
    },
  });
  // Telegram recipients of the restaurant (queued in this transaction, sent later).
  await notify(
    tx,
    user.tenantId,
    'device.approval',
    {
      restaurant: tenant.name,
      employee: user.displayName,
      username: user.username,
      device: device.name,
      ip: ip ?? '—',
      expires: localTime(expiresAt),
      stage: stageLabel(stage, remote),
    },
    null,
    undefined,
    { dedupeKey: `device.approval:${device.requestNonce}`, now },
  );
  // The Owner's open app sees it on its next poll (Kirish qurilmalari, every 20 s).
  return { status: 'pending', device, created: true, completionToken };
}

/** Who answers, in words (notifications). */
export function stageLabel(stage: 'ADMIN' | 'OWNER', remote: boolean) {
  const who =
    stage === 'ADMIN'
      ? 'Admin (keyin kerak bo‘lsa restoran egasi)'
      : 'restoran egasi (Owner)';
  return remote ? `${who} — masofaviy kirish (fastfood.azum.uz)` : who;
}

/** What the requesting device is told (no other user's data). */
export function publicRequest(device: LoginDevice, now: Date) {
  const expired =
    device.status === 'EXPIRED' ||
    (device.status === 'PENDING' &&
      !!device.expiresAt &&
      device.expiresAt <= now);
  const status = expired ? 'EXPIRED' : device.status;
  return {
    requestId: device.id,
    status,
    // Whose answer is awaited: ADMIN, then OWNER (older rows: OWNER).
    stage: status === 'PENDING' ? (device.stage ?? 'OWNER') : null,
    remote: device.remote,
    deviceName: device.name,
    expiresAt: device.expiresAt,
  };
}

/** Owner view of a device row. */
export function ownerView(
  device: LoginDevice & {
    user: {
      displayName: string;
      username: string;
      roles?: { role: { name: string; systemKey: string | null } }[];
    };
  },
  now: Date,
  activeSessions = 0,
) {
  return {
    id: device.id,
    userId: device.userId,
    userName: device.user.displayName,
    username: device.user.username,
    name: device.name,
    kind: device.kind,
    status:
      device.status === 'PENDING' && device.expiresAt && device.expiresAt <= now
        ? 'EXPIRED'
        : device.status,
    requestNonce: device.status === 'PENDING' ? device.requestNonce : null,
    requestedAt: device.requestedAt,
    expiresAt: device.expiresAt,
    requestCount: device.requestCount,
    approvedAt: device.approvedAt,
    approvedVia: device.approvedVia,
    decidedAt: device.decidedAt,
    lastUsedAt: device.lastUsedAt,
    lastIp: device.lastIp,
    firstIp: device.firstIp,
    revokedAt: device.revokedAt,
    createdAt: device.createdAt,
    stage: device.status === 'PENDING' ? (device.stage ?? 'OWNER') : null,
    remote: device.remote,
    adminApprovedAt: device.adminApprovedAt,
    decisionReason: device.decisionReason,
    ownerNote: device.ownerNote,
    roles: device.user.roles?.map((row) => row.role.name) ?? [],
    isOwnerUser:
      device.user.roles?.some((row) => row.role.systemKey === 'owner') ?? false,
    activeSessions,
  };
}
