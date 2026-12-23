import { afterAll, describe, expect, it } from 'vitest';
import { describeAgent, IDLE_DAYS } from '../src/modules/auth/login-devices.js';
import {
  addUser,
  createTenant,
  createTestContext,
  login,
  ORIGIN,
  PASSWORD,
} from './helpers.js';

// Same account on several computers and phones: every new device waits for the
// restaurant Owner; approved devices keep working; tenants never see each other.

const ctx = createTestContext({ loginApproval: true });
afterAll(() => ctx.close());
type Agent = ReturnType<typeof ctx.agent>;
const post = (agent: Agent, path: string, body: object = {}) =>
  agent.post(`/api${path}`).set('Origin', ORIGIN).send(body);

async function restaurant() {
  const tenant = await createTenant(ctx);
  const owner = ctx.agent();
  // The restaurant's very first owner device: nobody could approve it.
  await login(owner, tenant.slug, 'owner').expect(200);
  const cashier = await addUser(ctx, tenant.tenant.id, {
    username: 'kassir',
    roleIds: [tenant.roleId('cashier')],
  });
  return { tenant, owner, cashier };
}

async function list(owner: Agent) {
  const response = await owner.get('/api/auth/login-devices').expect(200);
  return response.body as {
    ttlMinutes: number;
    devices: {
      id: string;
      userId: string;
      status: string;
      requestNonce: string | null;
      activeSessions: number;
      name: string;
      approvedVia: string | null;
    }[];
  };
}

describe('Sign-in devices approved by the restaurant Owner', () => {
  it('describes devices from the user agent', () => {
    expect(
      describeAgent(
        'Mozilla/5.0 (Linux; Android 13; SM-A135F; wv) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36',
      ),
    ).toEqual({ kind: 'PHONE', label: 'Android telefon (FastFood ilovasi)' });
    expect(
      describeAgent(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Electron/39 Safari/537.36',
      ).kind,
    ).toBe('DESKTOP');
    expect(describeAgent(undefined)).toEqual({
      kind: 'BROWSER',
      label: 'Brauzer',
    });
  });

  it('the first owner device is approved; a second owner device must wait', async () => {
    const { tenant, owner } = await restaurant();
    const first = await list(owner);
    expect(first.devices).toHaveLength(1);
    expect(first.devices[0]!.status).toBe('APPROVED');
    expect(first.devices[0]!.approvedVia).toBe('first_owner_device');
    const laptop = ctx.agent();
    const waiting = await login(laptop, tenant.slug, 'owner').expect(403);
    expect(waiting.body.code).toBe('DEVICE_APPROVAL_PENDING');
  });

  it('a new device waits, the Owner approves once, then it signs in again freely', async () => {
    const { tenant, owner, cashier } = await restaurant();
    const phone = ctx.agent();
    const first = await login(phone, tenant.slug, 'kassir')
      .set('User-Agent', 'Mozilla/5.0 (Linux; Android 13; wv) Mobile')
      .expect(403);
    expect(first.body.code).toBe('DEVICE_APPROVAL_PENDING');
    expect(first.body.message).toMatch(/tasdig/);
    // No session was opened.
    expect(String(first.headers['set-cookie'] ?? '')).not.toContain(
      'ff_session=',
    );
    await phone.get('/api/auth/me').expect(401);
    const requestId = first.body.details.requestId as string;

    // The same device asking again: the same request, no duplicate.
    const again = await login(phone, tenant.slug, 'kassir').expect(403);
    expect(again.body.details.requestId).toBe(requestId);
    expect(
      await ctx.db.auditLog.count({
        where: { entityId: requestId, action: 'auth.device.request' },
      }),
    ).toBe(1);

    // Only that device reads the request's state.
    const status = await phone
      .get(`/api/auth/login-device/status?requestId=${requestId}`)
      .expect(200);
    expect(status.body.status).toBe('PENDING');
    await ctx
      .agent()
      .get(`/api/auth/login-device/status?requestId=${requestId}`)
      .expect(404);

    const row = (await list(owner)).devices.find(
      (device) => device.id === requestId,
    )!;
    expect(row.userId).toBe(cashier.id);
    expect(row.status).toBe('PENDING');
    // A wrong or replayed answer does nothing.
    await post(owner, `/auth/login-devices/${requestId}/approve`, {
      requestNonce: crypto.randomUUID(),
    }).expect(409);
    await post(owner, `/auth/login-devices/${requestId}/approve`, {
      requestNonce: row.requestNonce,
    }).expect(200);
    await post(owner, `/auth/login-devices/${requestId}/approve`, {
      requestNonce: row.requestNonce,
    }).expect(409);
    await post(owner, `/auth/login-devices/${requestId}/reject`, {
      requestNonce: row.requestNonce,
    }).expect(409);

    const approved = await phone
      .get(`/api/auth/login-device/status?requestId=${requestId}`)
      .expect(200);
    expect(approved.body.status).toBe('APPROVED');
    await login(phone, tenant.slug, 'kassir').expect(200);
    await phone.get('/api/auth/me').expect(200);
    const session = await ctx.db.session.findFirstOrThrow({
      where: { userId: cashier.id, revokedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    expect(session.loginDeviceId).toBe(requestId);
    // Signing out and in again needs no new approval.
    await post(phone, '/auth/logout').expect(204);
    await login(phone, tenant.slug, 'kassir').expect(200);

    // Same account, another computer at the same time: its own request; the phone
    // keeps working (no automatic block of the other device).
    const desk = ctx.agent();
    await login(desk, tenant.slug, 'kassir').expect(403);
    await phone.get('/api/auth/me').expect(200);

    // The audit trail never holds the password or the device key.
    const logs = await ctx.db.auditLog.findMany({
      where: {
        tenantId: tenant.tenant.id,
        action: { startsWith: 'auth.device' },
      },
    });
    expect(logs.map((log) => log.action)).toEqual(
      expect.arrayContaining([
        'auth.device.auto_approve',
        'auth.device.request',
        'auth.device.approve',
      ]),
    );
    const text = JSON.stringify(logs.map((log) => log.data));
    expect(text).not.toContain(PASSWORD);
    const key = /ff_ldev=([^;]+)/.exec(
      String(first.headers['set-cookie']),
    )?.[1];
    expect(key).toBeTruthy();
    expect(text).not.toContain(key!);
  });

  it('a wrong password never creates a request', async () => {
    const { tenant } = await restaurant();
    const stranger = ctx.agent();
    await login(stranger, tenant.slug, 'kassir', 'Notogri-parol-1').expect(401);
    expect(
      await ctx.db.loginDevice.count({ where: { tenantId: tenant.tenant.id } }),
    ).toBe(1);
  });

  it('a rejected device is refused until the Owner lets it ask again', async () => {
    const { tenant, owner } = await restaurant();
    const phone = ctx.agent();
    const first = await login(phone, tenant.slug, 'kassir').expect(403);
    const id = first.body.details.requestId as string;
    const row = (await list(owner)).devices.find((device) => device.id === id)!;
    await post(owner, `/auth/login-devices/${id}/reject`, {
      requestNonce: row.requestNonce,
    }).expect(200);
    const refused = await login(phone, tenant.slug, 'kassir').expect(403);
    expect(refused.body.code).toBe('DEVICE_APPROVAL_REJECTED');
    const status = await phone
      .get(`/api/auth/login-device/status?requestId=${id}`)
      .expect(200);
    expect(status.body.status).toBe('REJECTED');
    // Only a rejected record can be reopened (no deletion: the history stays).
    await post(
      owner,
      `/auth/login-devices/${crypto.randomUUID()}/reopen`,
    ).expect(404);
    // «Qayta so‘rashga ruxsat»: the next sign-in asks again.
    await post(owner, `/auth/login-devices/${id}/reopen`).expect(200);
    const asked = await login(phone, tenant.slug, 'kassir').expect(403);
    expect(asked.body.code).toBe('DEVICE_APPROVAL_PENDING');
    expect(asked.body.details.requestId).toBe(id);
    await post(owner, `/auth/login-devices/${id}/reopen`).expect(404);
  });

  it('revoking every owner device does not make the next one a "first owner device"', async () => {
    const { tenant, owner } = await restaurant();
    const [own] = (await list(owner)).devices;
    await post(owner, `/auth/login-devices/${own!.id}/revoke`).expect(200);
    // That ended the owner's own session too.
    await owner.get('/api/auth/me').expect(401);
    const elsewhere = await login(ctx.agent(), tenant.slug, 'owner').expect(
      403,
    );
    expect(elsewhere.body.code).toBe('DEVICE_APPROVAL_PENDING');
    // The same (revoked) browser asks again as well.
    const back = await login(owner, tenant.slug, 'owner').expect(403);
    expect(back.body.code).toBe('DEVICE_APPROVAL_PENDING');
  });

  it('unanswered requests expire; a new sign-in asks again with a new request', async () => {
    const { tenant, owner } = await restaurant();
    await owner
      .put('/api/auth/login-devices/settings')
      .set('Origin', ORIGIN)
      .send({ ttlMinutes: 365 * 24 * 60 })
      .expect(200);
    for (const ttlMinutes of [14, 365 * 24 * 60 + 1])
      await owner
        .put('/api/auth/login-devices/settings')
        .set('Origin', ORIGIN)
        .send({ ttlMinutes })
        .expect(400);
    await owner
      .put('/api/auth/login-devices/settings')
      .set('Origin', ORIGIN)
      .send({ ttlMinutes: 15 })
      .expect(200);
    const phone = ctx.agent();
    const first = await login(phone, tenant.slug, 'kassir').expect(403);
    const id = first.body.details.requestId as string;
    const nonce = (await list(owner)).devices.find(
      (d) => d.id === id,
    )!.requestNonce;
    ctx.clock.offsetMs += 16 * 60_000;
    try {
      const status = await phone
        .get(`/api/auth/login-device/status?requestId=${id}`)
        .expect(200);
      expect(status.body.status).toBe('EXPIRED');
      // Answers after the deadline change nothing.
      await login(owner, tenant.slug, 'owner').expect(200);
      await post(owner, `/auth/login-devices/${id}/approve`, {
        requestNonce: nonce,
      }).expect(409);
      expect((await list(owner)).devices.find((d) => d.id === id)!.status).toBe(
        'EXPIRED',
      );
      const again = await login(phone, tenant.slug, 'kassir').expect(403);
      expect(again.body.details.requestId).toBe(id);
      const row = await ctx.db.loginDevice.findUniqueOrThrow({ where: { id } });
      expect(row.requestCount).toBe(2);
      expect(row.requestNonce).not.toBe(nonce);
      expect(row.status).toBe('PENDING');
      expect(
        await ctx.db.auditLog.count({
          where: { entityId: id, action: 'auth.device.expired' },
        }),
      ).toBe(1);
    } finally {
      ctx.clock.offsetMs -= 16 * 60_000;
    }
  });

  it('revoking a device ends its sessions; signing in there asks again', async () => {
    const { tenant, owner } = await restaurant();
    const phone = ctx.agent();
    const id = (await login(phone, tenant.slug, 'kassir').expect(403)).body
      .details.requestId as string;
    const nonce = (await list(owner)).devices.find(
      (d) => d.id === id,
    )!.requestNonce;
    await post(owner, `/auth/login-devices/${id}/approve`, {
      requestNonce: nonce,
    }).expect(200);
    await login(phone, tenant.slug, 'kassir').expect(200);
    expect(
      (await list(owner)).devices.find((d) => d.id === id)!.activeSessions,
    ).toBe(1);

    await owner
      .patch(`/api/auth/login-devices/${id}`)
      .set('Origin', ORIGIN)
      .send({ name: 'Kassirning telefoni' })
      .expect(200);
    const ended = await post(
      owner,
      `/auth/login-devices/${id}/end-sessions`,
    ).expect(200);
    expect(ended.body.sessionsEnded).toBe(1);
    await phone.get('/api/auth/me').expect(401);
    // Still approved: signs in again without asking.
    await login(phone, tenant.slug, 'kassir').expect(200);

    const revoked = await post(
      owner,
      `/auth/login-devices/${id}/revoke`,
    ).expect(200);
    expect(revoked.body.sessionsEnded).toBe(1);
    await phone.get('/api/auth/me').expect(401);
    const asked = await login(phone, tenant.slug, 'kassir').expect(403);
    expect(asked.body.code).toBe('DEVICE_APPROVAL_PENDING');
    const row = (await list(owner)).devices.find((d) => d.id === id)!;
    expect(row.name).toBe('Kassirning telefoni');
    expect(row.status).toBe('PENDING');
  });

  it('only the Owner of the same restaurant answers; sensitive answers need the password', async () => {
    const a = await restaurant();
    const b = await restaurant();
    const phone = ctx.agent();
    const id = (await login(phone, a.tenant.slug, 'kassir').expect(403)).body
      .details.requestId as string;
    const nonce = (await list(a.owner)).devices.find(
      (d) => d.id === id,
    )!.requestNonce;
    // Another restaurant's Owner neither sees nor answers it.
    expect((await list(b.owner)).devices.some((d) => d.id === id)).toBe(false);
    await post(b.owner, `/auth/login-devices/${id}/approve`, {
      requestNonce: nonce,
    }).expect(409);
    await post(b.owner, `/auth/login-devices/${id}/revoke`).expect(404);
    await b.owner
      .patch(`/api/auth/login-devices/${id}`)
      .set('Origin', ORIGIN)
      .send({ name: 'x' })
      .expect(404);

    // An administrator (not the Owner) of the same restaurant: refused.
    await addUser(ctx, a.tenant.tenant.id, {
      username: 'admin1',
      roleIds: [a.tenant.roleId('admin')],
    });
    const adminAgent = ctx.agent();
    // The administrator's own device also waits; the Owner approves it.
    const adminRequest = (
      await login(adminAgent, a.tenant.slug, 'admin1').expect(403)
    ).body.details.requestId as string;
    const adminNonce = (await list(a.owner)).devices.find(
      (d) => d.id === adminRequest,
    )!.requestNonce;
    await post(a.owner, `/auth/login-devices/${adminRequest}/approve`, {
      requestNonce: adminNonce,
    }).expect(200);
    await login(adminAgent, a.tenant.slug, 'admin1').expect(200);
    const refused = await adminAgent.get('/api/auth/login-devices').expect(403);
    expect(refused.body.code).toBe('OWNER_ONLY');
    await post(adminAgent, `/auth/login-devices/${id}/approve`, {
      requestNonce: nonce,
    }).expect(403);

    // Approving needs a recent password check (5 minutes).
    ctx.clock.offsetMs += 6 * 60_000;
    try {
      const stale = await post(a.owner, `/auth/login-devices/${id}/approve`, {
        requestNonce: nonce,
      }).expect(403);
      expect(stale.body.code).toBe('REAUTH_REQUIRED');
      await post(a.owner, '/auth/reauth', { password: PASSWORD }).expect(200);
      await post(a.owner, `/auth/login-devices/${id}/approve`, {
        requestNonce: nonce,
      }).expect(200);
    } finally {
      ctx.clock.offsetMs -= 6 * 60_000;
    }
  });

  it('an approved device unused for a long time must be approved again', async () => {
    const { tenant, owner } = await restaurant();
    const phone = ctx.agent();
    const id = (await login(phone, tenant.slug, 'kassir').expect(403)).body
      .details.requestId as string;
    const nonce = (await list(owner)).devices.find(
      (d) => d.id === id,
    )!.requestNonce;
    await post(owner, `/auth/login-devices/${id}/approve`, {
      requestNonce: nonce,
    }).expect(200);
    await login(phone, tenant.slug, 'kassir').expect(200);
    await ctx.db.loginDevice.update({
      where: { id },
      data: { lastUsedAt: new Date(Date.now() - (IDLE_DAYS + 1) * 86_400_000) },
    });
    const asked = await login(phone, tenant.slug, 'kassir').expect(403);
    expect(asked.body.code).toBe('DEVICE_APPROVAL_PENDING');
  });

  it('a terminal the Owner already approved signs staff in without a new request', async () => {
    const { tenant } = await restaurant();
    const terminal = ctx.agent();
    // The owner registers this computer as a terminal (cloud mode: active at once)...
    const ownerHere = await login(terminal, tenant.slug, 'owner').expect(403);
    expect(ownerHere.body.code).toBe('DEVICE_APPROVAL_PENDING');
    const device = await ctx.db.device.create({
      data: {
        tenantId: tenant.tenant.id,
        branchId: tenant.branch.id,
        name: 'Kassa',
        tokenHash: crypto.randomUUID(),
        status: 'ACTIVE',
        registeredById: tenant.owner.id,
      },
    });
    const token = `terminalToken_${crypto.randomUUID().replace(/-/g, '')}`;
    const { sha256 } = await import('../src/lib/crypto.js');
    await ctx.db.device.update({
      where: { id: device.id },
      data: { tokenHash: sha256(token) },
    });
    const response = await terminal
      .post('/api/auth/login')
      .set('Origin', ORIGIN)
      .set('Cookie', `ff_device=${token}`)
      .send({ tenant: tenant.slug, username: 'kassir', password: PASSWORD })
      .expect(200);
    expect(response.body.mfaRequired).toBe(false);
    const row = await ctx.db.loginDevice.findFirstOrThrow({
      where: { tenantId: tenant.tenant.id, approvedVia: 'terminal' },
    });
    expect(row.status).toBe('APPROVED');
    // A terminal of another restaurant does not count.
    const other = await restaurant();
    await ctx
      .agent()
      .post('/api/auth/login')
      .set('Origin', ORIGIN)
      .set('Cookie', `ff_device=${token}`)
      .send({
        tenant: other.tenant.slug,
        username: 'kassir',
        password: PASSWORD,
      })
      .expect(403);
  });
});

describe('Restaurant server computer (self-hosted)', () => {
  const local = createTestContext({ selfHosted: true, loginApproval: true });
  afterAll(() => local.close());

  it('the server window itself (localhost) is the restaurant computer', async () => {
    const tenant = await createTenant(local);
    await addUser(local, tenant.tenant.id, {
      username: 'kassir',
      roleIds: [tenant.roleId('cashier')],
    });
    const agent = local.agent();
    await login(agent, tenant.slug, 'kassir').expect(200);
    const row = await local.db.loginDevice.findFirstOrThrow({
      where: { tenantId: tenant.tenant.id },
    });
    expect(row.approvedVia).toBe('server_console');
  });
});
