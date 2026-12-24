import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { Services } from '../../context.js';
import { errors } from '../../http/errors.js';
import { messages } from '../../messages.js';
import { getAuth, requireAuth } from '../auth/session.js';
import type { AvailableUpdate } from './runtime.js';

/**
 * Admin → Versiya va yangilanishlar (1.19.0). The restaurant server learns of new
 * releases from the centre's signed heartbeat answer (the Owner publishes them, with a
 * SHA-256 and the centre's signature). The server's own installer is run by the
 * FastFood Server window (it checks both again and waits until no order is open); the
 * Terminal application downloads its installer itself and checks the same signature.
 */
const publicRelease = (release: AvailableUpdate | null) =>
  release
    ? {
        version: release.version,
        notes: release.notes,
        size: release.size,
        publishedAt: release.publishedAt ?? null,
      }
    : null;

export function updatesRouter(services: Services) {
  const router = Router();
  const limiter = rateLimit({
    windowMs: 60_000,
    limit: 30,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { code: 'RATE_LIMITED', message: messages.rateLimited },
  });

  const allowed = (auth: ReturnType<typeof getAuth>) =>
    auth.tenantKind === 'BUSINESS' &&
    (auth.roleKeys.includes('owner') ||
      auth.permissions.has('settings.manage'));

  async function view() {
    const runtime = services.controlRuntime;
    const link = runtime ? await runtime.link() : null;
    const info = runtime ? await runtime.updateInfo().catch(() => null) : null;
    const releases = runtime?.releases() ?? { server: null, terminal: null };
    return {
      serverVersion: services.appVersion ?? 'dev',
      linked: !!link,
      lastContactAt: link?.lastContactAt ?? null,
      lastError: link?.lastError ?? null,
      server: publicRelease(releases.server),
      terminal: publicRelease(releases.terminal),
      activeOrders: info?.activeOrders ?? 0,
      idle: info?.idle ?? true,
      minVersion: info?.minVersion ?? null,
    };
  }

  router.get('/app/updates', requireAuth(), async (_req, res) => {
    if (!allowed(getAuth(res))) throw errors.forbidden();
    res.json(await view());
  });

  // "Yangilanishni tekshirish": asks the centre now (at most every 10 seconds).
  let last = 0;
  router.post('/app/updates/check', requireAuth(), async (_req, res) => {
    if (!allowed(getAuth(res))) throw errors.forbidden();
    const runtime = services.controlRuntime;
    let beat: string | null = null;
    if (runtime && (await runtime.link()) && Date.now() - last > 10_000) {
      last = Date.now();
      beat = await runtime.beat().catch(() => 'offline');
    }
    res.json({ beat, ...(await view()) });
  });

  // For the FastFood Terminal application (its main process, on the restaurant LAN):
  // the signed release it may install. Nothing secret; the Terminal verifies the
  // centre's signature and the file's SHA-256 before running anything.
  router.get('/app/terminal-update', limiter, async (_req, res) => {
    const releases = services.controlRuntime?.releases() ?? {
      server: null,
      terminal: null,
    };
    res.json({
      serverVersion: services.appVersion ?? 'dev',
      update: releases.terminal,
    });
  });

  return router;
}
