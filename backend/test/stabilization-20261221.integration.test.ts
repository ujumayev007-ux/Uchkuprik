import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { enqueueKitchenTickets } from '../src/printing/queue.js';
import {
  addUser,
  createTenant,
  createTestContext,
  login,
  ORIGIN,
} from './helpers.js';

// 2026-12-21 stabilisation: printer departments per product, safe archive/delete of
// halls, tables, categories, stock items and employees (history is never destroyed).

const ctx = createTestContext();
afterAll(() => ctx.close());
type Agent = ReturnType<typeof ctx.agent>;
const post = (agent: Agent, path: string, body: object = {}) =>
  agent.post(`/api${path}`).set('Origin', ORIGIN).send(body);
const patch = (agent: Agent, path: string, body: object = {}) =>
  agent.patch(`/api${path}`).set('Origin', ORIGIN).send(body);
const del = (agent: Agent, path: string) =>
  agent.delete(`/api${path}`).set('Origin', ORIGIN);

async function setup() {
  const tenant = await createTenant(ctx);
  const owner = ctx.agent();
  await login(owner, tenant.slug, 'owner').expect(200);
  const category = async (name: string, stationId?: string) =>
    (
      await post(owner, '/menu/categories', {
        name,
        ...(stationId ? { stationId } : {}),
      }).expect(201)
    ).body.id as string;
  const product = async (
    categoryId: string,
    name: string,
    extra: object = {},
  ) => {
    const p = await post(owner, '/menu/products', {
      categoryId,
      name,
      variants: [{ name: 'Standart', price: 10000 }],
      ...extra,
    }).expect(201);
    const variant = await ctx.db.productVariant.findFirstOrThrow({
      where: { productId: p.body.id },
    });
    return { productId: p.body.id as string, variantId: variant.id };
  };
  const audits = (action: string) =>
    ctx.db.auditLog.count({
      where: { tenantId: tenant.tenant.id, action },
    });
  return { tenant, owner, category, product, audits };
}

describe('printer departments', () => {
  it('routes BAR items to the additional printer and keeps CASHIER items off tickets', async () => {
    const s = await setup();
    const bar = (
      await post(s.owner, '/kitchen/stations', {
        name: 'Bar',
        printType: 'BAR',
      }).expect(201)
    ).body;
    const cashier = (
      await post(s.owner, '/kitchen/stations', {
        name: 'Kassa',
        printType: 'CASHIER',
      }).expect(201)
    ).body;
    const food = await s.category('Taomlar');
    const drinks = await s.category('Ichimliklar', bar.id);
    const lavash = await s.product(food, 'Lavash');
    const cola = await s.product(drinks, 'Cola');
    // The product's own department wins over its category's.
    const bread = await s.product(food, 'Non', { stationId: cashier.id });

    const routes = (await s.owner.get('/api/kitchen/print-routes').expect(200))
      .body;
    expect(routes.extra).toEqual([cola.variantId]);
    expect(routes.none).toEqual([bread.variantId]);

    const menu = (await s.owner.get('/api/menu').expect(200)).body;
    expect(
      menu.products.find((p: { id: string }) => p.id === bread.productId)
        .stationId,
    ).toBe(cashier.id);
    // Editing without stationId keeps it (older screens never wipe it).
    await patch(s.owner, `/menu/products/${bread.productId}`, {
      categoryId: food,
      name: 'Non',
      variants: [{ id: bread.variantId, name: 'Standart', price: 10000 }],
    }).expect(200);
    expect(
      (await ctx.db.product.findUniqueOrThrow({ where: { id: bread.productId } }))
        .stationId,
    ).toBe(cashier.id);

    // A printer serving every department never prints the CASHIER item.
    const printer = await ctx.db.printer.create({
      data: {
        tenantId: s.tenant.tenant.id,
        branchId: s.tenant.branch.id,
        name: 'Oshxona',
        kind: 'KITCHEN',
        host: '127.0.0.1',
        port: 9,
      },
    });
    const order = await post(s.owner, '/orders', {
      idempotencyKey: randomUUID(),
      type: 'TAKEAWAY',
      place: true,
      items: [
        { variantId: lavash.variantId, quantity: 1 },
        { variantId: bread.variantId, quantity: 2 },
      ],
    });
    expect(order.status).toBe(201);
    expect(order.body.total).toBe(30000);
    await enqueueKitchenTickets(ctx.services, order.body.id);
    const jobs = await ctx.db.printJob.findMany({
      where: { printerId: printer.id },
    });
    expect(jobs).toHaveLength(1);
    const text = Buffer.from(jobs[0]!.payload).toString('latin1');
    expect(text).toContain('Lavash');
    expect(text).not.toContain('Non');
  });
});

describe('halls and tables', () => {
  it('closes a table temporarily and deletes or deactivates halls safely', async () => {
    const s = await setup();
    const branchId = s.tenant.branch.id;
    const room = (
      await post(s.owner, '/rooms', { branchId, name: 'Zal 1' }).expect(201)
    ).body;
    const table = (
      await post(s.owner, '/tables', {
        roomId: room.id,
        name: 'S1',
        seats: 4,
      }).expect(201)
    ).body;
    const food = await s.category('Taomlar');
    const lavash = await s.product(food, 'Lavash');
    const dineIn = () =>
      post(s.owner, '/orders', {
        idempotencyKey: randomUUID(),
        type: 'DINE_IN',
        tableId: table.id,
        place: true,
        items: [{ variantId: lavash.variantId, quantity: 1 }],
      });

    await post(s.owner, `/tables/${table.id}/close`, {
      reason: 'Ta’mirlash',
    }).expect(200);
    const refused = await dineIn().expect(409);
    expect(refused.body.code).toBe('TABLE_CLOSED');
    expect(refused.body.message).toContain('yopilgan');
    await post(s.owner, `/tables/${table.id}/open`).expect(200);
    const order = await dineIn().expect(201);

    // Active order: the hall can not go.
    expect(
      (await del(s.owner, `/rooms/${room.id}`).expect(409)).body.code,
    ).toBe('ROOM_HAS_ACTIVE_ORDERS');
    await ctx.db.order.update({
      where: { id: order.body.id },
      data: { status: 'CANCELLED' },
    });
    // History: deactivated, not deleted.
    expect((await del(s.owner, `/rooms/${room.id}`).expect(200)).body).toEqual({
      ok: true,
      deactivated: true,
    });
    const kept = await ctx.db.room.findUniqueOrThrow({ where: { id: room.id } });
    expect(kept.isActive).toBe(false);

    // An empty hall is deleted.
    const empty = (
      await post(s.owner, '/rooms', { branchId, name: 'Zal 2' }).expect(201)
    ).body;
    await del(s.owner, `/rooms/${empty.id}`).expect(200);
    expect(await ctx.db.room.findUnique({ where: { id: empty.id } })).toBeNull();
    expect(await s.audits('table.close')).toBe(1);
    expect(await s.audits('room.deactivate')).toBe(1);
    expect(await s.audits('room.delete')).toBe(1);
  });
});

describe('menu categories', () => {
  it('archives a used category, deletes an unused one and reorders', async () => {
    const s = await setup();
    const used = await s.category('Taomlar');
    await s.product(used, 'Lavash');
    const unused = await s.category('Bo‘sh');
    const third = await s.category('Ichimliklar');

    expect(
      (await del(s.owner, `/menu/categories/${used}`).expect(200)).body,
    ).toEqual({ ok: true, archived: true });
    const archived = await ctx.db.menuCategory.findUniqueOrThrow({
      where: { id: used },
    });
    expect(archived.isActive).toBe(false);
    expect(archived.archivedAt).not.toBeNull();
    await del(s.owner, `/menu/categories/${unused}`).expect(200);
    expect(
      await ctx.db.menuCategory.findUnique({ where: { id: unused } }),
    ).toBeNull();

    await post(s.owner, `/menu/categories/${used}/restore`).expect(200);
    expect(
      (await ctx.db.menuCategory.findUniqueOrThrow({ where: { id: used } }))
        .isActive,
    ).toBe(true);

    await post(s.owner, '/menu/categories/reorder', {
      ids: [third, used],
    }).expect(200);
    const order = await ctx.db.menuCategory.findMany({
      where: { tenantId: s.tenant.tenant.id },
      orderBy: { sortOrder: 'asc' },
    });
    expect(order.map((c) => c.id)).toEqual([third, used]);
    expect(await s.audits('menu.category.archive')).toBe(1);
  });
});

describe('stock items', () => {
  it('deletes an unused item, archives one with history, refuses one in a recipe', async () => {
    const s = await setup();
    const item = async (name: string) =>
      (
        await post(s.owner, '/inventory/items', {
          name,
          baseUnit: 'PCS',
        }).expect(201)
      ).body.id as string;
    const fresh = await item('Yangi');
    const withHistory = await item('Pomidor');
    const inRecipe = await item('Non');
    await post(s.owner, `/inventory/items/${withHistory}/receipt`, {
      quantity: 5,
      unitPrice: 1000,
    }).expect(201);
    const food = await s.category('Taomlar');
    const lavash = await s.product(food, 'Lavash');
    await s.owner
      .put(`/api/recipes/${lavash.variantId}`)
      .set('Origin', ORIGIN)
      .send({ lines: [{ stockItemId: inRecipe, quantity: 1 }] })
      .expect(200);

    expect(
      (await del(s.owner, `/inventory/items/${fresh}`).expect(200)).body,
    ).toEqual({ ok: true, archived: false });
    expect(
      (await del(s.owner, `/inventory/items/${withHistory}`).expect(200)).body,
    ).toEqual({ ok: true, archived: true });
    expect(
      (await del(s.owner, `/inventory/items/${inRecipe}`).expect(409)).body.code,
    ).toBe('STOCK_ITEM_IN_USE');

    // Archived items leave the list unless asked for.
    const list = (await s.owner.get('/api/inventory/items').expect(200)).body
      .items as { id: string }[];
    expect(list.map((i) => i.id)).not.toContain(withHistory);
    const all = (
      await s.owner.get('/api/inventory/items?archived=1').expect(200)
    ).body.items as { id: string }[];
    expect(all.map((i) => i.id)).toContain(withHistory);

    await post(s.owner, `/inventory/items/${inRecipe}/status`, {
      action: 'deactivate',
    }).expect(200);
    expect(
      (await ctx.db.stockItem.findUniqueOrThrow({ where: { id: inRecipe } }))
        .isActive,
    ).toBe(false);
    expect(await s.audits('inventory.item.archive')).toBe(1);
    expect(await s.audits('inventory.item.delete')).toBe(1);
  });
});

describe('employees', () => {
  it('deletes an employee softly: sessions end, history and audit stay', async () => {
    const s = await setup();
    const cashier = await addUser(ctx, s.tenant.tenant.id, {
      username: 'kassir1',
      roleIds: [s.tenant.roleId('cashier')],
    });
    const agent = ctx.agent();
    await login(agent, s.tenant.slug, 'kassir1').expect(200);
    await agent.get('/api/auth/me').expect(200);

    const self = s.tenant.owner.id;
    expect(
      (await del(s.owner, `/users/${self}`).expect(403)).body.code,
    ).toBe('CANNOT_DELETE_SELF');

    const gone = await del(s.owner, `/users/${cashier.id}`);
    expect(gone.status).toBe(200);
    const row = await ctx.db.user.findUniqueOrThrow({
      where: { id: cashier.id },
    });
    expect(row.deletedAt).not.toBeNull();
    expect(row.status).toBe('DISABLED');
    expect(row.pinHash).toBeNull();
    await agent.get('/api/auth/me').expect(401);
    const users = (await s.owner.get('/api/users').expect(200)).body.users as {
      id: string;
    }[];
    expect(users.map((u) => u.id)).not.toContain(cashier.id);
    // The login name is free for a new employee.
    await addUser(ctx, s.tenant.tenant.id, {
      username: 'kassir1',
      roleIds: [s.tenant.roleId('cashier')],
    });
    expect(await s.audits('user.delete')).toBe(1);
  });
});

describe('audit log', () => {
  it('filters by module, role and period and exports Excel, PDF and Word', async () => {
    const s = await setup();
    const cat = await s.category('Ichimliklar');
    await patch(s.owner, `/menu/categories/${cat}`, { name: 'Salqin ichimliklar' });
    const cashier = await addUser(ctx, s.tenant.tenant.id, {
      username: 'kassir2',
      roleIds: [s.tenant.roleId('cashier')],
    });
    const agent = ctx.agent();
    await login(agent, s.tenant.slug, 'kassir2').expect(200);
    // A cashier may not read the audit journal.
    await agent.get('/api/audit-logs').expect(403);

    const menu = (
      await s.owner.get('/api/audit-logs?action=menu.').expect(200)
    ).body.entries as { action: string; module: string; roles: string }[];
    expect(menu.length).toBeGreaterThan(0);
    expect(menu.every((e) => e.action.startsWith('menu.'))).toBe(true);
    expect(menu.every((e) => e.module === 'menu')).toBe(true);

    const byCashier = (
      await s.owner.get('/api/audit-logs?role=cashier').expect(200)
    ).body.entries as { actorUserId: string }[];
    expect(byCashier.length).toBeGreaterThan(0);
    expect(byCashier.every((e) => e.actorUserId === cashier.id)).toBe(true);

    const future = new Date(Date.now() + 86_400_000).toISOString();
    const none = await s.owner
      .get(`/api/audit-logs?from=${encodeURIComponent(future)}`)
      .expect(200);
    expect(none.body.entries).toHaveLength(0);

    for (const format of ['xlsx', 'pdf', 'docx'] as const) {
      const file = await s.owner
        .get(`/api/audit-logs/export?format=${format}&action=menu.`)
        .buffer(true)
        .parse((res, done) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => done(null, Buffer.concat(chunks)));
        })
        .expect(200);
      expect(file.headers['content-disposition']).toContain(`.${format}`);
      const body = file.body as Buffer;
      expect(body.length).toBeGreaterThan(500);
      expect(body.subarray(0, 4).toString('latin1')).toBe(
        format === 'pdf' ? '%PDF' : 'PK\u0003\u0004',
      );
    }
    expect(await s.audits('audit.export')).toBe(3);
    await agent.get('/api/audit-logs/export?format=pdf').expect(403);
  });

  it('gives audit rows a global uid so they replicate', async () => {
    const s = await setup();
    await s.category('Uid');
    const rows = await ctx.db.auditLog.findMany({
      where: { tenantId: s.tenant.tenant.id },
      select: { uid: true },
    });
    expect(rows.length).toBeGreaterThan(0);
    expect(new Set(rows.map((r) => r.uid)).size).toBe(rows.length);
  });
});

describe('finance', () => {
  it('real net profit does not count market purchases twice; cash flow shows them', async () => {
    const s = await setup();
    const today = new Date(Date.now() + 5 * 3_600_000).toISOString().slice(0, 10);
    const branch = await ctx.db.branch.findFirstOrThrow({
      where: { tenantId: s.tenant.tenant.id },
    });
    await ctx.db.expense.create({
      data: {
        tenantId: s.tenant.tenant.id,
        branchId: branch.id,
        category: 'Bozorlik',
        amount: 50000,
        date: new Date(`${today}T00:00:00.000Z`),
        createdById: s.tenant.owner.id,
      },
    });
    await post(s.owner, '/expenses', {
      category: 'Ijara',
      amount: 10000,
      date: today,
    }).expect(201);
    const report = await s.owner
      .get(`/api/reports/pnl?from=${today}&to=${today}`)
      .expect(200);
    expect(report.body).toMatchObject({
      revenue: 0,
      cogs: 0,
      marketPurchases: 50000,
      operatingExpenses: 10000,
      netProfit: -10000,
      cashResult: -60000,
      stockBuildUp: 50000,
    });
    const csv = await s.owner
      .get(`/api/reports/pnl.csv?from=${today}&to=${today}`)
      .expect(200);
    expect(csv.text).toContain('Pul oqimi natijasi');
  });
});
