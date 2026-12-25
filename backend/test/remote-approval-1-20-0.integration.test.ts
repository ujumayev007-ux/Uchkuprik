import type { IncomingMessage, ServerResponse } from 'node:http';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import {
  addUser,
  createTenant,
  createTestContext,
  login,
  ORIGIN,
  PASSWORD,
  unique,
} from './helpers.js';

// 1.20.0: signing in to a restaurant through fastfood.azum.uz (relay) waits for that
// restaurant's Owner; after the approval the waiting screen finishes the sign-in once
// with a one-time token (the password is not sent again).

const install = createTestContext({ selfHosted: true, loginApproval: true });
afterAll(async () => {
  await install.close();
});

const TERMINAL_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 FastFood Terminal/1.20.0 Electron/38.8.6';
const SERVER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 FastFood Server/1.20.0 Electron/38.8.6';

/** The marks the relay pipe sets (relay/agent.ts): remote, which restaurant, public IP. */
const relayed =
  (tenantId: string) => (req: IncomingMessage, res: ServerResponse) => {
    const marks = req as IncomingMessage & {
      ffRemote?: boolean;
      ffRelayTenant?: string;
    };
    marks.ffRemote = true;
    marks.ffRelayTenant = tenantId;
    Object.defineProperty(req, 'ip', {
      value: '203.0.113.7',
      configurable: true,
    });
    install.app(req as never, res as never);
  };

const send = (agent: request.Agent) => ({
  get: (path: string) => agent.get(`/api${path}`),
  post: (path: string, body: object = {}) =>
    agent.post(`/api${path}`).set('Origin', ORIGIN).send(body),
  put: (path: string, body: object = {}) =>
    agent.put(`/api${path}`).set('Origin', ORIGIN).send(body),
});

async function restaurant() {
  const tenant = await createTenant(install);
  const owner = install.agent();
  // The server window itself (loopback) is the restaurant computer: approved.
  await login(owner, tenant.slug, 'owner').expect(200);
  await send(owner)
    .put('/auth/login-devices/settings', { remoteAccess: true })
    .expect(200);
  // An Admin exists: a LAN request would go to the Admin first, a remote one never.
  await addUser(install, tenant.tenant.id, {
    username: unique('admin'),
    roleIds: [tenant.roleId('admin')],
  });
  const name = unique('kassir');
  const cashier = await addUser(install, tenant.tenant.id, {
    username: name,
    roleIds: [tenant.roleId('cashier')],
  });
  return { tenant, owner, name, cashier };
}

async function pending(owner: request.Agent, requestId: string) {
  const list = await send(owner).get('/auth/login-devices').expect(200);
  return (
    list.body.devices as {
      id: string;
      requestNonce: string | null;
      status: string;
      remote: boolean;
      kind: string;
      name: string;
      lastIp: string | null;
      expiresAt: string | null;
      requestedAt: string | null;
    }[]
  ).find((row) => row.id === requestId)!;
}

describe('remote sign-in to a restaurant waits for its Owner', () => {
  it('pending → Owner approves → finishes once with the token, never again', async () => {
    const { tenant, owner, name } = await restaurant();
    const remote = request.agent(relayed(tenant.tenant.id));
    const asked = await login(remote, tenant.slug, name)
      .set('User-Agent', TERMINAL_UA)
      .expect(403);
    expect(asked.body.code).toBe('DEVICE_APPROVAL_PENDING');
    expect(asked.body.details).toMatchObject({ remote: true, stage: 'OWNER' });
    const { requestId, completionToken } = asked.body.details as {
      requestId: string;
      completionToken: string;
    };
    expect(completionToken).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    // No restaurant data while waiting.
    await send(remote).get('/auth/me').expect(401);
    await send(remote).get('/shifts').expect(401);
    // Too early: nothing to finish yet.
    const early = await send(remote)
      .post('/auth/login-device/complete', {
        requestId,
        token: completionToken,
      })
      .expect(409);
    expect(early.body.code).toBe('REQUEST_STALE');

    // The Owner sees who, which device, from where and until when.
    const row = await pending(owner, requestId);
    expect(row).toMatchObject({
      status: 'PENDING',
      remote: true,
      kind: 'DESKTOP',
      lastIp: '203.0.113.7',
    });
    expect(row.name).toContain('FastFood ilovasi');
    expect(row.expiresAt).toBeTruthy();
    expect(row.requestedAt).toBeTruthy();
    await send(owner)
      .post(`/auth/login-devices/${requestId}/approve`, {
        requestNonce: row.requestNonce,
        reason: 'Filial menejeri',
      })
      .expect(200);

    // A wrong token, or the right token from another browser: refused.
    await send(remote)
      .post('/auth/login-device/complete', { requestId, token: 'x'.repeat(43) })
      .expect(404);
    await send(request.agent(relayed(tenant.tenant.id)))
      .post('/auth/login-device/complete', {
        requestId,
        token: completionToken,
      })
      .expect(404);

    const done = await send(remote)
      .post('/auth/login-device/complete', {
        requestId,
        token: completionToken,
      })
      .expect(200);
    expect(done.body).toEqual({ mfaRequired: false });
    const me = await send(remote).get('/auth/me').expect(200);
    expect(me.body.username).toBe(name);

    // Replay: the same request never signs in again.
    const replay = await send(remote)
      .post('/auth/login-device/complete', {
        requestId,
        token: completionToken,
      })
      .expect(404);
    expect(replay.status).toBe(404);
    const sessions = await install.db.session.count({
      where: { loginDeviceId: requestId, revokedAt: null },
    });
    expect(sessions).toBe(1);

    // Audit: request, approval and the finished sign-in; the token is nowhere.
    const audits = await install.db.auditLog.findMany({
      where: { tenantId: tenant.tenant.id, entityId: { in: [requestId] } },
    });
    const actions = audits.map((a) => a.action);
    expect(actions).toEqual(
      expect.arrayContaining(['auth.device.request', 'auth.device.approve']),
    );
    const login2 = await install.db.auditLog.findFirst({
      where: {
        tenantId: tenant.tenant.id,
        action: 'auth.login',
        data: { path: ['via'], equals: 'device_approval_completion' },
      },
    });
    expect(login2).toBeTruthy();
    const all = await install.db.auditLog.findMany({
      where: { tenantId: tenant.tenant.id },
    });
    expect(JSON.stringify(all.map((a) => a.data))).not.toContain(
      completionToken,
    );
    expect(JSON.stringify(all.map((a) => a.data))).not.toContain(PASSWORD);
    const jobs = await install.db.notificationJob.findMany({
      where: { tenantId: tenant.tenant.id },
    });
    expect(JSON.stringify(jobs)).not.toContain(completionToken);
    expect(JSON.stringify(jobs)).not.toContain(PASSWORD);

    // The Owner revokes the device later: its session ends.
    await send(owner)
      .post(`/auth/login-devices/${requestId}/revoke`, {
        reason: 'Ishdan ketdi',
      })
      .expect(200);
    await send(remote).get('/auth/me').expect(401);
    const revoked = await install.db.loginDevice.findUniqueOrThrow({
      where: { id: requestId },
    });
    expect(revoked.status).toBe('REVOKED');
  });

  it('a token is bound to its restaurant: another restaurant’s link refuses it', async () => {
    const first = await restaurant();
    const second = await restaurant();
    const remote = request.agent(relayed(first.tenant.tenant.id));
    const asked = await login(remote, first.tenant.slug, first.name).expect(
      403,
    );
    const { requestId, completionToken } = asked.body.details;
    const row = await pending(first.owner, requestId);
    await send(first.owner)
      .post(`/auth/login-devices/${requestId}/approve`, {
        requestNonce: row.requestNonce,
      })
      .expect(200);
    // The same browser cookie sent through the second restaurant's relay.
    const cookie = asked.headers['set-cookie'] as unknown as string[];
    const crossed = await request(relayed(second.tenant.tenant.id))
      .post('/api/auth/login-device/complete')
      .set('Origin', ORIGIN)
      .set('Cookie', cookie.map((c) => c.split(';')[0]).join('; '))
      .send({ requestId, token: completionToken });
    expect(crossed.status).toBe(403);
    // And it still works where it belongs.
    await send(remote)
      .post('/auth/login-device/complete', {
        requestId,
        token: completionToken,
      })
      .expect(200);
  });

  it('rejected and expired requests never sign in', async () => {
    const { tenant, owner, name } = await restaurant();
    const remote = request.agent(relayed(tenant.tenant.id));
    const asked = await login(remote, tenant.slug, name)
      .set('User-Agent', SERVER_UA)
      .expect(403);
    const { requestId, completionToken } = asked.body.details;
    const row = await pending(owner, requestId);
    expect(row.name).toContain('FastFood ilovasi');
    await send(owner)
      .post(`/auth/login-devices/${requestId}/reject`, {
        requestNonce: row.requestNonce,
        reason: 'Notanish qurilma',
      })
      .expect(200);
    const rejected = await send(remote)
      .post('/auth/login-device/complete', {
        requestId,
        token: completionToken,
      })
      .expect(409);
    expect(rejected.body.code).toBe('REQUEST_STALE');
    await send(remote).get('/auth/me').expect(401);

    // A second employee: approved, but the answer came after the request's time.
    const other = unique('kassir');
    await addUser(install, tenant.tenant.id, {
      username: other,
      roleIds: [tenant.roleId('cashier')],
    });
    const late = request.agent(relayed(tenant.tenant.id));
    const asked2 = await login(late, tenant.slug, other).expect(403);
    const second = asked2.body.details as {
      requestId: string;
      completionToken: string;
    };
    const row2 = await pending(owner, second.requestId);
    await send(owner)
      .post(`/auth/login-devices/${second.requestId}/approve`, {
        requestNonce: row2.requestNonce,
      })
      .expect(200);
    const ttl = (
      await install.db.tenant.findUniqueOrThrow({
        where: { id: tenant.tenant.id },
      })
    ).loginApprovalTtlMinutes;
    install.clock.offsetMs = (ttl + 1) * 60_000;
    try {
      const expired = await send(late)
        .post('/auth/login-device/complete', {
          requestId: second.requestId,
          token: second.completionToken,
        })
        .expect(409);
      expect(expired.body.code).toBe('REQUEST_STALE');
    } finally {
      install.clock.offsetMs = 0;
    }
  });

  it('a device approved on the restaurant network asks again when used from the internet', async () => {
    const { tenant, owner } = await restaurant();
    // The owner's approved device cookie (server window) sent through the relay.
    const local = await login(install.agent(), tenant.slug, 'owner').expect(
      200,
    );
    const cookie = (local.headers['set-cookie'] as unknown as string[])
      .map((c) => c.split(';')[0] ?? '')
      .filter((c) => !c.startsWith('ff_session'))
      .join('; ');
    const remote = await request(relayed(tenant.tenant.id))
      .post('/api/auth/login')
      .set('Origin', ORIGIN)
      .set('Cookie', cookie)
      .send({ tenant: tenant.slug, username: 'owner', password: PASSWORD });
    expect(remote.status).toBe(403);
    expect(remote.body.code).toBe('DEVICE_APPROVAL_PENDING');
    expect(remote.body.details).toMatchObject({ remote: true, stage: 'OWNER' });
    await send(owner).get('/auth/me').expect(200);
  });

  it('the restaurant network keeps working while remote sign-in waits or fails', async () => {
    const { tenant, owner, name } = await restaurant();
    await login(
      request.agent(relayed(tenant.tenant.id)),
      tenant.slug,
      name,
    ).expect(403);
    // Local service: the owner keeps working on the restaurant computer.
    await send(owner).get('/shifts').expect(200);
    await send(owner).post('/shifts/open', { openingCash: 0 }).expect(201);
    // Remote access switched off: the relay is refused, the LAN is not.
    await send(owner)
      .put('/auth/login-devices/settings', { remoteAccess: false })
      .expect(200);
    const off = await login(
      request.agent(relayed(tenant.tenant.id)),
      tenant.slug,
      name,
    );
    expect(off.status).toBe(403);
    expect(off.body.code).toBe('REMOTE_ACCESS_OFF');
    await send(owner).get('/shifts/current').expect(200);
  });
});
