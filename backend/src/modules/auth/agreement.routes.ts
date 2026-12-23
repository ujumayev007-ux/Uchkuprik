import { Router } from 'express';
import { z } from 'zod';
import type { Services } from '../../context.js';
import { AppError, parse } from '../../http/errors.js';
import { audit } from '../audit/audit.js';
import { getAuth, requireAuth, type AuthContext } from './session.js';

/**
 * FastFood customer agreement (Mijoz shartnomasi). The text lives in the web
 * application (frontend/src/content/agreement.ts); this server records who accepted
 * which version and when, in the append-only audit log (action "agreement.accept":
 * restaurant = tenantId, version, time = createdAt, accepting user = actorUserId).
 * The restaurant server reports the newest acceptance to the Owner (heartbeat).
 */
export const AGREEMENT_VERSION = '2026-12-23';

export const agreementVersionSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .max(40);

export function agreementRouter(services: Services) {
  const { db } = services;
  const router = Router();

  const requireOwner = (auth: AuthContext) => {
    if (auth.tenantKind !== 'BUSINESS' || !auth.roleKeys.includes('owner'))
      throw new AppError(403, 'OWNER_ONLY', 'loginDeviceOwnerOnly');
  };

  async function lastAcceptance(tenantId: string) {
    const row = await db.auditLog.findFirst({
      where: { tenantId, action: 'agreement.accept' },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true, data: true },
    });
    if (!row) return null;
    const data = (row.data ?? {}) as Record<string, unknown>;
    return {
      version: typeof data.version === 'string' ? data.version : null,
      at: row.createdAt,
      username: typeof data.username === 'string' ? data.username : null,
    };
  }

  router.get('/agreement', requireAuth(), async (_req, res) => {
    const auth = getAuth(res);
    const accepted =
      auth.tenantKind === 'BUSINESS'
        ? await lastAcceptance(auth.tenantId)
        : null;
    res.json({
      version: AGREEMENT_VERSION,
      accepted,
      current: accepted?.version === AGREEMENT_VERSION,
      canAccept:
        auth.tenantKind === 'BUSINESS' && auth.roleKeys.includes('owner'),
    });
  });

  // Only the restaurant owner accepts for the customer (the business).
  router.post('/agreement/accept', requireAuth(), async (req, res) => {
    const auth = getAuth(res);
    requireOwner(auth);
    const input = parse(
      z.object({ version: z.literal(AGREEMENT_VERSION) }),
      req.body,
    );
    const user = await db.user.findUniqueOrThrow({
      where: { id: auth.userId },
      select: { username: true },
    });
    const previous = await lastAcceptance(auth.tenantId);
    if (previous?.version !== input.version)
      await audit(db, req, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'agreement.accept',
        entityType: 'agreement',
        entityId: input.version,
        data: { version: input.version, username: user.username },
      });
    res.json({ ok: true, accepted: await lastAcceptance(auth.tenantId) });
  });

  return router;
}
