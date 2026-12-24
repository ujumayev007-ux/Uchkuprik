import {
  Router,
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import { z } from 'zod';
import type { Services } from '../../context.js';
import { AppError, errors, parse } from '../../http/errors.js';
import { audit } from '../audit/audit.js';
import { getAuth, requireAuth } from '../auth/session.js';
import {
  clearLicenseCache,
  licenseAllowsUse,
  licenseStatus,
  syncLicense,
  verifyLicense,
} from './license.js';

// Paths that keep working without a valid licence (sign-in and entering a key).
const open = [
  /^\/health\//,
  /^\/auth\//,
  /^\/license/,
  /^\/public\/(plans|register)$/,
  /^\/devices\/heartbeat$/,
  // Recovery: the restaurant can still take its own data out after the licence ended.
  /^\/reports\/(export|preview|layout)$/,
  /^\/tenant\/export/,
  // An expired licence must still be able to take a fixed version (1.19.0).
  /^\/app\/(updates|updates\/check|terminal-update)$/,
];

/** Self-hosted installs stop working (data kept) when the licence has expired. */
export function enforceLicense(services: Services) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    if (!services.selfHosted || open.some((pattern) => pattern.test(req.path)))
      return next();
    const status = await licenseStatus(services);
    if (!licenseAllowsUse(status))
      return next(new AppError(402, 'LICENSE_EXPIRED', 'licenseExpired'));
    next();
  };
}

export function licenseRouter(services: Services) {
  const router = Router();

  router.get('/license', requireAuth(), async (_req, res) => {
    const auth = getAuth(res);
    if (auth.tenantKind !== 'BUSINESS') throw errors.forbidden();
    if (!services.selfHosted) {
      res.json({ selfHosted: false });
      return;
    }
    res.json({ selfHosted: true, ...(await licenseStatus(services)) });
  });

  // Fetches the vendor's latest renewals/blocking now (e.g. right after paying).
  router.post('/license/sync', requireAuth(), async (_req, res) => {
    if (!services.selfHosted) throw errors.notFound();
    const result = await syncLicense(services);
    res.json({ result, ...(await licenseStatus(services)) });
  });

  // Only the business owner enters licence keys received from the vendor.
  router.post('/license', requireAuth(), async (req, res) => {
    const auth = getAuth(res);
    if (!services.selfHosted) throw errors.notFound();
    if (!auth.roleKeys.includes('owner')) throw errors.forbidden();
    const { key } = parse(
      z.object({ key: z.string().trim().min(20).max(5000) }),
      req.body,
    );
    const payload = verifyLicense(key);
    if (!payload || payload.installId !== services.installId)
      throw new AppError(400, 'LICENSE_INVALID', 'licenseInvalid');
    await services.db.appLicense.upsert({
      where: { id: 1 },
      update: { key },
      create: { id: 1, key },
    });
    clearLicenseCache();
    await audit(services.db, req, {
      tenantId: auth.tenantId,
      actorUserId: auth.userId,
      action: 'license.update',
      data: { customer: payload.customer, expiresAt: payload.expiresAt },
    });
    res.json(await licenseStatus(services));
  });

  // Balance the Owner keeps for this restaurant (Admin → Obuna / Boshqaruv paneli). The
  // figures come from the centre's signed heartbeat answer; the restaurant only ever
  // sees its own. Visible to the owner and to staff allowed to see finance or settings.
  const billingAllowed = (auth: ReturnType<typeof getAuth>) =>
    auth.tenantKind === 'BUSINESS' &&
    (auth.roleKeys.includes('owner') ||
      auth.permissions.has('finance.view') ||
      auth.permissions.has('settings.manage'));

  async function billingView() {
    const runtime = services.controlRuntime;
    const link = runtime ? await runtime.link() : null;
    const status = runtime ? await runtime.status().catch(() => null) : null;
    return {
      linked: !!link,
      billing: (link?.billing ?? null) as Record<string, unknown> | null,
      asOf: link?.billingAsOf ?? null,
      lastContactAt: link?.lastContactAt ?? null,
      lastError: link?.lastError ?? null,
      online: status ? status.mode === 'ONLINE' : false,
      heartbeatSeconds: status?.timing.heartbeatSeconds ?? 60,
    };
  }

  router.get('/license/billing', requireAuth(), async (_req, res) => {
    const auth = getAuth(res);
    if (!billingAllowed(auth)) throw errors.forbidden();
    res.json(await billingView());
  });

  // "Yangilash": checks in with the centre now (at most every 10 seconds).
  let lastRefresh = 0;
  router.post('/license/billing/refresh', requireAuth(), async (_req, res) => {
    const auth = getAuth(res);
    if (!billingAllowed(auth)) throw errors.forbidden();
    const runtime = services.controlRuntime;
    let beat: string | null = null;
    if (
      runtime &&
      (await runtime.link()) &&
      Date.now() - lastRefresh > 10_000
    ) {
      lastRefresh = Date.now();
      beat = await runtime.beat().catch(() => 'offline');
    }
    res.json({ beat, ...(await billingView()) });
  });

  return router;
}
