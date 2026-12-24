import { randomUUID } from 'node:crypto';
import { extname, join } from 'node:path';
import cors from 'cors';
import express, { type ErrorRequestHandler } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { sha256 } from './lib/crypto.js';
import { recordRequest } from './lib/metrics.js';
import helmet from 'helmet';
import type { Logger } from 'pino';
import type { AppConfig } from './config.js';
import type { Services } from './context.js';
import type { DatabaseProbe } from './database.js';
import { AppError, sendError } from './http/errors.js';
import { messages } from './messages.js';
import { auditRouter } from './modules/audit/audit.routes.js';
import { authRouter } from './modules/auth/auth.routes.js';
import { loginDevicesRouter } from './modules/auth/login-devices.routes.js';
import { agreementRouter } from './modules/auth/agreement.routes.js';
import { updatesRouter } from './modules/control/updates.routes.js';
import { billingRouter } from './modules/billing/billing.routes.js';
import { brandsRouter } from './modules/brands/brands.routes.js';
import { franchiseRouter } from './modules/franchise/franchise.routes.js';
import { operationsRouter } from './modules/operations/operations.routes.js';
import { assetsRouter } from './modules/assets/assets.routes.js';
import { peopleRouter } from './modules/assets/people.routes.js';
import { notificationsRouter } from './modules/notifications/notifications.routes.js';
import { insightsRouter } from './modules/insights/insights.routes.js';
import {
  developerRouter,
  publicApiRouter,
} from './modules/developer/developer.routes.js';
import { enforcePlanFeatures } from './modules/billing/entitlements.js';
import {
  enforceLicense,
  licenseRouter,
} from './modules/license/license.routes.js';
import { loadSession, type AuthContext } from './modules/auth/session.js';
import { brandingRouter } from './modules/branding/branding.routes.js';
import { brandingOwnerRouter } from './modules/branding/owner.routes.js';
import { dataRouter } from './modules/control/data.routes.js';
import { deviceRouter } from './modules/control/device.routes.js';
import { enforceControl } from './modules/control/enforce.js';
import { controlInstallRouter } from './modules/control/install.routes.js';
import { manageRouter } from './modules/control/manage.routes.js';
import { accountsRouter } from './modules/control/accounts.routes.js';
import { relayProxy, relayRouter } from './modules/relay/hub.js';
import { registryRouter } from './modules/control/registry.js';
import { workflowRouter } from './modules/control/workflow.routes.js';
import { remoteRouter } from './modules/control/remote.routes.js';
import { ownerRouter } from './modules/control/owner.routes.js';
import { branchesRouter } from './modules/branches/branches.routes.js';
import { devicesRouter } from './modules/devices/devices.routes.js';
import { crmRouter } from './modules/crm/crm.routes.js';
import { deliveryRouter } from './modules/delivery/delivery.routes.js';
import { financeRouter } from './modules/finance/finance.routes.js';
import { floorRouter } from './modules/floor/floor.routes.js';
import { hrRouter } from './modules/hr/hr.routes.js';
import { inventoryRouter } from './modules/inventory/inventory.routes.js';
import { stockAlertsRouter } from './modules/inventory/stock-alerts.js';
import { enforceNetwork, networkStatus } from './modules/control/network.js';
import { kitchenRouter } from './modules/kitchen/kitchen.routes.js';
import { printersRouter } from './modules/printing/printers.routes.js';
import { receiptTemplatesRouter } from './modules/printing/receipt-templates.routes.js';
import { creditRouter } from './modules/credit/credit.routes.js';
import { restaurantWorkflowRouter } from './modules/workflow/workflow.routes.js';
import { backupsRouter } from './modules/backups/backups.routes.js';
import { menuRouter } from './modules/menu/menu.routes.js';
import { onlineRouter } from './modules/online/online.routes.js';
import { paymentsRouter } from './modules/payments/payments.routes.js';
import { alertsRouter } from './modules/orders/alerts.routes.js';
import { ordersRouter } from './modules/orders/orders.routes.js';
import { reportsRouter } from './modules/reports/reports.routes.js';
import { shiftsRouter } from './modules/shifts/shifts.routes.js';
import { settingsRouter } from './modules/settings/settings.routes.js';
import { replicationRouter } from './modules/replication/replication.routes.js';
import { platformRouter } from './modules/tenants/platform.routes.js';
import { rolesRouter } from './modules/users/roles.routes.js';
import { usersRouter } from './modules/users/users.routes.js';

type Dependencies = {
  config: Pick<AppConfig, 'APP_ORIGIN'> &
    Partial<
      Pick<
        AppConfig,
        'TRUST_PROXY' | 'METRICS_TOKEN' | 'ALLOW_SAME_HOST_ORIGIN'
      >
    >;
  // Business APIs are mounted only when persistence services are provided.
  services?: Services;
  database: DatabaseProbe;
  logger: Logger;
  isShuttingDown?: () => boolean;
  // Build identifier shared with the frontend bundle (fleet update tracking).
  appVersion?: string;
  frontendDirectory?: string;
};

export function createApp({
  config,
  database,
  logger,
  isShuttingDown = () => false,
  frontendDirectory,
  services,
  appVersion = 'dev',
}: Dependencies) {
  const app = express();
  app.disable('x-powered-by');
  // Trust only the configured number of proxy hops so req.ip cannot be spoofed.
  app.set('trust proxy', config.TRUST_PROXY ?? 0);
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          // Menu images may be hosted on HTTPS object storage/CDNs; scripts stay same-origin.
          'img-src': ["'self'", 'data:', 'https:'],
          // A restaurant server on its own network is reached over plain http (for example
          // http://192.168.1.8:8787). "Upgrade every request to https" would make the
          // browser ask that address for https assets it can not serve: the page never loads.
          ...(config.APP_ORIGIN.startsWith('http://')
            ? { 'upgrade-insecure-requests': null }
            : {}),
        },
      },
      // HSTS is meaningless (and ignored) over plain http.
      ...(config.APP_ORIGIN.startsWith('http://')
        ? { strictTransportSecurity: false }
        : {}),
    }),
  );
  app.use((req, res, next) => {
    const requestId = randomUUID();
    const started = performance.now();
    res.locals.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('Cache-Control', 'no-store');
    res.on('finish', () => {
      recordRequest(
        req.method,
        res.statusCode,
        (performance.now() - started) / 1000,
      );
      // Do not record URLs, headers, bodies or raw errors: they can contain secrets.
      logger.info(
        {
          requestId,
          statusCode: res.statusCode,
          durationMs: Math.round(performance.now() - started),
        },
        'Request completed',
      );
    });
    next();
  });
  app.use((req, res, next) => {
    const origin = req.get('origin');
    const sameHost =
      config.ALLOW_SAME_HOST_ORIGIN &&
      origin === `${req.protocol}://${req.get('host')}`;
    if (origin && origin !== config.APP_ORIGIN && !sameHost) {
      res
        .status(403)
        .json({ code: 'ORIGIN_FORBIDDEN', message: messages.forbiddenOrigin });
      return;
    }
    next();
  });
  app.use(
    cors({ origin: config.APP_ORIGIN, methods: ['GET'], credentials: false }),
  );
  // The central (Owner) server hosts restaurants only once a Kassa replicates to it;
  // terminals use this to refuse a central address that holds no restaurant accounts.
  let hostsRestaurants: { value: boolean; at: number } | null = null;
  const centralFacts = async () => {
    if (!services?.control?.plane) return {};
    if (!hostsRestaurants || Date.now() - hostsRestaurants.at > 60_000) {
      const value = await services.db.tenant
        .count({ take: 1 })
        .then((n) => n > 0)
        .catch(() => hostsRestaurants?.value ?? true);
      hostsRestaurants = { value, at: Date.now() };
    }
    return { central: true, restaurants: hostsRestaurants.value };
  };
  app.get('/api/health/live', async (_req, res) => {
    res.json({
      status: 'ok',
      message: messages.live,
      version: appVersion,
      ...(await centralFacts()),
    });
  });
  app.use(
    '/api',
    rateLimit({
      windowMs: 60000,
      limit: services?.limits?.apiPerMinute ?? 600,
      // Terminals of one restaurant often share a NAT address, so authenticated
      // traffic is limited per session and anonymous traffic per IP.
      keyGenerator: (req) => {
        const cookie = req.headers.cookie?.match(
          /ff_session=([A-Za-z0-9_-]+)/,
        )?.[1];
        return cookie
          ? `s:${sha256(cookie)}`
          : `ip:${ipKeyGenerator(req.ip ?? '')}`;
      },
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      message: { code: 'RATE_LIMITED', message: messages.rateLimited },
    }),
  );
  app.get('/api/health/ready', async (_req, res) => {
    if (isShuttingDown()) {
      res
        .status(503)
        .json({ status: 'unavailable', message: messages.unavailable });
      return;
    }
    try {
      await database.check();
      res.json({ status: 'ok', message: messages.ready });
    } catch {
      logger.warn(
        { requestId: res.locals.requestId },
        'Database readiness check failed',
      );
      res
        .status(503)
        .json({ status: 'unavailable', message: messages.unavailable });
    }
  });
  if (services) {
    // Remote access: a browser that chose a business code reaches that restaurant
    // server through its outgoing socket (central server only, before body parsers).
    if (services.control?.plane) app.use('/api', relayProxy(services));
    // Photo evidence is uploaded as a raw image body (size and type checked again).
    app.use(
      '/api/operations/evidence',
      express.raw({
        type: ['image/jpeg', 'image/png', 'image/webp'],
        limit: '2mb',
      }),
    );
    // Expense receipts: photo or PDF as a raw body.
    app.use(
      '/api/finance/attachments',
      express.raw({
        type: ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'],
        limit: '2mb',
      }),
    );
    // Advertising and design pictures/videos: raw bodies, validated by their own bytes.
    app.use(
      '/api/control/media',
      express.raw({ type: () => true, limit: '21mb' }),
    );
    // Menu import: the filled .xlsx template as a raw body.
    app.use(
      '/api/menu/import',
      express.raw({ type: () => true, limit: '3mb' }),
    );
    // Menu product pictures (reduced by the app first), validated by their own bytes.
    app.use(
      '/api/menu/product-images',
      express.raw({ type: () => true, limit: '2mb' }),
    );
    app.use(
      '/api/branding/admin/media',
      express.raw({ type: () => true, limit: '4mb' }),
    );
    // The merchant QR picture may be larger than ordinary JSON requests.
    app.use('/api/settings/qr-payment', express.json({ limit: '600kb' }));
    // Results of the Owner's remote operations (menu, staff… snapshots) are larger.
    app.use('/api/control/device/op-result', express.json({ limit: '4mb' }));
    // Replication batches (up to ~1.5 MB of changes per request).
    app.use('/api/control/device/replicate', express.json({ limit: '4mb' }));
    // Off-device backup copies arrive in 1 MB chunks (base64).
    app.use('/api/control/device/backup-chunk', express.json({ limit: '2mb' }));
    // Heartbeats carry the employee list and sign-in events (Owner → Xodimlar).
    app.use('/api/control/device/heartbeat', express.json({ limit: '1mb' }));
    app.use('/api', express.json({ limit: '100kb' }));
    app.use('/api', loadSession(services));
    // Restaurant operations stay on the restaurant's own network (self-hosted installs).
    app.get('/api/network/status', async (req, res) => {
      res.json(
        await networkStatus(
          services,
          req.socket.remoteAddress,
          res.locals.auth as AuthContext | undefined,
        ),
      );
    });
    app.use('/api', enforceNetwork(services));
    app.use('/api', enforceLicense(services));
    app.use('/api', enforceControl(services));
    app.use('/api', enforcePlanFeatures());
    for (const router of [
      authRouter,
      loginDevicesRouter,
      agreementRouter,
      updatesRouter,
      usersRouter,
      rolesRouter,
      branchesRouter,
      devicesRouter,
      platformRouter,
      auditRouter,
      settingsRouter,
      floorRouter,
      menuRouter,
      shiftsRouter,
      ordersRouter,
      alertsRouter,
      reportsRouter,
      kitchenRouter,
      printersRouter,
      receiptTemplatesRouter,
      backupsRouter,
      creditRouter,
      restaurantWorkflowRouter,
      brandingRouter,
      inventoryRouter,
      stockAlertsRouter,
      onlineRouter,
      crmRouter,
      deliveryRouter,
      hrRouter,
      financeRouter,
      billingRouter,
      licenseRouter,
      controlInstallRouter,
      brandsRouter,
      franchiseRouter,
      operationsRouter,
      assetsRouter,
      peopleRouter,
      replicationRouter,
    ])
      app.use('/api', router(services));
    // Central control plane (SUPER_OWNER): owner sign-in, management, device channel.
    if (services.control?.plane)
      for (const router of [
        ownerRouter,
        manageRouter,
        accountsRouter,
        relayRouter,
        registryRouter,
        workflowRouter,
        remoteRouter,
        dataRouter,
        brandingOwnerRouter,
        deviceRouter,
      ])
        app.use('/api', router(services));
    app.use('/api', paymentsRouter(services, config.APP_ORIGIN));
    app.use('/api', notificationsRouter(services, config.APP_ORIGIN));
    app.use('/api', developerRouter(services));
    app.use('/api', publicApiRouter(services));
    app.use('/api', insightsRouter(services, config.METRICS_TOKEN));
  }
  // Never return the SPA document for an unknown API endpoint.
  app.use('/api', (_req, res) => {
    res.status(404).json({ code: 'NOT_FOUND', message: messages.notFound });
  });
  if (frontendDirectory) {
    // Serve the frontend build only, never the repository or server files.
    app.use(
      express.static(frontendDirectory, {
        index: false,
        dotfiles: 'ignore',
        redirect: false,
      }),
    );
    app.get('/{*path}', (req, res, next) => {
      const hiddenPath = req.path
        .split('/')
        .some((part) => part.startsWith('.'));
      if (hiddenPath || extname(req.path) || !req.accepts('html')) {
        next();
        return;
      }
      res.sendFile(join(frontendDirectory, 'index.html'));
    });
  }
  app.use((_req, res) => {
    res.status(404).json({ code: 'NOT_FOUND', message: messages.notFound });
  });
  const handleError: ErrorRequestHandler = (
    error: unknown,
    _req,
    res,
    _next,
  ) => {
    if (error instanceof AppError) {
      if (!res.headersSent) sendError(res, error);
      return;
    }
    // Malformed JSON bodies from express.json().
    if (
      typeof error === 'object' &&
      error !== null &&
      'type' in error &&
      (error.type === 'entity.parse.failed' ||
        error.type === 'entity.too.large')
    ) {
      res
        .status(400)
        .json({ code: 'VALIDATION_ERROR', message: messages.validation });
      return;
    }
    // Log only the error class and driver code; messages may contain data.
    logger.error(
      {
        requestId: res.locals.requestId,
        errorName: error instanceof Error ? error.name : typeof error,
        errorCode:
          typeof error === 'object' && error !== null && 'code' in error
            ? String(error.code)
            : undefined,
      },
      'Unhandled request error',
    );
    if (!res.headersSent)
      res
        .status(500)
        .json({ code: 'INTERNAL_ERROR', message: messages.internal });
  };
  app.use(handleError);
  return app;
}
