import type { Services } from '../../context.js';
import type { Db } from '../../db.js';
import { audit } from '../audit/audit.js';

/**
 * Terminals not used for 7 days are switched off by the server (2026-12-21). The
 * server's own clock and records decide, never the terminal: a terminal is blocked when
 * it has not been seen for 7 days AND its branch worked (took orders) on at least 7
 * different days since then. A restaurant closed for a holiday, or a server that was
 * switched off, therefore never blocks its terminals. The Admin (Qurilmalar → Yoqish)
 * or the Owner switches a blocked terminal on again.
 */
export const INACTIVE_DAYS = 7;
export const INACTIVE_REASON = 'inactive_7_days';
const DAY = 86_400_000;
// Heartbeats closer than this count as continuous use.
const ACTIVE_GAP_MS = 3 * 60_000;

/** Minutes to add to a terminal's use time for a heartbeat at `at`. */
export function activeMinutesSince(last: Date | null, at: Date) {
  if (!last) return 0;
  const gap = at.getTime() - last.getTime();
  return gap > 0 && gap <= ACTIVE_GAP_MS ? Math.max(1, Math.round(gap / 60_000)) : 0;
}

export async function blockInactiveDevices(db: Db, at: Date) {
  const cutoff = new Date(at.getTime() - INACTIVE_DAYS * DAY);
  const candidates = await db.device.findMany({
    where: {
      status: 'ACTIVE',
      disabledAt: null,
      OR: [
        { lastSeenAt: { lt: cutoff } },
        { lastSeenAt: null, createdAt: { lt: cutoff } },
      ],
    },
    select: {
      id: true,
      tenantId: true,
      branchId: true,
      name: true,
      lastSeenAt: true,
      createdAt: true,
    },
  });
  let blocked = 0;
  for (const device of candidates) {
    const since = device.lastSeenAt ?? device.createdAt;
    const days = await db.$queryRaw<{ days: bigint }[]>`
      SELECT count(DISTINCT "businessDate")::bigint AS days
      FROM orders
      WHERE "tenantId" = ${device.tenantId}::uuid
        AND "branchId" = ${device.branchId}::uuid
        AND "createdAt" > ${since}`;
    if (Number(days[0]?.days ?? 0) < INACTIVE_DAYS) continue;
    await db.$transaction(async (tx) => {
      const updated = await tx.device.updateMany({
        where: { id: device.id, status: 'ACTIVE', disabledAt: null },
        data: { disabledAt: at, disabledReason: INACTIVE_REASON },
      });
      if (updated.count === 0) return;
      await tx.session.updateMany({
        where: { deviceId: device.id, revokedAt: null },
        data: { revokedAt: at, revokeReason: 'device_inactive' },
      });
      await audit(tx, null, {
        tenantId: device.tenantId,
        branchId: device.branchId,
        action: 'device.auto_block',
        entityType: 'device',
        entityId: device.id,
        data: {
          name: device.name,
          lastSeenAt: device.lastSeenAt?.toISOString() ?? null,
          reason: INACTIVE_REASON,
        },
      });
      blocked += 1;
    });
  }
  return { checked: candidates.length, blocked };
}

export function startDeviceInactivityWorker(
  services: Services,
  intervalMs = 60 * 60_000,
) {
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    blockInactiveDevices(services.db, services.now?.() ?? new Date())
      .catch(() => services.logger.error('Device inactivity check failed'))
      .finally(() => {
        running = false;
      });
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  const first = setTimeout(tick, 60_000);
  first.unref();
  return () => {
    clearInterval(timer);
    clearTimeout(first);
  };
}
