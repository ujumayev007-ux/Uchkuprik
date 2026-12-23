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
import {
  addUser,
  createTenant,
  createTestContext,
  login,
  ORIGIN,
  PASSWORD,
  unique,
} from './helpers.js';

// 2026-12-23: a terminal connected to the central server instead of the restaurant
// server gets a clear answer; the Owner sees each restaurant's employees and sign-in
// attempts (never a password, PIN, hash or token) and can unlock a locked employee.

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
install.services.installId = 'FF-TEST-STAFF-01';
install.services.appVersion = '1.18.1';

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
});

function nextCode(secret: string) {
  central.clock.offsetMs += 31_000;
  install.clock.offsetMs = central.clock.offsetMs;
  return totpCode(secret, currentStep(Date.now() + central.clock.offsetMs));
}

async function ownerSession() {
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
  return { activationId: activation.id };
}

const beatOk = async () => {
  for (let i = 0; i < 20; i++) {
    if ((await runtime.beat()) === 'ok') return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('no heartbeat');
};

describe('a terminal pointed at the central server', () => {
  it('gets NOT_RESTAURANT_SERVER for a business that is not there; the attempt is audited', async () => {
    const business = unique('yoq');
    const res = await login(central.agent(), business, 'admin').expect(401);
    expect(res.body.code).toBe('NOT_RESTAURANT_SERVER');
    expect(res.body.message).toMatch(/Kassa kompyuter/);
    const row = await central.db.auditLog.findFirstOrThrow({
      where: {
        action: 'auth.login',
        data: { path: ['tenant'], equals: business },
      },
    });
    expect(row.outcome).toBe('FAILURE');
    expect(row.data).toMatchObject({
      reason: 'unknown_user',
      business: 'not_on_this_server',
      username: 'admin',
    });
    // The password is never written anywhere.
    expect(JSON.stringify(row.data)).not.toContain(PASSWORD);
    // The Owner sees the attempt (business code, login, application).
    const owner = await ownerSession();
    const list = await api(owner).get('/control/central-logins').expect(200);
    expect(
      list.body.attempts.some(
        (a: { business: string; username: string }) =>
          a.business === business && a.username === 'admin',
      ),
    ).toBe(true);
  });

  it('a restaurant server keeps the generic answer (no hint whether a login exists)', async () => {
    const tenant = await createTenant(install);
    const res = await login(install.agent(), tenant.slug, 'nobody').expect(401);
    expect(res.body.code).toBe('INVALID_CREDENTIALS');
  });

  it('health tells terminals that this is the central server', async () => {
    const res = await central.agent().get('/api/health/live').expect(200);
    expect(res.body).toMatchObject({ status: 'ok', central: true });
    expect(typeof res.body.restaurants).toBe('boolean');
    const local = await install.agent().get('/api/health/live').expect(200);
    expect(local.body.central).toBeUndefined();
  });
});

describe('Owner → Qurilmalar → Xodimlar va kirishlar', () => {
  it('shows employees and sign-in attempts without secrets, and unlocks a locked employee', async () => {
    const { activationId } = await linkedRestaurant();
    const tenant = await createTenant(install);
    const cashierName = unique('kassir');
    const cashier = await addUser(install, tenant.tenant.id, {
      username: cashierName,
      roleIds: [tenant.roleId('cashier')],
      pin: '4821',
    });
    // A successful sign-in and wrong passwords up to the lock.
    await login(install.agent(), tenant.slug, 'owner').expect(200);
    for (let i = 0; i < 5; i++)
      await login(install.agent(), tenant.slug, cashierName, 'Notogri-parol-1');
    const locked = await login(install.agent(), tenant.slug, cashierName);
    expect(locked.status).toBe(429);

    await beatOk();
    const owner = await ownerSession();
    const report = await api(owner)
      .get(`/control/devices/${activationId}/staff`)
      .expect(200);
    const person = report.body.staff.find(
      (row: { localId: string }) => row.localId === cashier.id,
    );
    expect(person).toMatchObject({
      username: cashierName,
      hasPassword: true,
      hasPin: true,
      status: 'ACTIVE',
    });
    expect(person.lockedUntil).not.toBeNull();
    const text = JSON.stringify(report.body);
    // Never a password, PIN, hash or token.
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain('4821');
    expect(text).not.toMatch(/argon2|passwordHash|pinHash|tokenHash/);
    const attempts = report.body.logins.filter(
      (row: { username: string }) => row.username === cashierName,
    );
    expect(
      attempts.some(
        (row: { reason: string; outcome: string }) =>
          row.reason === 'bad_password' && row.outcome === 'FAILURE',
      ),
    ).toBe(true);
    expect(
      attempts.some((row: { reason: string }) => row.reason === 'locked'),
    ).toBe(true);
    // Only failures.
    const failed = await api(owner)
      .get(`/control/devices/${activationId}/staff?failed=1`)
      .expect(200);
    expect(
      failed.body.logins.every(
        (row: { outcome: string }) => row.outcome !== 'SUCCESS',
      ),
    ).toBe(true);

    // A repeated report never duplicates an event.
    const before = await central.db.controlLoginEvent.count({
      where: { activationId },
    });
    await beatOk();
    const uids = await central.db.controlLoginEvent.groupBy({
      by: ['uid'],
      where: { activationId },
      _count: { _all: true },
    });
    expect(uids.every((row) => row._count._all === 1)).toBe(true);
    expect(
      await central.db.controlLoginEvent.count({ where: { activationId } }),
    ).toBeGreaterThanOrEqual(before);

    // Unlock: a signed command, executed and audited on the restaurant server.
    await api(owner)
      .post(`/control/devices/${activationId}/staff/${cashier.id}/unlock`)
      .expect(200);
    await beatOk();
    const after = await install.db.user.findUniqueOrThrow({
      where: { id: cashier.id },
    });
    expect(after.lockedUntil).toBeNull();
    expect(after.failedLoginCount).toBe(0);
    expect(
      await install.db.auditLog.count({
        where: { action: 'user.unlock', entityId: cashier.id },
      }),
    ).toBe(1);
    expect(
      await central.db.controlAuditLog.count({
        where: { action: 'staff.unlock' },
      }),
    ).toBeGreaterThan(0);
    await login(install.agent(), tenant.slug, cashierName).expect(200);
  });
});

describe('customer agreement', () => {
  it('records restaurant, version, time and the accepting owner', async () => {
    const tenant = await createTenant(install);
    const agent = install.agent();
    await login(agent, tenant.slug, 'owner').expect(200);
    const before = await api(agent).get('/agreement').expect(200);
    expect(before.body).toMatchObject({ current: false, canAccept: true });
    await api(agent)
      .post('/agreement/accept', { version: before.body.version })
      .expect(200);
    const row = await install.db.auditLog.findFirstOrThrow({
      where: { tenantId: tenant.tenant.id, action: 'agreement.accept' },
    });
    expect(row.actorUserId).toBe(tenant.owner.id);
    expect(row.data).toMatchObject({
      version: before.body.version,
      username: 'owner',
    });
    const after = await api(agent).get('/agreement').expect(200);
    expect(after.body.current).toBe(true);
    // An old or unknown version is refused.
    await api(agent)
      .post('/agreement/accept', { version: '2020-01-01' })
      .expect(400);
  });
});
