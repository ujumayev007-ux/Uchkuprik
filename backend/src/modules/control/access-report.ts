import { createHash } from 'node:crypto';
import type { Db } from '../../db.js';
import { describeAgent } from '../auth/login-devices.js';

/**
 * Owner → Qurilmalar → Xodimlar va kirishlar: what a restaurant server tells the
 * central server about its employees and sign-in attempts. Only facts the SUPER_OWNER
 * needs to see who works where: never a password, PIN, their hashes, MFA secrets or
 * session tokens (only whether a password / PIN is set).
 */

const MAX_STAFF = 300;
const MAX_EVENTS = 100;
const FIRST_REPORT_DAYS = 7;
// Staff are re-sent when something changed, otherwise every half hour.
const STAFF_REFRESH_MS = 30 * 60_000;

// Sign-ins and the authentication changes the Owner should be able to follow.
export const ACCESS_ACTIONS = [
  'auth.login',
  'auth.pin',
  'auth.logout',
  'auth.password.change',
  'auth.device.request',
  'auth.device.approve',
  'auth.device.auto_approve',
  'auth.device.reject',
  'auth.device.revoke',
  'auth.device.expired',
  'auth.device.admin_approve',
  'auth.device.block',
  'auth.device.unblock',
  'auth.device.reopen',
  'auth.device.end_sessions',
  'auth.remote.settings',
  'user.disable',
  'user.enable',
  'user.create',
  'user.delete',
  'user.password.reset',
  'user.pin.set',
  'user.pin.remove',
  'user.unlock',
  'user.sessions.revoke',
  'device.register',
  'device.revoke',
  'agreement.accept',
] as const;

const clip = (value: unknown, max: number) =>
  typeof value === 'string' && value ? value.slice(0, max) : null;

type Staff = {
  localId: string;
  username: string;
  displayName: string;
  roles: string[];
  status: string;
  hasPassword: boolean;
  hasPin: boolean;
  lastLoginAt: string | null;
  lastActiveAt: string | null;
  lastDevice: string | null;
  failedLogins: number;
  failedPins: number;
  lockedUntil: string | null;
  restaurant: string | null;
  disabledReason: string | null;
  mustChangePassword: boolean;
  devices: {
    id: string;
    name: string;
    kind: string;
    status: string;
    stage: string | null;
    remote: boolean;
    lastUsedAt: string | null;
    requestedAt: string | null;
    lastIp: string | null;
  }[];
};

export type LoginEvent = {
  uid: string;
  at: string;
  method: string;
  outcome: string;
  reason: string | null;
  username: string | null;
  device: string | null;
  ip: string | null;
  agent: string | null;
};

async function staffReport(db: Db): Promise<Staff[]> {
  const users = await db.user.findMany({
    where: { isPlatformAdmin: false },
    // Recently changed employees first (a restaurant rarely has this many).
    orderBy: { updatedAt: 'desc' },
    take: MAX_STAFF,
    select: {
      id: true,
      username: true,
      displayName: true,
      status: true,
      deletedAt: true,
      passwordHash: true,
      pinHash: true,
      lastLoginAt: true,
      failedLoginCount: true,
      failedPinCount: true,
      lockedUntil: true,
      pinLockedUntil: true,
      disabledReason: true,
      mustChangePassword: true,
      tenant: { select: { name: true } },
      roles: { select: { role: { select: { name: true } } } },
      loginDevices: {
        orderBy: { updatedAt: 'desc' },
        take: 10,
        select: {
          id: true,
          name: true,
          kind: true,
          status: true,
          stage: true,
          remote: true,
          lastUsedAt: true,
          requestedAt: true,
          lastIp: true,
        },
      },
      sessions: {
        orderBy: { lastSeenAt: 'desc' },
        take: 1,
        select: {
          lastSeenAt: true,
          userAgent: true,
          device: { select: { name: true } },
          loginDeviceId: true,
        },
      },
    },
  });
  // Names of the approved computers the newest sessions were opened on.
  const loginDeviceIds = users
    .map((user) => user.sessions[0]?.loginDeviceId)
    .filter((id): id is string => !!id);
  const loginDevices = loginDeviceIds.length
    ? new Map(
        (
          await db.loginDevice.findMany({
            where: { id: { in: loginDeviceIds } },
            select: { id: true, name: true },
          })
        ).map((row) => [row.id, row.name]),
      )
    : new Map<string, string>();
  const later = (a: Date | null, b: Date | null) =>
    a && b ? (a > b ? a : b) : (a ?? b);
  return users.map((user) => {
    const last = user.sessions[0];
    const lockedUntil = later(user.lockedUntil, user.pinLockedUntil);
    return {
      localId: user.id,
      username: user.username.slice(0, 80),
      displayName: user.displayName.slice(0, 80),
      roles: user.roles.map((row) => row.role.name.slice(0, 60)).slice(0, 10),
      status: user.deletedAt ? 'DELETED' : user.status,
      hasPassword: !!user.passwordHash,
      hasPin: !!user.pinHash,
      lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
      lastActiveAt: last?.lastSeenAt.toISOString() ?? null,
      lastDevice: last
        ? (clip(last.device?.name, 80) ??
          clip(
            last.loginDeviceId ? loginDevices.get(last.loginDeviceId) : null,
            80,
          ) ??
          clip(describeAgent(last.userAgent ?? undefined).label, 80))
        : null,
      failedLogins: user.failedLoginCount,
      failedPins: user.failedPinCount,
      lockedUntil: lockedUntil?.toISOString() ?? null,
      restaurant: clip(user.tenant.name, 100),
      disabledReason: clip(user.disabledReason, 300),
      mustChangePassword: user.mustChangePassword,
      devices: user.loginDevices.map((device) => ({
        id: device.id,
        name: device.name.slice(0, 80),
        kind: device.kind.slice(0, 20),
        status: device.status,
        stage: device.status === 'PENDING' ? (device.stage ?? 'OWNER') : null,
        remote: device.remote,
        lastUsedAt: device.lastUsedAt?.toISOString() ?? null,
        requestedAt: device.requestedAt?.toISOString() ?? null,
        lastIp: clip(device.lastIp, 60),
      })),
    };
  });
}

/**
 * After the cursor: the next events in order. Without one (first report after a
 * start): the newest events of the last days, so the Owner sees recent sign-ins first.
 */
async function eventsSince(
  db: Db,
  cursor: Date | null,
  floor: Date,
): Promise<LoginEvent[]> {
  const found = await db.auditLog.findMany({
    where: {
      action: { in: [...ACCESS_ACTIONS] },
      createdAt: { gte: cursor ?? floor },
    },
    orderBy: { createdAt: cursor ? 'asc' : 'desc' },
    take: MAX_EVENTS,
    select: {
      uid: true,
      action: true,
      outcome: true,
      actorUserId: true,
      entityType: true,
      entityId: true,
      data: true,
      ipAddress: true,
      createdAt: true,
    },
  });
  const rows = cursor ? found : found.reverse();
  // Names for events written before the attempt data carried them.
  const userIds = new Set<string>();
  const sessionIds = new Set<string>();
  const deviceIds = new Set<string>();
  for (const row of rows) {
    const data = (row.data ?? {}) as Record<string, unknown>;
    if (!data.username && row.actorUserId) userIds.add(row.actorUserId);
    // Device decisions: the employee whose device it is.
    if (typeof data.userId === 'string') userIds.add(data.userId);
    if (row.action.startsWith('user.') && row.entityId)
      userIds.add(row.entityId);
    if (!data.device && row.entityType === 'session' && row.entityId)
      sessionIds.add(row.entityId);
    if (!data.device && typeof data.deviceId === 'string')
      deviceIds.add(data.deviceId);
  }
  const uuid = /^[0-9a-f-]{36}$/i;
  const only = (ids: Set<string>) => [...ids].filter((id) => uuid.test(id));
  const [users, sessions, devices] = await Promise.all([
    userIds.size
      ? db.user.findMany({
          where: { id: { in: only(userIds) } },
          select: { id: true, username: true },
        })
      : [],
    sessionIds.size
      ? db.session.findMany({
          where: { id: { in: only(sessionIds) } },
          select: { id: true, device: { select: { name: true } } },
        })
      : [],
    deviceIds.size
      ? db.device.findMany({
          where: { id: { in: only(deviceIds) } },
          select: { id: true, name: true },
        })
      : [],
  ]);
  const username = new Map(users.map((u) => [u.id, u.username]));
  const sessionDevice = new Map(
    sessions.map((s) => [s.id, s.device?.name ?? null]),
  );
  const deviceName = new Map(devices.map((d) => [d.id, d.name]));
  return rows.map((row) => {
    const data = (row.data ?? {}) as Record<string, unknown>;
    // For changes made to an employee (user.*), the employee is the subject.
    const subject = row.action.startsWith('user.')
      ? row.entityId
      : row.action.startsWith('auth.device.') && typeof data.userId === 'string'
        ? data.userId
        : row.actorUserId;
    return {
      uid: row.uid,
      at: row.createdAt.toISOString(),
      method: row.action.slice(0, 40),
      outcome: row.outcome.slice(0, 20),
      reason: clip(data.reason, 40),
      username:
        clip(data.username, 80) ??
        clip(subject ? username.get(subject) : null, 80),
      device:
        clip(data.device, 80) ??
        clip(
          typeof data.deviceId === 'string'
            ? deviceName.get(data.deviceId)
            : null,
          80,
        ) ??
        clip(
          row.entityType === 'session' && row.entityId
            ? sessionDevice.get(row.entityId)
            : null,
          80,
        ),
      ip: clip(row.ipAddress, 60),
      agent: clip(data.agent, 80),
    };
  });
}

/** The newest acceptance of the customer agreement on this server. */
async function agreementFact(db: Db) {
  const row = await db.auditLog.findFirst({
    where: { action: 'agreement.accept' },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true, data: true, tenantId: true },
  });
  if (!row) return null;
  const data = (row.data ?? {}) as Record<string, unknown>;
  return {
    version: clip(data.version, 40) ?? 'unknown',
    acceptedAt: row.createdAt.toISOString(),
    acceptedBy: clip(data.username, 80),
    customer: clip(row.tenantId, 64),
  };
}

/**
 * Heartbeat part with a cursor: events after the last confirmed report, and the staff
 * list when it changed. `commit()` runs only after the central server accepted it, so
 * a failed beat sends the same rows again (the centre keeps one row per event uid).
 */
export function createAccessReporter(db: Db, now: () => Date) {
  let cursor: Date | null = null;
  let staffHash: string | null = null;
  let staffSentAt = 0;
  let draft: { cursor: Date | null; staffHash: string | null } | null = null;

  async function build() {
    const floor = new Date(
      now().getTime() - FIRST_REPORT_DAYS * 24 * 3_600_000,
    );
    const [staff, logins, agreement] = await Promise.all([
      staffReport(db),
      eventsSince(db, cursor, floor),
      agreementFact(db),
    ]);
    const hash = createHash('sha256')
      .update(JSON.stringify({ staff, agreement }))
      .digest('hex');
    const sendStaff =
      hash !== staffHash || Date.now() - staffSentAt > STAFF_REFRESH_MS;
    const last = logins.at(-1);
    draft = {
      cursor: last ? new Date(last.at) : cursor,
      staffHash: sendStaff ? hash : null,
    };
    return {
      ...(sendStaff ? { staff } : {}),
      ...(sendStaff && agreement ? { agreement } : {}),
      logins,
    };
  }

  function commit() {
    if (!draft) return;
    cursor = draft.cursor;
    if (draft.staffHash) {
      staffHash = draft.staffHash;
      staffSentAt = Date.now();
    }
    draft = null;
  }

  return { build, commit };
}
