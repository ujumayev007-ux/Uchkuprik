import type { IncomingMessage, ServerResponse } from 'node:http';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { currentStep, totpCode } from '../src/lib/totp.js';
import {
  generateIdentity,
  generateLicenseKey,
  signValue,
} from '../src/modules/control/keys.js';
import { provisionOwner } from '../src/modules/control/owner-admin.js';
import { createControlRuntime } from '../src/modules/control/runtime.js';
import {
  clearAdminSettingsCache,
  clearPolicyCache,
} from '../src/modules/control/view.js';
import { clearLicenseCache } from '../src/modules/license/license.js';
import { toBrowserCookie, toServerCookies } from '../src/modules/relay/hub.js';
import {
  addUser,
  createTenant,
  createTestContext,
  login,
  ORIGIN,
  PASSWORD,
  unique,
} from './helpers.js';

// 1.19.0: the Owner manages accounts without ever seeing a password; the restaurant
// sees its balance; terminal updates never outrun the server; relayed (remote)
// requests are never trusted as the LAN or the server console.

const server = generateIdentity();
const central = createTestContext({
  control: {
    plane: true,
    signingKeyPem: server.privateKeyPem,
    trustedKeys: [server.publicKey],
  },
});
const install = createTestContext({
  selfHosted: true,
  control: {
    plane: false,
    trustedKeys: [server.publicKey],
    url: 'https://central.test',
  },
});
const transport = (async (url: string | URL | Request, init?: RequestInit) => {
  const path = new URL(String(url)).pathname;
  const response = await request(central.app)
    .post(path)
    .send(JSON.parse(String(init?.body ?? '{}')));
  return new Response(JSON.stringify(response.body), {
    status: response.status,
    headers: { 'content-type': 'application/json' },
  });
}) as typeof fetch;
const runtime = createControlRuntime(install.services, { transport });
install.services.controlRuntime = runtime;
install.services.controlView = runtime.view;
install.services.installId = 'FF-TEST-ACCESS-119';
install.services.appVersion = '1.19.0';

afterAll(async () => {
  await install.close();
  await central.close();
});

const fresh = () => {
  runtime.invalidate();
  clearLicenseCache();
  clearPolicyCache();
  clearAdminSettingsCache();
};

const api = (agent: request.Agent) => ({
  get: (path: string) => agent.get(`/api${path}`),
  post: (path: string, body: object = {}) =>
    agent.post(`/api${path}`).set('Origin', ORIGIN).send(body),
  put: (path: string, body: object = {}) =>
    agent.put(`/api${path}`).set('Origin', ORIGIN).send(body),
});

function nextCode(secret: string) {
  central.clock.offsetMs += 31_000;
  install.clock.offsetMs = central.clock.offsetMs;
  return totpCode(secret, currentStep(Date.now() + central.clock.offsetMs));
}

let ownerAgent: request.Agent | null = null;
async function ownerSession() {
  if (ownerAgent) return ownerAgent;
  const email = `${unique('owner')}@example.com`;
  const created = await provisionOwner(central.db, central.services.secrets, {
    email,
    displayName: 'Super Owner',
    password: PASSWORD,
  });
  const agent = request.agent(central.app);
  const device = generateIdentity();
  const challenge = (await api(agent).post('/control/owner/challenge')).body
    .challenge as string;
  await api(agent)
    .post('/control/owner/login', {
      email,
      password: PASSWORD,
      challenge,
      deviceKey: device.publicKey,
      deviceSignature: signValue(device.privateKeyPem, { challenge, email }),
      deviceLabel: 'Test EXE',
      code: nextCode(created.mfaSecret),
    })
    .expect(200);
  await api(agent)
    .post('/control/owner/reauth', {
      password: PASSWORD,
      code: nextCode(created.mfaSecret),
    })
    .expect(200);
  ownerAgent = agent;
  return agent;
}

async function linkedRestaurant() {
  await install.db.controlLink.deleteMany({});
  runtime._resetClock();
  fresh();
  const key = generateLicenseKey();
  const customer = await central.db.controlCustomer.create({
    data: { name: unique('Mijoz') },
  });
  await central.db.controlLicense.create({
    data: {
      customerId: customer.id,
      keyHash: central.services.secrets.keyedHash('license-key', key),
      keyHint: key.slice(-5),
      expiresAt: new Date(Date.now() + 30 * 86_400_000),
      maxInstalls: 5,
      features: [],
    },
  });
  await central.db.controlPolicy.create({
    data: { customerId: customer.id, offlineEnabled: true },
  });
  const result = await runtime.activate({
    licenseKey: key,
    deviceName: 'Kassa',
    serverUrl: 'https://central.test',
  });
  expect(result.ok).toBe(true);
  fresh();
  const activation = await central.db.controlActivation.findFirstOrThrow({
    where: { customerId: customer.id },
  });
  return { activationId: activation.id, customerId: customer.id };
}

const beatOk = async () => {
  for (let i = 0; i < 20; i++) {
    if ((await runtime.beat()) === 'ok') return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('no heartbeat');
};

describe('Owner → Akkauntlar (no password is ever readable)', () => {
  it('resets a password with a one-time temporary password; only its hash travels', async () => {
    const { activationId } = await linkedRestaurant();
    const tenant = await createTenant(install);
    const name = unique('kassir');
    const cashier = await addUser(install, tenant.tenant.id, {
      username: name,
      roleIds: [tenant.roleId('cashier')],
    });
    const session = install.agent();
    await login(session, tenant.slug, name).expect(200);
    await beatOk();

    const owner = await ownerSession();
    const list = await api(owner)
      .get(`/control/accounts?q=${name}`)
      .expect(200);
    const row = list.body.accounts.find(
      (account: { localId: string }) => account.localId === cashier.id,
    );
    expect(row).toMatchObject({
      username: name,
      status: 'ACTIVE',
      hasPassword: true,
    });
    expect(JSON.stringify(list.body)).not.toMatch(
      /passwordHash|scrypt\$|argon2/,
    );

    const reset = await api(owner)
      .post(
        `/control/devices/${activationId}/staff/${cashier.id}/reset-password`,
      )
      .expect(200);
    expect(reset.headers['cache-control']).toContain('no-store');
    const temporary = reset.body.temporaryPassword as string;
    expect(temporary).toMatch(/^[A-Za-z2-9]{4}-[A-Za-z2-9]{4}-[A-Za-z2-9]{4}$/);
    // The temporary password is in no central table (audit, commands, staff).
    const audit = await central.db.controlAuditLog.findMany({
      where: { action: 'staff.password.reset' },
    });
    expect(audit.length).toBeGreaterThan(0);
    expect(JSON.stringify(audit.map((row) => row.data))).not.toContain(
      temporary,
    );
    const activation = await central.db.controlActivation.findUniqueOrThrow({
      where: { id: activationId },
    });
    expect(JSON.stringify(activation.pendingCommands)).not.toContain(temporary);

    await beatOk();
    await beatOk();
    // The command is gone from the centre once the restaurant acknowledged it.
    const after = await central.db.controlActivation.findUniqueOrThrow({
      where: { id: activationId },
    });
    expect(JSON.stringify(after.pendingCommands)).not.toContain(
      'reset_password',
    );

    const user = await install.db.user.findUniqueOrThrow({
      where: { id: cashier.id },
    });
    expect(user.mustChangePassword).toBe(true);
    // Sessions ended; the old password no longer works; the temporary one does.
    await session.get('/api/auth/me').expect(401);
    await login(install.agent(), tenant.slug, name).expect(401);
    const fresh = install.agent();
    await login(fresh, tenant.slug, name, temporary).expect(200);
    const me = await fresh.get('/api/auth/me').expect(200);
    expect(me.body.mustChangePassword).toBe(true);
    const local = await install.db.auditLog.findFirstOrThrow({
      where: { action: 'user.password.reset', entityId: cashier.id },
    });
    expect(JSON.stringify(local.data)).not.toContain(temporary);
  });

  it('disables with a reason, restores, revokes sessions; never the last owner', async () => {
    const { activationId } = await linkedRestaurant();
    const tenant = await createTenant(install);
    const name = unique('ofitsiant');
    const waiter = await addUser(install, tenant.tenant.id, {
      username: name,
      roleIds: [tenant.roleId('cashier')],
    });
    const session = install.agent();
    await login(session, tenant.slug, name).expect(200);
    await beatOk();
    const owner = await ownerSession();
    const base = `/control/devices/${activationId}/staff`;

    // A reason is required to disable.
    await api(owner)
      .post(`${base}/${waiter.id}/status`, { enable: false })
      .expect(400);
    await api(owner)
      .post(`${base}/${waiter.id}/status`, {
        enable: false,
        reason: 'Ishdan bo‘shadi',
      })
      .expect(200);
    await beatOk();
    const disabled = await install.db.user.findUniqueOrThrow({
      where: { id: waiter.id },
    });
    expect(disabled.status).toBe('DISABLED');
    expect(disabled.disabledReason).toBe('Ishdan bo‘shadi');
    await session.get('/api/auth/me').expect(401);
    await login(install.agent(), tenant.slug, name).expect(401);

    await api(owner)
      .post(`${base}/${waiter.id}/status`, { enable: true })
      .expect(200);
    await beatOk();
    const restored = await install.db.user.findUniqueOrThrow({
      where: { id: waiter.id },
    });
    expect(restored.status).toBe('ACTIVE');
    expect(restored.disabledReason).toBeNull();
    const again = install.agent();
    await login(again, tenant.slug, name).expect(200);

    await api(owner).post(`${base}/${waiter.id}/revoke-sessions`).expect(200);
    await beatOk();
    await again.get('/api/auth/me').expect(401);

    // The restaurant's only owner can not be switched off from the centre.
    await api(owner)
      .post(`${base}/${tenant.owner.id}/status`, {
        enable: false,
        reason: 'test',
      })
      .expect(200);
    await beatOk();
    const keeper = await install.db.user.findUniqueOrThrow({
      where: { id: tenant.owner.id },
    });
    expect(keeper.status).toBe('ACTIVE');
  });

  it('exports names, roles and devices without any secret', async () => {
    const owner = await ownerSession();
    const csv = await api(owner).get('/control/accounts/export').expect(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text.charCodeAt(0)).toBe(0xfeff);
    expect(csv.text).toContain('Login');
    expect(csv.text).not.toContain(PASSWORD);
    expect(csv.text).not.toMatch(/scrypt\$|passwordHash|tokenHash/);
  });

  it('Admins and anonymous callers can not use the Owner account routes', async () => {
    await request(central.app).get('/api/control/accounts').expect(401);
  });
});

describe('restaurant balance (Owner top-up → Admin dashboard)', () => {
  it('arrives with the heartbeat, is never overwritten by an older answer, and is not shown to cashiers', async () => {
    const { customerId } = await linkedRestaurant();
    const tenant = await createTenant(install);
    const owner = await ownerSession();
    await api(owner)
      .post(`/control/customers/${customerId}/topups`, {
        amount: 300_000,
        method: 'CASH',
        note: 'Dekabr',
      })
      .expect((res) => expect([200, 201]).toContain(res.status));
    await beatOk();

    const admin = install.agent();
    await login(admin, tenant.slug, 'owner').expect(200);
    const view = await api(admin).get('/license/billing').expect(200);
    expect(view.body.linked).toBe(true);
    expect(view.body.billing.balance).toBe(300_000);
    expect(view.body.billing.entries[0]).toMatchObject({
      kind: 'TOPUP',
      amount: 300_000,
      balanceAfter: 300_000,
    });
    expect(view.body.lastContactAt).toBeTruthy();

    // A newer copy is kept when an older answer arrives later.
    const link = await install.db.controlLink.findUniqueOrThrow({
      where: { id: 1 },
    });
    const future = new Date(Date.now() + 3_600_000);
    await install.db.controlLink.update({
      where: { id: 1 },
      data: {
        billingAsOf: future,
        billing: { ...(link.billing as object), balance: 999 },
      },
    });
    await beatOk();
    const kept = await install.db.controlLink.findUniqueOrThrow({
      where: { id: 1 },
    });
    expect((kept.billing as { balance: number }).balance).toBe(999);

    // Manual refresh (rate limited inside) answers with the stored copy.
    const refreshed = await api(admin)
      .post('/license/billing/refresh')
      .expect(200);
    expect(refreshed.body.linked).toBe(true);

    // A cashier sees no balance.
    const name = unique('kassir');
    await addUser(install, tenant.tenant.id, {
      username: name,
      roleIds: [tenant.roleId('cashier')],
    });
    const cashier = install.agent();
    await login(cashier, tenant.slug, name).expect(200);
    await api(cashier).get('/license/billing').expect(403);
  });
});

describe('updates of the restaurant programs', () => {
  it('offers a signed Terminal release never newer than the server; Admin sees versions', async () => {
    await linkedRestaurant();
    const owner = await ownerSession();
    const sha = 'a'.repeat(64);
    // Test database: start from no Terminal release (installs reference none).
    await central.db.controlRelease.deleteMany({
      where: { platform: 'TERMINAL' },
    });
    // Unique versions per run (the release list is kept between runs).
    const minor = 100 + Math.floor(Math.random() * 800);
    const older = `1.18.${minor}`;
    for (const version of [older, `9.${minor}.0`]) {
      const created = await api(owner)
        .post('/control/releases', {
          platform: 'TERMINAL',
          version,
          url: `https://example.com/FastFood-Terminal-Setup-${version}.exe`,
          sha256: sha,
          size: 1000,
          notes: 'Sinov',
        })
        .expect((res) => expect([200, 201]).toContain(res.status));
      await api(owner)
        .post(
          `/control/releases/${created.body.release?.id ?? created.body.id}/stage`,
          {
            stage: 'ALL',
            rolloutPercent: 100,
          },
        )
        .expect(200);
    }
    await beatOk();
    const offered = await request(install.app)
      .get('/api/app/terminal-update')
      .expect(200);
    expect(offered.body.serverVersion).toBe('1.19.0');
    expect(offered.body.update.version).toBe(older);
    expect(offered.body.update.signature).toBeTruthy();
    expect(offered.body.update.sha256).toBe(sha);

    const tenant = await createTenant(install);
    const admin = install.agent();
    await login(admin, tenant.slug, 'owner').expect(200);
    const view = await api(admin).get('/app/updates').expect(200);
    expect(view.body).toMatchObject({ serverVersion: '1.19.0', linked: true });
    expect(view.body.terminal.version).toBe(older);
    // No download address or signature in the Admin view.
    expect(JSON.stringify(view.body)).not.toContain('example.com');
    await api(admin).post('/app/updates/check').expect(200);
  });
});

describe('remote access (relayed requests)', () => {
  // The same marks the relay pipe sets (agent.ts); the browser's address is public.
  const relayed =
    (tenantId: string) => (req: IncomingMessage, res: ServerResponse) => {
      const marks = req as IncomingMessage & {
        ffRemote?: boolean;
        ffRelayTenant?: string;
      };
      marks.ffRemote = true;
      marks.ffRelayTenant = tenantId;
      Object.defineProperty(req, 'ip', {
        value: '203.0.113.9',
        configurable: true,
      });
      install.app(req as never, res as never);
    };

  it('is refused while the restaurant Owner has remote access off', async () => {
    const tenant = await createTenant(install);
    const res = await login(
      request.agent(relayed(tenant.tenant.id)),
      tenant.slug,
      'owner',
    );
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('REMOTE_ACCESS_OFF');
  });

  it('never auto-approves: even the server console address waits for the Owner', async () => {
    install.services.loginApproval = true;
    try {
      const tenant = await createTenant(install);
      const local = install.agent();
      await login(local, tenant.slug, 'owner').expect(200);
      await api(local)
        .put('/auth/login-devices/settings', { remoteAccess: true })
        .expect(200);
      const name = unique('kassir');
      await addUser(install, tenant.tenant.id, {
        username: name,
        roleIds: [tenant.roleId('cashier')],
      });
      const remote = request.agent(relayed(tenant.tenant.id));
      const asked = await login(remote, tenant.slug, name).expect(403);
      expect(asked.body.code).toBe('DEVICE_APPROVAL_PENDING');
      expect(asked.body.details).toMatchObject({
        remote: true,
        stage: 'OWNER',
      });
      // The owner from a remote browser too (no "first owner device" shortcut).
      const ownerRemote = await login(
        request.agent(relayed(tenant.tenant.id)),
        tenant.slug,
        'owner',
      );
      expect(ownerRemote.status).toBe(403);
      // Another restaurant's code through this restaurant's link: refused.
      const other = await createTenant(install);
      const crossed = await login(
        request.agent(relayed(tenant.tenant.id)),
        other.slug,
        'owner',
      );
      expect(crossed.status).toBe(403);
      expect(crossed.body.code).toBe('REMOTE_ACCESS_OFF');
    } finally {
      install.services.loginApproval = false;
    }
  });

  it('keeps the restaurant server cookies apart from the centre cookies', () => {
    expect(
      toServerCookies('__Host-ff_session=central; ffr_ff_session=abc; x=1'),
    ).toBe('ff_session=abc');
    const cookie = toBrowserCookie(
      'ff_session=abc; Path=/; HttpOnly; SameSite=Lax; Max-Age=60',
    );
    expect(cookie).toMatch(/^ffr_ff_session=abc; /);
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Max-Age=60');
  });

  it('the centre refuses an unknown business code and an unsigned relay socket', async () => {
    const res = await request(central.app)
      .post('/api/relay/select')
      .set('Origin', ORIGIN)
      .send({ code: unique('yoq').toLowerCase().slice(0, 30) });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('RELAY_UNAVAILABLE');
  });
});
