import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import http, {
  type IncomingMessage,
  type RequestListener,
  type ServerResponse,
} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { io, type Socket } from 'socket.io-client';
import type { Services } from '../../context.js';
import { messages } from '../../messages.js';
import {
  RELAY_SOCKET_PATH,
  relayCodeSchema,
  type RelayAnswer,
  type RelayRequest,
} from './hub.js';

/**
 * Restaurant server side of remote access (see hub.ts). Opens the outgoing socket only
 * while the restaurant Owner's switch AND the central switch are both on, and hands
 * every relayed request to the normal API through a private local pipe. Requests on
 * that pipe are marked REMOTE: they never count as the server console or the LAN.
 */

const SECRET_HEADER = 'x-ff-relay-secret';
const IP_HEADER = 'x-ff-relay-ip';
const TENANT_HEADER = 'x-ff-relay-tenant';
const MAX_ANSWER = 12 * 1024 * 1024;
const CHECK_MS = 30_000;

export type RemoteMarks = { ffRemote?: boolean; ffRelayTenant?: string };

const isIp = (value: string) => /^[0-9a-f:.]{3,45}$/i.test(value);
const loopbackIp = (value: string) =>
  value === '::1' || value.replace(/^::ffff:/i, '').startsWith('127.');

/** True for a request that came through the central relay (set only by the pipe below). */
export function isRelayed(req: IncomingMessage): boolean {
  return (req as RemoteMarks).ffRemote === true;
}

export function startRelayAgent(
  services: Services,
  handler: RequestListener,
  log: (message: string) => void = () => undefined,
): () => void {
  const { db } = services;
  const secret = randomBytes(32);
  const secretText = secret.toString('base64url');
  const pipe =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\fastfood-relay-${randomUUID()}`
      : path.join(os.tmpdir(), `fastfood-relay-${randomUUID()}.sock`);

  const local = http.createServer(
    (req: IncomingMessage, res: ServerResponse) => {
      const given = Buffer.from(String(req.headers[SECRET_HEADER] ?? ''));
      const expected = Buffer.from(secretText);
      if (
        given.length !== expected.length ||
        !timingSafeEqual(given, expected)
      ) {
        res.statusCode = 403;
        res.end();
        return;
      }
      const ip = String(req.headers[IP_HEADER] ?? '');
      const tenant = String(req.headers[TENANT_HEADER] ?? '');
      delete req.headers[SECRET_HEADER];
      delete req.headers[IP_HEADER];
      delete req.headers[TENANT_HEADER];
      const marks = req as RemoteMarks;
      marks.ffRemote = true;
      marks.ffRelayTenant = tenant;
      // The browser's internet address as the centre saw it (never a loopback address).
      Object.defineProperty(req, 'ip', {
        value: isIp(ip) && !loopbackIp(ip) ? ip : '0.0.0.0',
        configurable: true,
      });
      handler(req, res);
    },
  );
  local.requestTimeout = 30_000;
  local.listen(pipe);

  let socket: Socket | null = null;
  let code: string | null = null;
  let stopped = false;

  async function tenantFor(wanted: string) {
    const tenant = await db.tenant.findFirst({
      where: { slug: wanted },
      select: { id: true, remoteAccess: true },
    });
    return tenant?.remoteAccess ? tenant : null;
  }

  function dispatch(
    request: RelayRequest,
    tenantId: string,
  ): Promise<RelayAnswer> {
    return new Promise((resolve) => {
      const outgoing = http.request(
        {
          socketPath: pipe,
          method: request.method,
          path: request.url,
          headers: {
            ...request.headers,
            host: 'relay.local',
            [SECRET_HEADER]: secretText,
            [IP_HEADER]: request.ip,
            [TENANT_HEADER]: tenantId,
            ...(request.body
              ? { 'content-length': String(request.body.length) }
              : {}),
          },
          timeout: 28_000,
        },
        (response) => {
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_ANSWER) {
              response.destroy();
              return;
            }
            chunks.push(chunk);
          });
          response.on('end', () =>
            resolve({
              status: response.statusCode ?? 502,
              headers: response.headers as Record<string, string | string[]>,
              body: Buffer.concat(chunks),
            }),
          );
          response.on('error', () => resolve(failure(502)));
        },
      );
      outgoing.on('timeout', () => outgoing.destroy());
      outgoing.on('error', () => resolve(failure(502)));
      outgoing.end(request.body ?? undefined);
    });
  }

  const failure = (
    status: number,
    code = 'RELAY_FAILED',
    message: string = messages.relayOffline,
  ) => ({
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: Buffer.from(JSON.stringify({ code, message })),
  });

  function connect(serverUrl: string, wanted: string) {
    code = wanted;
    const runtime = services.controlRuntime!;
    socket = io(serverUrl, {
      path: RELAY_SOCKET_PATH,
      transports: ['websocket'],
      reconnectionDelay: 5_000,
      reconnectionDelayMax: 60_000,
      // A fresh signed proof for every (re)connection.
      auth: (callback) => {
        void runtime
          .relayProof()
          .then((proof) =>
            callback(
              proof
                ? {
                    activationId: proof.activationId,
                    ts: proof.ts,
                    nonce: proof.nonce,
                    sig: proof.sig,
                  }
                : {},
            ),
          )
          .catch(() => callback({}));
      },
    });
    socket.on('connect', () =>
      log(`remote access relay connected (${wanted})`),
    );
    socket.on('connect_error', (error) =>
      log(`remote access relay: ${error.message}`),
    );
    socket.on(
      'http',
      async (request: RelayRequest, ack: (answer: RelayAnswer) => void) => {
        try {
          if (
            typeof request?.url !== 'string' ||
            !request.url.startsWith('/api/') ||
            request.url.startsWith('/api/control') ||
            request.code !== wanted
          )
            return ack(failure(404, 'NOT_FOUND', messages.notFound));
          const tenant = await tenantFor(wanted);
          if (!tenant)
            return ack(
              failure(403, 'REMOTE_ACCESS_OFF', messages.remoteAccessOff),
            );
          const body = request.body ? Buffer.from(request.body) : null;
          ack(await dispatch({ ...request, body }, tenant.id));
        } catch {
          ack(failure(502));
        }
      },
    );
  }

  function disconnect() {
    socket?.removeAllListeners();
    socket?.disconnect();
    socket = null;
    code = null;
  }

  async function check() {
    if (stopped) return;
    try {
      const runtime = services.controlRuntime;
      const link = runtime ? await runtime.link() : null;
      const remote = runtime?.remoteAccess() ?? { allowed: false, code: null };
      const wanted =
        link &&
        remote.allowed &&
        remote.code &&
        relayCodeSchema.safeParse(remote.code).success
          ? remote.code
          : null;
      const open = wanted ? !!(await tenantFor(wanted)) : false;
      if (!open || !wanted) {
        if (socket) {
          log('remote access relay closed');
          disconnect();
        }
        return;
      }
      if (socket && code === wanted) return;
      disconnect();
      connect(link!.serverUrl, wanted);
    } catch (error) {
      log(`remote access relay check failed: ${(error as Error).message}`);
    }
  }

  const timer = setInterval(() => void check(), CHECK_MS);
  timer.unref();
  setTimeout(() => void check(), 5_000).unref();

  return () => {
    stopped = true;
    clearInterval(timer);
    disconnect();
    local.close();
  };
}
