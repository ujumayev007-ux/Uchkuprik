import { randomUUID } from 'node:crypto';
import JSZip from 'jszip';
import { afterAll, describe, expect, it } from 'vitest';
import type { ZSnapshot } from '../src/modules/shifts/zreport.js';
import {
  addUser,
  createTenant,
  createTestContext,
  login,
  ORIGIN,
} from './helpers.js';

// 1.20.0: closing a shift saves one immutable Z-report and prints it; the report is
// exported (Excel, PDF, Word) exactly as saved; a printer failure never loses it.

const ctx = createTestContext();
afterAll(async () => {
  await ctx.close();
});
type Agent = ReturnType<typeof ctx.agent>;
const post = (agent: Agent, path: string, body: object = {}) =>
  agent.post(`/api${path}`).set('Origin', ORIGIN).send(body);
const put = (agent: Agent, path: string, body: object = {}) =>
  agent.put(`/api${path}`).set('Origin', ORIGIN).send(body);
const get = (agent: Agent, path: string) => agent.get(`/api${path}`);
const binary = (res: { body: unknown }) => res.body as Buffer;
const parser = (
  res: NodeJS.ReadableStream & {
    setEncoding: (e: string) => void;
    on: (e: string, cb: (chunk?: Buffer) => void) => void;
  },
  done: (err: Error | null, body: Buffer) => void,
) => {
  const chunks: Buffer[] = [];
  res.on('data', (chunk) => chunks.push(chunk as Buffer));
  res.on('end', () => done(null, Buffer.concat(chunks)));
};

async function restaurant() {
  const tenant = await createTenant(ctx);
  const tenantId = tenant.tenant.id;
  const category = await ctx.db.menuCategory.create({
    data: { tenantId, name: 'Osh va Palovlar' },
  });
  const product = async (name: string, price: number, cost: number) => {
    const p = await ctx.db.product.create({
      data: { tenantId, categoryId: category.id, name },
    });
    return ctx.db.productVariant.create({
      data: { tenantId, productId: p.id, name: 'Standart', price, cost },
    });
  };
  const osh = await product('To‘y oshi', 40_000, 22_000);
  const choy = await product('Ko‘k choy', 6_000, 1_500);
  const owner = ctx.agent();
  await login(owner, tenant.slug, 'owner').expect(200);
  const order = async (items: { variantId: string; quantity: number }[]) =>
    (
      await post(owner, '/orders', {
        idempotencyKey: randomUUID(),
        type: 'TAKEAWAY',
        place: true,
        items,
      }).expect(201)
    ).body as { id: string; total: number };
  const pay = (id: string, amount: number, method = 'CASH') =>
    post(owner, `/orders/${id}/payments`, {
      idempotencyKey: randomUUID(),
      method,
      amount,
      ...(method === 'CASH' ? { tendered: amount } : {}),
    }).expect(201);
  return { tenant, tenantId, owner, osh, choy, order, pay };
}

describe('Z-report at shift close', () => {
  it('saves one complete snapshot with the application’s own figures, once', async () => {
    const r = await restaurant();
    await post(r.owner, '/shifts/open', { openingCash: 100_000 }).expect(201);
    const shift = await ctx.db.cashShift.findFirstOrThrow({
      where: { tenantId: r.tenantId, status: 'OPEN' },
    });

    // A: 2 osh + 2 choy, cash; a 5 000 refund later.
    const a = await r.order([
      { variantId: r.osh.id, quantity: 2 },
      { variantId: r.choy.id, quantity: 2 },
    ]);
    const paidA = await r.pay(a.id, a.total);
    await post(r.owner, `/orders/${a.id}/complete`).expect(200);
    // B: 1 osh with a 10 % discount, card.
    const b = await r.order([{ variantId: r.osh.id, quantity: 1 }]);
    const discounted = await post(r.owner, `/orders/${b.id}/discount`, {
      percentBp: 1000,
      reason: 'Doimiy mijoz',
    });
    expect(discounted.status).toBeLessThan(300);
    const bTotal = (
      await ctx.db.order.findUniqueOrThrow({ where: { id: b.id } })
    ).total;
    await r.pay(b.id, bTotal, 'CARD');
    await post(r.owner, `/orders/${b.id}/complete`).expect(200);
    // C: placed and cancelled.
    const c = await r.order([{ variantId: r.choy.id, quantity: 3 }]);
    await post(r.owner, `/orders/${c.id}/cancel`, {
      reason: 'Mijoz ketdi',
    }).expect(200);
    await post(r.owner, `/orders/${a.id}/refunds`, {
      paymentId: paidA.body.paymentId,
      amount: 5_000,
      reason: 'Choy sovuq edi',
    }).expect(201);
    // Cash out of the till, a cash expense and a market purchase (Bozorlik).
    await post(r.owner, '/shifts/current/movements', {
      amount: -20_000,
      reason: 'Ko‘mir uchun',
    }).expect(201);
    await post(r.owner, '/expenses', {
      category: 'Kommunal',
      amount: 10_000,
      date: new Date().toISOString().slice(0, 10),
      fromCash: true,
    }).expect(201);
    await post(r.owner, '/expenses', {
      category: 'Bozorlik',
      amount: 30_000,
      date: new Date().toISOString().slice(0, 10),
      fromCash: false,
    }).expect(201);

    const key = `close-${randomUUID()}`;
    const expectedCash = 100_000 + a.total - 5_000 - 20_000 - 10_000;
    const closed = await post(r.owner, `/shifts/${shift.id}/close`, {
      countedCash: expectedCash - 2_000,
      note: 'Kechki smena',
      idempotencyKey: key,
    }).expect(200);
    expect(closed.body).toMatchObject({
      expectedCash,
      variance: -2_000,
      number: 1,
      replayed: false,
      networkPrint: 'NONE',
    });

    // A retry after a timeout: the same answer, no second close or report.
    const retried = await post(r.owner, `/shifts/${shift.id}/close`, {
      countedCash: 1,
      idempotencyKey: key,
    }).expect(200);
    expect(retried.body).toMatchObject({
      reportId: closed.body.reportId,
      replayed: true,
      number: 1,
    });
    await post(r.owner, `/shifts/${shift.id}/close`, {
      countedCash: 1,
      idempotencyKey: `other-${randomUUID()}`,
    }).expect(409);
    expect(await ctx.db.zReport.count({ where: { shiftId: shift.id } })).toBe(
      1,
    );

    const view = await get(r.owner, `/shifts/${shift.id}/z-report`).expect(200);
    const s = view.body.report as ZSnapshot & { profitHidden: boolean };
    expect(s.number).toBe(1);
    expect(s.shiftId).toBe(shift.id);
    expect(s.business.name).toBe(r.tenant.tenant.name);
    expect(s.branch.name).toBe('Markaziy filial');
    expect(s.openedBy).toBe('Egasi');
    expect(s.closedBy).toBe('Egasi');
    expect(s.closeNote).toBe('Kechki smena');
    // Payments by method, refunds, net.
    expect(s.payments.find((p) => p.method === 'CASH')).toMatchObject({
      amount: a.total,
      count: 1,
    });
    expect(s.payments.find((p) => p.method === 'CARD')).toMatchObject({
      amount: bTotal,
      count: 1,
    });
    expect(s.totalPayments).toBe(a.total + bTotal);
    expect(s.totalRefunds).toBe(5_000);
    expect(s.refunds[0]!.reasons).toEqual(['Choy sovuq edi']);
    expect(s.netCollected).toBe(a.total + bTotal - 5_000);
    // Sales: completed orders only, discount counted once.
    expect(s.sales.orders).toBe(2);
    expect(s.sales.revenue).toBe(a.total + bTotal);
    expect(s.sales.discounts).toBe(4_000);
    expect(s.sales.discountedOrders).toBe(1);
    expect(s.cancellations.orders).toBe(1);
    expect(s.cancellations.ordersAmount).toBe(18_000);
    // Products sold.
    expect(s.products.find((p) => p.name === 'To‘y oshi')).toMatchObject({
      quantity: 3,
    });
    expect(s.products.find((p) => p.name === 'Ko‘k choy')).toMatchObject({
      quantity: 2,
      total: 12_000,
    });
    // Expenses: Bozorlik listed, not subtracted twice; cash expense in the till once.
    expect(s.expenses.total).toBe(40_000);
    expect(s.expenses.market).toBe(30_000);
    expect(s.expenses.operating).toBe(10_000);
    expect(s.expenses.fromCash).toBe(10_000);
    expect(s.cash).toMatchObject({
      opening: 100_000,
      cashPayments: a.total,
      cashRefunds: 5_000,
      movementsOut: -30_000,
      expected: expectedCash,
      counted: expectedCash - 2_000,
      variance: -2_000,
    });
    // Profit with the P&L rules: cost from the items' unit cost.
    const cost = 3 * 22_000 + 2 * 1_500;
    expect(view.body.report.profitHidden).toBe(false);
    expect(s.profit).toMatchObject({
      costOfGoods: cost,
      grossProfit: a.total + bTotal - cost,
      operatingExpenses: 10_000,
      netResult: a.total + bTotal - cost - 10_000,
    });
    // People and audit of the shift.
    expect(s.staff.map((p) => p.name)).toContain('Egasi');
    expect(s.audit.map((e) => e.action)).toEqual(
      expect.arrayContaining([
        'shift.open',
        'shift.cash_movement',
        'order.cancel',
        'order.discount',
        'payment.refund',
        'expense.create',
      ]),
    );
    const closeAudit = await ctx.db.auditLog.findFirstOrThrow({
      where: {
        tenantId: r.tenantId,
        action: 'shift.close',
        entityId: shift.id,
      },
    });
    expect(closeAudit.data).toMatchObject({
      zReportId: closed.body.reportId,
      zReportNumber: 1,
    });

    // Immutable: the database refuses changes and deletion.
    await expect(
      ctx.db.zReport.update({
        where: { id: closed.body.reportId },
        data: { number: 99 },
      }),
    ).rejects.toThrow();
    await expect(
      ctx.db.zReport.delete({ where: { id: closed.body.reportId } }),
    ).rejects.toThrow();

    // Exports are the saved snapshot: renaming the restaurant later changes nothing.
    await ctx.db.tenant.update({
      where: { id: r.tenantId },
      data: { name: 'Boshqa nom' },
    });
    const xlsx = await get(
      r.owner,
      `/shifts/${shift.id}/z-report/export?format=xlsx`,
    )
      .buffer(true)
      .parse(parser as never)
      .expect(200);
    expect(xlsx.headers['content-type']).toContain('spreadsheetml');
    expect(xlsx.headers['content-disposition']).toContain('z-hisobot-1-');
    const book = await JSZip.loadAsync(binary(xlsx));
    const strings =
      (await book.file('xl/sharedStrings.xml')?.async('string')) ?? '';
    const sheets = await Promise.all(
      Object.keys(book.files)
        .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
        .map((name) => book.file(name)!.async('string')),
    );
    const sheet = sheets.join('');
    const all = strings + sheet;
    expect(all).toContain('Z-hisobot № 1');
    expect(all).toContain(r.tenant.tenant.name);
    expect(all).not.toContain('Boshqa nom');
    expect(all).toContain('To‘y oshi');
    expect(all).toContain('Sof natija');
    expect(all).toContain(String(a.total + bTotal - cost - 10_000));
    const docx = await get(
      r.owner,
      `/shifts/${shift.id}/z-report/export?format=docx`,
    )
      .buffer(true)
      .parse(parser as never)
      .expect(200);
    expect(docx.headers['content-type']).toContain('wordprocessingml');
    const word = await (
      await JSZip.loadAsync(binary(docx))
    )
      .file('word/document.xml')!
      .async('string');
    expect(word).toContain('Z-hisobot № 1');
    expect(word).toContain(r.tenant.tenant.name);
    expect(word).toContain('Kutilgan naqd');
    const pdf = await get(
      r.owner,
      `/shifts/${shift.id}/z-report/export?format=pdf`,
    )
      .buffer(true)
      .parse(parser as never)
      .expect(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect(binary(pdf).subarray(0, 4).toString()).toBe('%PDF');
    const exports = await ctx.db.auditLog.count({
      where: { tenantId: r.tenantId, action: 'shift.zreport.export' },
    });
    expect(exports).toBe(3);
  });

  it('a printer failure keeps the report; reprint and every attempt are recorded', async () => {
    const r = await restaurant();
    await post(r.owner, '/shifts/open', { openingCash: 0 }).expect(201);
    let shift = await ctx.db.cashShift.findFirstOrThrow({
      where: { tenantId: r.tenantId, status: 'OPEN' },
    });
    const closed = await post(r.owner, `/shifts/${shift.id}/close`, {
      countedCash: 0,
      idempotencyKey: `k-${randomUUID()}`,
    }).expect(200);
    expect(closed.body.networkPrint).toBe('NONE');
    // The Kassa printer was off: the screen reports it, the report stays saved.
    await post(r.owner, `/shifts/${shift.id}/z-report/prints`, {
      kind: 'CLOSE',
      channel: 'TERMINAL',
      ok: false,
      error: 'Kassa printeri ulanmagan',
    }).expect(201);
    // Later: «Qayta chop etish» (no network printer: the screen prints, reports OK).
    const again = await post(
      r.owner,
      `/shifts/${shift.id}/z-report/reprint`,
    ).expect(200);
    expect(again.body.network).toBe('NONE');
    await post(r.owner, `/shifts/${shift.id}/z-report/prints`, {
      kind: 'REPRINT',
      channel: 'TERMINAL',
      ok: true,
    }).expect(201);
    const view = await get(r.owner, `/shifts/${shift.id}/z-report`).expect(200);
    expect(view.body.prints.map((p: { status: string }) => p.status)).toEqual([
      'FAILED',
      'OK',
    ]);
    expect(view.body.prints[0].error).toBe('Kassa printeri ulanmagan');
    const audits = await ctx.db.auditLog.findMany({
      where: {
        tenantId: r.tenantId,
        action: { in: ['shift.zreport.print', 'shift.zreport.reprint'] },
      },
      orderBy: { createdAt: 'asc' },
    });
    expect(audits.map((a) => [a.action, a.outcome])).toEqual([
      ['shift.zreport.print', 'FAILURE'],
      ['shift.zreport.reprint', 'SUCCESS'],
    ]);
    // The print log itself is append-only.
    await expect(
      ctx.db.zReportPrint.updateMany({
        where: { reportId: closed.body.reportId },
        data: { status: 'OK' },
      }),
    ).rejects.toThrow();

    // With a network printer in the «Smena hisoboti» rule the server prints it.
    const printer = await ctx.db.printer.create({
      data: {
        tenantId: r.tenantId,
        branchId: r.tenant.branch.id,
        name: 'Kassa',
        kind: 'RECEIPT',
        host: '127.0.0.1',
        port: 1,
      },
    });
    await put(r.owner, '/print-rules', {
      rules: { SHIFT_REPORT: { trigger: 'AUTO', printerId: printer.id } },
    }).expect(200);
    await post(r.owner, '/shifts/open', { openingCash: 0 }).expect(201);
    shift = await ctx.db.cashShift.findFirstOrThrow({
      where: { tenantId: r.tenantId, status: 'OPEN' },
    });
    const second = await post(r.owner, `/shifts/${shift.id}/close`, {
      countedCash: 0,
    }).expect(200);
    expect(second.body).toMatchObject({ number: 2, networkPrint: 'QUEUED' });
    const reprint = await post(
      r.owner,
      `/shifts/${shift.id}/z-report/reprint`,
    ).expect(200);
    expect(reprint.body.network).toBe('QUEUED');
    const jobs = await ctx.db.printJob.findMany({
      where: {
        tenantId: r.tenantId,
        purpose: { startsWith: `ZREPORT:${second.body.reportId}` },
      },
      orderBy: { createdAt: 'asc' },
    });
    expect(jobs.map((j) => j.purpose)).toEqual([
      `ZREPORT:${second.body.reportId}:0`,
      `ZREPORT:${second.body.reportId}:1`,
    ]);
    const text = Buffer.from(jobs[1]!.payload).toString('latin1');
    expect(text).toContain('Z-HISOBOT');
    expect(text).toContain('NUSXA');
  });

  it('permissions: the cashier sees own reports without profit; others need report rights', async () => {
    const r = await restaurant();
    const cashier = await addUser(ctx, r.tenantId, {
      username: 'kassir1',
      roleIds: [r.tenant.roleId('cashier')],
    });
    const waiter = await addUser(ctx, r.tenantId, {
      username: 'ofitsiant1',
      roleIds: [r.tenant.roleId('waiter')],
    });
    const kassa = ctx.agent();
    await login(kassa, r.tenant.slug, cashier.username).expect(200);
    await post(kassa, '/shifts/open', { openingCash: 0 }).expect(201);
    const shift = await ctx.db.cashShift.findFirstOrThrow({
      where: { tenantId: r.tenantId, status: 'OPEN', openedById: cashier.id },
    });
    await post(kassa, `/shifts/${shift.id}/close`, { countedCash: 0 }).expect(
      200,
    );
    const own = await get(kassa, `/shifts/${shift.id}/z-report`).expect(200);
    expect(own.body.report.profit).toBeNull();
    expect(own.body.report.profitHidden).toBe(true);
    const list = await get(kassa, '/z-reports').expect(200);
    expect(
      list.body.reports.map((row: { shiftId: string }) => row.shiftId),
    ).toEqual([shift.id]);
    // The owner's shift is not the cashier's.
    await post(r.owner, '/shifts/open', { openingCash: 0 }).expect(201);
    const ownerShift = await ctx.db.cashShift.findFirstOrThrow({
      where: {
        tenantId: r.tenantId,
        status: 'OPEN',
        openedById: { not: cashier.id },
      },
    });
    await post(r.owner, `/shifts/${ownerShift.id}/close`, {
      countedCash: 0,
    }).expect(200);
    await get(kassa, `/shifts/${ownerShift.id}/z-report`).expect(403);
    await post(kassa, `/shifts/${ownerShift.id}/z-report/reprint`).expect(403);
    // A waiter has no shift or report rights.
    const ofitsiant = ctx.agent();
    await login(ofitsiant, r.tenant.slug, waiter.username).expect(200);
    await get(ofitsiant, `/shifts/${shift.id}/z-report`).expect(403);
    await get(ofitsiant, '/z-reports').expect(403);
    // Another restaurant never sees it.
    const other = await restaurant();
    await get(other.owner, `/shifts/${shift.id}/z-report`).expect(404);
    // The owner filters by number.
    const byNumber = await get(r.owner, '/z-reports?number=2').expect(200);
    expect(byNumber.body.reports).toHaveLength(1);
    expect(byNumber.body.reports[0].shiftId).toBe(ownerShift.id);
  });

  it('a shift closed before 1.20.0 gets its report rebuilt once, marked as such', async () => {
    const r = await restaurant();
    const old = await ctx.db.cashShift.create({
      data: {
        tenantId: r.tenantId,
        branchId: r.tenant.branch.id,
        registerKey: `legacy-${randomUUID()}`,
        openedById: r.tenant.owner.id,
        openingCash: 50_000,
        status: 'CLOSED',
        openedAt: new Date(Date.now() - 8 * 3_600_000),
        closedAt: new Date(Date.now() - 3_600_000),
        closedById: r.tenant.owner.id,
        expectedCash: 50_000,
        countedCash: 50_000,
        variance: 0,
      },
    });
    const first = await get(r.owner, `/shifts/${old.id}/z-report`).expect(200);
    expect(first.body.reconstructed).toBe(true);
    expect(first.body.report.cash.expected).toBe(50_000);
    const second = await get(r.owner, `/shifts/${old.id}/z-report`).expect(200);
    expect(second.body.id).toBe(first.body.id);
    expect(await ctx.db.zReport.count({ where: { shiftId: old.id } })).toBe(1);
    // An open shift has no Z-report yet.
    await post(r.owner, '/shifts/open', { openingCash: 0 }).expect(201);
    const open = await ctx.db.cashShift.findFirstOrThrow({
      where: { tenantId: r.tenantId, status: 'OPEN' },
    });
    const refused = await get(r.owner, `/shifts/${open.id}/z-report`).expect(
      409,
    );
    expect(refused.body.code).toBe('SHIFT_NOT_CLOSED');
  });
});

describe('Admin balance', () => {
  it('owner and admin see it, cashier and waiter do not; unlinked servers say so', async () => {
    const r = await restaurant();
    const admin = await addUser(ctx, r.tenantId, {
      username: 'admin1',
      roleIds: [r.tenant.roleId('admin')],
    });
    const cashier = await addUser(ctx, r.tenantId, {
      username: 'kassir2',
      roleIds: [r.tenant.roleId('cashier')],
    });
    const waiter = await addUser(ctx, r.tenantId, {
      username: 'ofitsiant2',
      roleIds: [r.tenant.roleId('waiter')],
    });
    const owner = await get(r.owner, '/license/billing').expect(200);
    expect(owner.body).toMatchObject({ linked: false, billing: null });
    const a = ctx.agent();
    await login(a, r.tenant.slug, admin.username).expect(200);
    await get(a, '/license/billing').expect(200);
    for (const user of [cashier, waiter]) {
      const agent = ctx.agent();
      await login(agent, r.tenant.slug, user.username).expect(200);
      await get(agent, '/license/billing').expect(403);
      await post(agent, '/license/billing/refresh').expect(403);
    }
  });
});
