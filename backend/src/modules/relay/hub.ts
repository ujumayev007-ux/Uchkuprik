import type { Server as HttpServer } from 'node:http';
import express, {
  Router,
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import { rateLimit } from 'express-rate-limit';
import { Server, type Socket } from 'socket.io';
import { z } from 'zod';
import type { Services } from '../../context.js';
import { AppError, parse } from '../../http/errors.js';
import { messages } from '../../messages.js';
import { verifyValue } from '../control/keys.js';
import { controlAudit } from '../control/owner.js';

/**
 * Remote access through the central address (1.19.0).
 *
 * A restaurant server never opens a port to the internet. When its Owner switched
 * remote access on (restaurant setting) AND the SUPER_OWNER allowed it for that server
 * (central switch + business code), the server opens one outgoing, device-signed
 * socket to this hub. A browser on fastfood.azum.uz picks the business code once
 * (cookie `ff_relay`); its `/api/*` calls are then carried over that socket to the
 * restaurant server, which treats every relayed request as REMOTE: no LAN trust, no
 * server-console trust, and a new device always waits for the Owner's approval.
 */

export const RELAY_SOCKET_PATH = '/api/relay-socket';
export const RELAY_COOKIE = 'ff_relay';
// Cookies of the restaurant server are kept apart from the centre's own cookies.
const PREFIX = 'ffr_';
const TIMEOUT_MS = 30_000;
const MAX_IN_FLIGHT = 40;
const MAX_BODY = 1024 * 1024;
const SKEW_MS = 5 * 60_000;
// Never relayed: the centre's own services.
const LOCAL_PREFIXES = [
  '/api/control',
  '/api/relay',
  '/api/health',
  '/api/realtime',
];
// Headers a browser request may carry to the restaurant server.
const PASS_REQUEST = new Set([
  'accept',
  'accept-language',
  'content-type',
  'user-agent',
  'x-panel',
  'x-requested-with',
  'x-device-name',
  'x-client-version',
  'x-receipt-code',
]);
const DROP_RESPONSE = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
  'content-encoding',
  'set-cookie',
  'strict-transport-security',
  'content-security-policy',
]);

export const relayCodeSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/);

export type RelayRequest = {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Buffer | null;
  ip: string;
  code: string;
};

export type RelayAnswer = {
  status: number;
  headers: Record<string, string | string[]>;
  body: Buffer | null;
};

type Link = { socket: Socket; activationId: string; inFlight: number };

export type RelayHub = {
  connected: (code: string) => boolean;
  forward: (request: RelayRequest) => Promise<RelayAnswer>;
  disconnect: (activationId: string) => void;
  close: () => void;
};

/** Translates the browser's ffr_* cookies to the restaurant server's own names. */
export function toServerCookies(header: string | undefined): string {
  if (!header) return '';
  return header
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(PREFIX))
    .map((part) => part.slice(PREFIX.length))
    .join('; ');
}

/** Renames the restaurant server's cookies and makes them Secure on the centre. */
export function toBrowserCookie(cookie: string): string {
  const parts = cookie.split(';').map((part) => part.trim());
  const [pair, ...attributes] = parts;
  if (!pair || !pair.includes('=')) return '';
  const kept = attributes.filter(
    (attribute) => !/^(domain|secure|samesite)\b/i.test(attribute),
  );
  return [`${PREFIX}${pair}`, ...kept, 'Secure', 'SameSite=Lax'].join('; ');
}

export function attachRelayHub(
  httpServer: HttpServer,
  services: Services,
): RelayHub {
  const { db } = services;
  const links = new Map<string, Link>(); // by business code
  const usedNonces = new Map<string, number>();
  const io = new Server(httpServer, {
    path: RELAY_SOCKET_PATH,
    serveClient: false,
    // Only restaurant servers connect here; a browser page (with an Origin) never.
    allowRequest: (req, callback) => callback(null, !req.headers.origin),
    maxHttpBufferSize: 12 * 1024 * 1024,
    pingInterval: 20_000,
    pingTimeout: 15_000,
  });

  io.use(async (socket, next) => {
    try {
      const auth = z
        .object({
          activationId: z.uuid(),
          ts: z.number().int(),
          nonce: z.uuid(),
          sig: z.string().min(10).max(200),
        })
        .parse(socket.handshake.auth);
      const at = Date.now();
      for (const [nonce, seen] of usedNonces)
        if (at - seen > 2 * SKEW_MS) usedNonces.delete(nonce);
      if (Math.abs(at - auth.ts) > SKEW_MS || usedNonces.has(auth.nonce))
        return next(new Error('RELAY_PROOF_INVALID'));
      const activation = await db.controlActivation.findUnique({
        where: { id: auth.activationId },
      });
      if (
        !activation ||
        activation.status !== 'ACTIVE' ||
        !verifyValue(
          activation.publicKey,
          {
            type: 'relay',
            activationId: auth.activationId,
            ts: auth.ts,
            nonce: auth.nonce,
          },
          auth.sig,
        )
      )
        return next(new Error('RELAY_PROOF_INVALID'));
      if (!activation.remoteAllowed || !activation.remoteCode)
        return next(new Error('RELAY_NOT_ALLOWED'));
      usedNonces.set(auth.nonce, at);
      socket.data.activationId = activation.id;
      socket.data.code = activation.remoteCode;
      next();
    } catch {
      next(new Error('RELAY_PROOF_INVALID'));
    }
  });

  io.on('connection', (socket) => {
    const code = socket.data.code as string;
    const previous = links.get(code);
    if (previous && previous.socket.id !== socket.id)
      previous.socket.disconnect(true);
    links.set(code, {
      socket,
      activationId: socket.data.activationId as string,
      inFlight: 0,
    });
    socket.on('disconnect', () => {
      if (links.get(code)?.socket.id === socket.id) links.delete(code);
    });
  });

  // The Owner may switch remote access off at any time: drop such links within a minute.
  const sweep = setInterval(() => {
    void (async () => {
      for (const [code, link] of links) {
        const row = await db.controlActivation
          .findUnique({ where: { id: link.activationId } })
          .catch(() => undefined);
        if (row === undefined) continue;
        if (
          !row ||
          row.status !== 'ACTIVE' ||
          !row.remoteAllowed ||
          row.remoteCode !== code
        ) {
          link.socket.disconnect(true);
          links.delete(code);
        }
      }
    })();
  }, 60_000);
  sweep.unref();

  return {
    connected: (code) => links.has(code),
    disconnect: (activationId) => {
      for (const [code, link] of links)
        if (link.activationId === activationId) {
          link.socket.disconnect(true);
          links.delete(code);
        }
    },
    async forward(request) {
      const link = links.get(request.code);
      if (!link) throw new AppError(503, 'RELAY_OFFLINE', 'relayOffline');
      if (link.inFlight >= MAX_IN_FLIGHT)
        throw new AppError(429, 'RATE_LIMITED', 'rateLimited');
      link.inFlight += 1;
      try {
        const answer = (await link.socket
          .timeout(TIMEOUT_MS)
          .emitWithAck('http', request)) as RelayAnswer | null;
        if (!answer || typeof answer.status !== 'number')
          throw new AppError(502, 'RELAY_FAILED', 'relayOffline');
        return answer;
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError(504, 'RELAY_TIMEOUT', 'relayTimeout');
      } finally {
        link.inFlight -= 1;
      }
    },
    close: () => {
      clearInterval(sweep);
      void io.close();
    },
  };
}

const cookieValue = (header: string | undefined, name: string) => {
  for (const part of (header ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name)
      return part.slice(index + 1).trim();
  }
  return undefined;
};

/**
 * Centre only: carries `/api/*` of a browser that chose a business code to that
 * restaurant server. Mounted before the body parsers (the body is passed as is).
 */
export function relayProxy(services: Services) {
  const raw = express.raw({ type: () => true, limit: MAX_BODY });
  const limiter = rateLimit({
    windowMs: 60_000,
    limit: 600,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { code: 'RATE_LIMITED', message: messages.rateLimited },
  });
  return (req: Request, res: Response, next: NextFunction) => {
    const hub = services.relayHub;
    const code = cookieValue(req.headers.cookie, RELAY_COOKIE);
    const path = req.originalUrl.split('?')[0] ?? '';
    if (
      !hub ||
      !code ||
      !path.startsWith('/api/') ||
      LOCAL_PREFIXES.some(
        (prefix) => path === prefix || path.startsWith(`${prefix}/`),
      )
    )
      return next();
    const parsed = relayCodeSchema.safeParse(code);
    if (!parsed.success) return next();
    limiter(req, res, () => {
      raw(req, res, async (error?: unknown) => {
        if (error) return next(error);
        try {
          const headers: Record<string, string> = {};
          for (const [name, value] of Object.entries(req.headers))
            if (PASS_REQUEST.has(name) && typeof value === 'string')
              headers[name] = value;
          const cookies = toServerCookies(req.headers.cookie);
          if (cookies) headers.cookie = cookies;
          const body =
            Buffer.isBuffer(req.body) && req.body.length ? req.body : null;
          const answer = await hub.forward({
            method: req.method,
            url: req.originalUrl,
            headers,
            body,
            ip: req.ip ?? '',
            code: parsed.data,
          });
          for (const [name, value] of Object.entries(answer.headers ?? {})) {
            const lower = name.toLowerCase();
            if (DROP_RESPONSE.has(lower)) continue;
            res.setHeader(lower, value);
          }
          const setCookie = answer.headers?.['set-cookie'];
          const list = Array.isArray(setCookie)
            ? setCookie
            : setCookie
              ? [setCookie]
              : [];
          const renamed = list.map(toBrowserCookie).filter(Boolean);
          if (renamed.length) res.setHeader('set-cookie', renamed);
          res.setHeader('Cache-Control', 'no-store');
          res.status(answer.status);
          res.end(answer.body ? Buffer.from(answer.body) : undefined);
        } catch (caught) {
          next(caught);
        }
      });
    });
  };
}

/** Centre only: choose / leave a business for remote access. */
export function relayRouter(services: Services) {
  const router = Router();
  const limiter = rateLimit({
    windowMs: 60_000,
    limit: 10,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { code: 'RATE_LIMITED', message: messages.rateLimited },
  });
  const cookieBase = {
    httpOnly: true,
    secure: true,
    sameSite: 'lax' as const,
    path: '/',
  };

  router.get('/relay/status', (req, res) => {
    const code = cookieValue(req.headers.cookie, RELAY_COOKIE) ?? null;
    res.json({
      central: true,
      code,
      online: !!code && !!services.relayHub?.connected(code),
    });
  });

  router.post('/relay/select', limiter, async (req, res) => {
    const { code } = parse(z.object({ code: relayCodeSchema }), req.body);
    const activation = await services.db.controlActivation.findFirst({
      where: { remoteCode: code, remoteAllowed: true, status: 'ACTIVE' },
      select: { id: true, customerId: true },
    });
    if (!activation || !services.relayHub?.connected(code)) {
      await controlAudit(services.db, req, {
        action: 'relay.select',
        outcome: 'DENIED',
        data: { code },
      });
      throw new AppError(404, 'RELAY_UNAVAILABLE', 'relayUnavailable');
    }
    await controlAudit(services.db, req, {
      customerId: activation.customerId,
      action: 'relay.select',
      entityType: 'device',
      entityId: activation.id,
      data: { code },
    });
    res.cookie(RELAY_COOKIE, code, { ...cookieBase, maxAge: 30 * 86_400_000 });
    res.json({ ok: true, code });
  });

  router.post('/relay/exit', (req, res) => {
    res.clearCookie(RELAY_COOKIE, cookieBase);
    for (const part of (req.headers.cookie ?? '').split(';')) {
      const name = part.split('=')[0]?.trim();
      if (name?.startsWith(PREFIX)) res.clearCookie(name, cookieBase);
    }
    res.json({ ok: true });
  });

  return router;
}
