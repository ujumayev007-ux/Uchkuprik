import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { currentStep, totpCode } from '../src/lib/totp.js';
import {
  adjustBalance,
  settleCustomer,
  topUp,
} from '../src/modules/control/balance.js';
import {
  generateIdentity,
  generateLicenseKey,
  signValue,
} from '../src/modules/control/keys.js';
import { provisionOwner } from '../src/modules/control/owner-admin.js';
import { blockInactiveDevices } from '../src/modules/devices/inactivity.js';
import {
  createTenant,
  createTestContext,
  ORIGIN,
  PASSWORD,
  unique,
} from './helpers.js';

// 2026-12-21: Owner → customer balance with a monthly tariff (warnings, grace, block,
// automatic restore after a top-up) and the 7-day inactivity block of terminals.

const server = generateIdentity();
const ctx = createTestContext({
  control: {
    plane: true,
    signingKeyPem: server.privateKeyPem,
    trustedKeys: [server.publicKey],
  },
});
afterAll(() => ctx.close());
const DAY = 86_400_000;

const api = (agent: request.Agent) => ({
  get: (path: string) => agent.get(`/api${path}`),
  post: (path: string, body: object = {}) =>
    agent.post(`/api${path}`).set('Origin', ORIGIN).send(body),
  put: (path: string, body: object = {}) =>
    agent.put(`/api${path}`).set('Origin', ORIGIN).send(body),
});

function nextCode(secret: string) {
  ctx.clock.offsetMs += 31_000;
  return totpCode(secret, currentStep(Date.now() + ctx.clock.offsetMs));
}

async function ownerSession() {
  const email = `${unique('owner')}@example.com`;
  const created = await provisionOwner(ctx.db, ctx.services.secrets, {
    email,
    displayName: 'Super Owner',
    password: PASSWORD,
  });
  const agent = request.agent(ctx.app);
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

async function customerWithLicense(daysLeft: number) {
  const customer = await ctx.db.controlCustomer.create({
    data: { name: unique('Mijoz') },
  });
  await ctx.db.controlPolicy.create({ data: { customerId: customer.id } });
  const key = generateLicenseKey();
  const license = await ctx.db.controlLicense.create({
    data: {
      customerId: customer.id,
      keyHash: ctx.services.secrets.keyedHash('license-key', key),
      keyHint: key.slice(-5),
      expiresAt: new Date(Date.now() + daysLeft * DAY),
      features: [],
    },
  });
  return { customerId: customer.id, licenseId: license.id };
}

const licenseEnd = async (id: string) =>
  (await ctx.db.controlLicense.findUniqueOrThrow({ where: { id } })).expiresAt;
const state = async (id: string) =>
  ctx.db.controlCustomer.findUniqueOrThrow({ where: { id } });

describe('customer balance and tariff', () => {
  it('warns, gives grace days, blocks, and restores after a top-up', async () => {
    const owner = await ownerSession();
    const { customerId, licenseId } = await customerWithLicense(2);
    // Tariff 200 000 so‘m a month; the first charge date is the licence end.
    const set = await api(owner)
      .put(`/control/customers/${customerId}/billing`, {
        tariffMonthly: 200_000,
        graceDays: 3,
      })
      .expect(200);
    expect(set.body.state).toBe('LOW');
    const due = (await state(customerId)).nextChargeAt!;
    expect(
      await ctx.db.controlEvent.count({
        where: { customerId, type: 'billing.warning' },
      }),
    ).toBe(1);

    // After the charge date without money: grace days (licence runs to their end).
    const grace = await ctx.db.$transaction((tx) =>
      settleCustomer(tx, customerId, new Date(due.getTime() + DAY)),
    );
    expect(grace.state).toBe('GRACE');
    expect((await licenseEnd(licenseId)).getTime()).toBeGreaterThanOrEqual(
      due.getTime() + 3 * DAY,
    );
    // After the grace days: blocked (the licence has ended).
    const late = new Date(due.getTime() + 5 * DAY);
    const blocked = await ctx.db.$transaction((tx) =>
      settleCustomer(tx, customerId, late),
    );
    expect(blocked.state).toBe('BLOCKED');
    expect((await licenseEnd(licenseId)).getTime()).toBeLessThan(
      late.getTime(),
    );
    expect((await state(customerId)).billingBlockedAt).not.toBeNull();

    // 150 000 is not enough for the month: still blocked, money kept.
    const first = await ctx.db.$transaction((tx) =>
      topUp(
        tx,
        {
          customerId,
          amount: 150_000,
          method: 'CASH',
          reference: null,
          note: null,
          ownerId: null,
        },
        late,
      ),
    );
    expect(first.state).toBe('BLOCKED');
    expect(first.balance).toBe(150_000);
    // 200 000 more (sent twice: a lost answer) → counted once, month paid, restored.
    const requestId = randomUUID();
    const send = () =>
      ctx.db.$transaction((tx) =>
        topUp(
          tx,
          {
            customerId,
            amount: 200_000,
            method: 'CLICK',
            reference: null,
            note: null,
            ownerId: null,
            requestId,
          },
          late,
        ),
      );
    const paid = await send();
    const again = await send();
    expect(again.repeated).toBe(true);
    expect(paid.charged).toBe(1);
    expect(paid.state).toBe('OK');
    const after = await state(customerId);
    expect(after.balance).toBe(150_000);
    expect(after.billingBlockedAt).toBeNull();
    expect(after.nextChargeAt!.getTime()).toBeGreaterThan(due.getTime());
    expect((await licenseEnd(licenseId)).getTime()).toBeGreaterThan(
      late.getTime() + 20 * DAY,
    );

    // A repeated settlement never charges the same month twice.
    await ctx.db.$transaction((tx) => settleCustomer(tx, customerId, late));
    const ledger = await ctx.db.controlBalanceEntry.findMany({
      where: { customerId },
      orderBy: { createdAt: 'asc' },
    });
    expect(ledger.map((row) => row.kind)).toEqual(['TOPUP', 'TOPUP', 'CHARGE']);
    expect(new Set(ledger.map((row) => row.txId)).size).toBe(3);
    expect(ledger.at(-1)!.balanceAfter).toBe(150_000);

    // Never negative; the ledger is append-only.
    await expect(
      ctx.db.$transaction((tx) =>
        adjustBalance(
          tx,
          { customerId, amount: -200_000, note: 'Xato', ownerId: null },
          late,
        ),
      ),
    ).rejects.toMatchObject({ code: 'BALANCE_NEGATIVE' });
    await expect(
      ctx.db.$executeRaw`UPDATE control_balance_entries SET amount = 1 WHERE "customerId" = ${customerId}::uuid`,
    ).rejects.toThrow();
    await expect(
      ctx.db.$executeRaw`UPDATE control_customers SET balance = -1 WHERE id = ${customerId}::uuid`,
    ).rejects.toThrow();
  });

  it('Owner tops up through the API; lists show balance and tariff; actions are audited', async () => {
    const owner = await ownerSession();
    const { customerId } = await customerWithLicense(40);
    await api(owner)
      .put(`/control/customers/${customerId}/billing`, {
        tariffMonthly: 300_000,
      })
      .expect(200);
    const requestId = randomUUID();
    const top = await api(owner)
      .post(`/control/customers/${customerId}/topups`, {
        amount: 300_000,
        method: 'CARD',
        requestId,
      })
      .expect(201);
    expect(top.body.txId).toBe(`TOP-${requestId}`);
    expect(top.body.balance).toBe(300_000);
    await api(owner)
      .post(`/control/customers/${customerId}/topups`, {
        amount: 300_000,
        method: 'CARD',
        requestId,
      })
      .expect(201);
    const list = await api(owner).get('/control/customers').expect(200);
    const row = list.body.customers.find(
      (c: { id: string }) => c.id === customerId,
    );
    expect(row.billing).toMatchObject({
      balance: 300_000,
      tariffMonthly: 300_000,
      state: 'OK',
      monthsCovered: 1,
    });
    const card = await api(owner).get(`/control/customers/${customerId}`);
    expect(card.body.ledger).toHaveLength(1);
    await api(owner)
      .post(`/control/customers/${customerId}/balance-adjust`, {
        amount: -400_000,
        note: 'Tuzatish',
      })
      .expect(409);
    expect(
      await ctx.db.controlAuditLog.count({
        where: { customerId, action: { startsWith: 'billing.' } },
      }),
    ).toBe(2);
  });
});

describe('terminal inactivity', () => {
  it('switches off a terminal unused for 7 working days, not one of a closed restaurant', async () => {
    const tenant = await createTenant(ctx);
    const tenantId = tenant.tenant.id;
    const branchId = tenant.branch.id;
    const at = new Date();
    const old = new Date(at.getTime() - 10 * DAY);
    const device = (name: string) =>
      ctx.db.device.create({
        data: {
          tenantId,
          branchId,
          name,
          tokenHash: randomUUID(),
          registeredById: tenant.owner.id,
          lastSeenAt: old,
        },
      });
    const idle = await device('Oshxona ekrani');
    // The restaurant was closed: nothing is blocked.
    expect((await blockInactiveDevices(ctx.db, at)).blocked).toBe(0);
    // It worked 7 days without the terminal: blocked, with the reason, audited.
    for (let i = 1; i <= 7; i++)
      await ctx.db.order.create({
        data: {
          tenantId,
          branchId,
          number: i,
          type: 'TAKEAWAY',
          idempotencyKey: randomUUID(),
          businessDate: new Date(
            `${new Date(at.getTime() - i * DAY).toISOString().slice(0, 10)}T00:00:00.000Z`,
          ),
          createdAt: new Date(at.getTime() - i * DAY),
        },
      });
    const result = await blockInactiveDevices(ctx.db, at);
    expect(result.blocked).toBe(1);
    const row = await ctx.db.device.findUniqueOrThrow({
      where: { id: idle.id },
    });
    expect(row.disabledAt).not.toBeNull();
    expect(row.disabledReason).toBe('inactive_7_days');
    expect(
      await ctx.db.auditLog.count({
        where: { tenantId, action: 'device.auto_block' },
      }),
    ).toBe(1);
    // A second run changes nothing.
    expect((await blockInactiveDevices(ctx.db, at)).blocked).toBe(0);
  });
});
