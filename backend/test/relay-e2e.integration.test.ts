import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  generateIdentity,
  generateLicenseKey,
} from '../src/modules/control/keys.js';
import { createControlRuntime } from '../src/modules/control/runtime.js';
import {
  clearAdminSettingsCache,
  clearPolicyCache,
} from '../src/modules/control/view.js';
import { clearLicenseCache } from '../src/modules/license/license.js';
import { startRelayAgent } from '../src/modules/relay/agent.js';
import { attachRelayHub } from '../src/modules/relay/hub.js';
import {
  createTenant,
  createTestContext,
  ORIGIN,
  PASSWORD,
  unique,
} from './helpers.js';

// Remote access end to end over real sockets: a browser on the central address reaches
// the restaurant server through the server's own outgoing, device-signed connection.

const signer = generateIdentity();
const central = createTestContext({
  control: {
    plane: true,
    signingKeyPem: signer.privateKeyPem,
    trustedKeys: [signer.publicKey],
  },
});
const install = createTestContext({
  selfHosted: true,
  control: {
    plane: false,
    trustedKeys: [signer.publicKey],
    url: 'http://127.0.0.1',
  },
});
const centralServer = http.createServer(central.app);
let base = '';
let stopAgent: () => void = () => undefined;
const runtime = createControlRuntime(install.services);
install.services.controlRuntime = runtime;
install.services.controlView = runtime.view;
install.services.installId = 'FF-TEST-RELAY-E2E';
install.services.appVersion = '1.19.0';

beforeAll(async () => {
  await new Promise<void>((resolve) =>
    centralServer.listen(0, '127.0.0.1', resolve),
  );
  base = `http://127.0.0.1:${(centralServer.address() as AddressInfo).port}`;
  central.services.relayHub = attachRelayHub(centralServer, central.services);
});

afterAll(async () => {
  stopAgent();
  central.services.relayHub?.close();
  await new Promise((resolve) => centralServer.close(resolve));
  await install.close();
  await central.close();
});

const fresh = () => {
  runtime.invalidate();
  clearLicenseCache();
  clearPolicyCache();
  clearAdminSettingsCache();
};

async function until(check: () => Promise<boolean> | boolean, ms = 20_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('timed out');
}

describe('remote access relay (real sockets)', () => {
  it('carries a browser session to the restaurant server and stops when switched off', async () => {
    await install.db.controlLink.deleteMany({});
    runtime._resetClock();
    fresh();
    const key = generateLicenseKey();
    const customer = await central.db.controlCustomer.create({
      data: { name: unique('Relay') },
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
    const activated = await runtime.activate({
      licenseKey: key,
      deviceName: 'Kassa',
      serverUrl: base,
    });
    expect(activated.ok).toBe(true);
    fresh();
    const activation = await central.db.controlActivation.findFirstOrThrow({
      where: { customerId: customer.id },
    });

    const tenant = await createTenant(install);
    await install.db.tenant.update({
      where: { id: tenant.tenant.id },
      data: { remoteAccess: true },
    });
    await central.db.controlActivation.update({
      where: { id: activation.id },
      data: { remoteAllowed: true, remoteCode: tenant.slug },
    });
    expect(await runtime.beat()).toBe('ok');
    expect(runtime.remoteAccess()).toEqual({
      allowed: true,
      code: tenant.slug,
    });

    stopAgent = startRelayAgent(install.services, install.app);
    await until(() => !!central.services.relayHub?.connected(tenant.slug));

    // The browser on the central address (https in production: the cookies are
    // Secure, so this test carries them by hand over plain http).
    const jar = new Map<string, string>();
    const keep = (res: request.Response) => {
      const list = res.headers['set-cookie'] as unknown as string[] | undefined;
      for (const cookie of list ?? []) {
        const [pair] = cookie.split(';');
        const index = pair!.indexOf('=');
        jar.set(pair!.slice(0, index), pair!.slice(index + 1));
      }
      return res;
    };
    const cookies = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const get = async (path: string) =>
      keep(await request(centralServer).get(path).set('Cookie', cookies()));
    const post = async (path: string, body: object) =>
      keep(
        await request(centralServer)
          .post(path)
          .set('Origin', ORIGIN)
          .set('Cookie', cookies())
          .send(body),
      );
    const chosen = await post('/api/relay/select', { code: tenant.slug });
    expect(chosen.status).toBe(200);
    expect(jar.get('ff_relay')).toBe(tenant.slug);
    const signedIn = await post('/api/auth/login', {
      tenant: tenant.slug,
      username: 'owner',
      password: PASSWORD,
    });
    expect(signedIn.status).toBe(200);
    // The restaurant server's cookie, renamed and made Secure for the central address.
    const raw = String(signedIn.headers['set-cookie']);
    expect(raw).toMatch(/ffr_ff_session=/);
    expect(raw).toContain('Secure');
    expect(jar.has('ff_session')).toBe(false);
    const me = await get('/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.username).toBe('owner');
    // The relayed sign-in is recorded on the restaurant server with the browser's
    // address as the centre saw it, never as the server console.
    const audit = await install.db.auditLog.findFirstOrThrow({
      where: {
        tenantId: tenant.tenant.id,
        action: 'auth.login',
        outcome: 'SUCCESS',
      },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit.ipAddress).not.toMatch(/^(127\.|::1|::ffff:127\.)/);
    // The centre's own services are never relayed.
    const health = await get('/api/health/live');
    expect(health.body.central).toBe(true);

    // The restaurant Owner switches remote access off: refused at once.
    await install.db.tenant.update({
      where: { id: tenant.tenant.id },
      data: { remoteAccess: false },
    });
    const off = await get('/api/auth/me');
    expect(off.status).toBe(403);
    expect(off.body.code).toBe('REMOTE_ACCESS_OFF');

    // The SUPER_OWNER switches it off: the link closes, the code is not offered.
    await central.db.controlActivation.update({
      where: { id: activation.id },
      data: { remoteAllowed: false },
    });
    central.services.relayHub?.disconnect(activation.id);
    await until(() => !central.services.relayHub?.connected(tenant.slug));
    expect(
      (await post('/api/relay/select', { code: tenant.slug })).status,
    ).toBe(404);
    const gone = await get('/api/auth/me');
    expect([503, 504]).toContain(gone.status);
  }, 60_000);
});
