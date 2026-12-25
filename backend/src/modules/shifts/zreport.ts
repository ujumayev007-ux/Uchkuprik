import type { Prisma } from '../../generated/prisma/client.js';
import type { Db, Tx } from '../../db.js';
import type { AuthContext } from '../auth/session.js';
import type { Column, ReportDoc, SectionDoc } from '../reports/document.js';

/**
 * Z-report (1.20.0): the final picture of a closed shift, saved once as an immutable
 * snapshot when the shift closes. Every figure comes from the stored records with the
 * application's own rules, so nothing is counted twice:
 *
 * - Payments and refunds: the rows recorded on this shift (the register).
 * - Sales, discounts, products and cost: COMPLETED orders whose last payment was taken
 *   on this shift. An order paid over two shifts belongs to the shift that finished it.
 * - Gross profit = sales − cost of goods (recipe stock usage at average cost, else the
 *   item's unit cost), as in Moliya → Foyda va zarar.
 * - Net result = gross profit − running expenses. Market purchases (Bozorlik) put goods
 *   into stock and reach profit through the cost of goods, so they are listed but not
 *   subtracted again (the same rule as the P&L). Wages are not part of a shift.
 * - Expected cash = opening cash + cash payments − cash refunds + cash movements (cash
 *   expenses and Bozorlik paid from the till are such movements).
 * - Cancellations, expenses, stock movements: the branch during the shift's time.
 *
 * Values the system does not track are null and printed as «Ma’lumot yo‘q», never 0.
 */
export const Z_REPORT_VERSION = 1;

export type ZSnapshot = {
  version: number;
  number: number;
  shiftId: string;
  reconstructed: boolean;
  generatedAt: string;
  business: { name: string; legalName: string | null; taxId: string | null };
  branch: {
    id: string;
    name: string;
    address: string | null;
    timezone: string;
  };
  openedAt: string;
  closedAt: string | null;
  openedBy: string | null;
  closedBy: string | null;
  staff: { name: string; roles: string[]; tasks: string[] }[];
  cash: {
    opening: number;
    cashPayments: number;
    cashRefunds: number;
    movementsIn: number;
    movementsOut: number;
    expected: number;
    counted: number | null;
    variance: number | null;
  };
  payments: { method: string; amount: number; count: number }[];
  totalPayments: number;
  refunds: {
    method: string;
    amount: number;
    count: number;
    reasons: string[];
  }[];
  totalRefunds: number;
  netCollected: number;
  sales: {
    orders: number;
    revenue: number;
    subtotal: number;
    discounts: number;
    discountedOrders: number;
    serviceCharges: number;
    deliveryFees: number;
    averageCheck: number | null;
    // Paid on this shift but not completed yet (their payments are in the totals).
    openPaidOrders: number;
  };
  cancellations: {
    orders: number;
    ordersAmount: number;
    items: number;
    itemsAmount: number;
  };
  products: {
    name: string;
    variant: string;
    quantity: number;
    total: number;
  }[];
  expenses: {
    rows: {
      at: string;
      category: string;
      amount: number;
      fromCash: boolean;
      recipient: string | null;
      note: string | null;
    }[];
    total: number;
    market: number;
    operating: number;
    fromCash: number;
  };
  profit: {
    costOfGoods: number;
    grossProfit: number;
    operatingExpenses: number;
    netResult: number;
    marginBp: number | null;
  };
  movements: {
    at: string;
    amount: number;
    reason: string;
    by: string | null;
  }[];
  stock: {
    item: string;
    unit: string;
    type: string;
    quantity: number;
    moves: number;
  }[];
  closeNote: string | null;
  audit: {
    at: string;
    action: string;
    actor: string | null;
    detail: string | null;
  }[];
};

const AUDIT_ACTIONS = [
  'shift.open',
  'shift.cash_movement',
  'shift.close',
  'order.cancel',
  'order.item.cancel',
  'order.discount',
  'payment.refund',
  'expense.create',
  'expense.delete',
  'purchase.market',
  'inventory.receipt',
  'inventory.stocktake',
];

const num = (value: unknown) => Number(value ?? 0);

/** Builds the snapshot from the stored records (inside the closing transaction). */
export async function buildZSnapshot(
  db: Db | Tx,
  shiftId: string,
  options: { number: number; now: Date; reconstructed?: boolean },
): Promise<ZSnapshot> {
  const shift = await db.cashShift.findUniqueOrThrow({
    where: { id: shiftId },
  });
  const tenantId = shift.tenantId;
  const windowEnd = shift.closedAt ?? options.now;
  const window = { gte: shift.openedAt, lte: windowEnd };
  const [tenant, branch] = await Promise.all([
    db.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      include: { profile: true },
    }),
    db.branch.findUniqueOrThrow({ where: { id: shift.branchId } }),
  ]);

  // Orders finished on this shift: completed, last payment taken here.
  const attributed = await db.$queryRaw<{ id: string }[]>`
    SELECT o.id FROM orders o
    WHERE o."tenantId" = ${tenantId}::uuid AND o.status = 'COMPLETED'
      AND EXISTS (SELECT 1 FROM payments p WHERE p."orderId" = o.id AND p."shiftId" = ${shiftId}::uuid)
      AND (SELECT p."shiftId" FROM payments p WHERE p."orderId" = o.id
           ORDER BY p."createdAt" DESC, p.id DESC LIMIT 1) = ${shiftId}::uuid`;
  const orderIds = attributed.map((row) => row.id);
  const openPaid = await db.$queryRaw<{ n: bigint }[]>`
    SELECT COUNT(DISTINCT p."orderId")::bigint AS n FROM payments p JOIN orders o ON o.id = p."orderId"
    WHERE p."shiftId" = ${shiftId}::uuid AND o.status <> 'COMPLETED'`;

  const [
    payments,
    refunds,
    refundRows,
    movements,
    sales,
    discounted,
    items,
    cancelledItems,
    cancelledOrders,
    expenses,
    stock,
    audits,
  ] = await Promise.all([
    db.payment.groupBy({
      by: ['method'],
      where: { shiftId },
      _sum: { amount: true },
      _count: true,
    }),
    db.refund.groupBy({
      by: ['method'],
      where: { shiftId },
      _sum: { amount: true },
      _count: true,
    }),
    db.refund.findMany({
      where: { shiftId },
      select: { method: true, reason: true },
      orderBy: { createdAt: 'asc' },
      take: 200,
    }),
    db.cashMovement.findMany({
      where: { shiftId },
      orderBy: { createdAt: 'asc' },
    }),
    db.order.aggregate({
      where: { id: { in: orderIds } },
      _count: true,
      _sum: {
        total: true,
        subtotal: true,
        discountTotal: true,
        serviceCharge: true,
        deliveryFee: true,
      },
    }),
    db.order.count({
      where: { id: { in: orderIds }, discountTotal: { gt: 0 } },
    }),
    db.orderItem.groupBy({
      by: ['productName', 'variantName'],
      where: { orderId: { in: orderIds }, status: 'ACTIVE' },
      _sum: { quantity: true, lineTotal: true },
      orderBy: { _sum: { lineTotal: 'desc' } },
      take: 1000,
    }),
    db.orderItem.aggregate({
      where: { orderId: { in: orderIds }, status: 'CANCELLED' },
      _count: true,
      _sum: { lineTotal: true },
    }),
    db.order.aggregate({
      where: {
        tenantId,
        branchId: shift.branchId,
        status: 'CANCELLED',
        cancelledAt: window,
      },
      _count: true,
      _sum: { total: true },
    }),
    db.expense.findMany({
      where: {
        tenantId,
        branchId: shift.branchId,
        approvalStatus: 'APPROVED',
        createdAt: window,
      },
      orderBy: { createdAt: 'asc' },
      take: 500,
    }),
    db.$queryRaw<
      {
        item: string;
        unit: string;
        type: string;
        quantity: string;
        moves: bigint;
      }[]
    >`
      SELECT s.name AS item, s."baseUnit"::text AS unit, m.type::text AS type,
             SUM(m.quantity)::text AS quantity, COUNT(*)::bigint AS moves
      FROM stock_movements m
      JOIN warehouses w ON w.id = m."warehouseId"
      JOIN stock_items s ON s.id = m."stockItemId"
      WHERE m."tenantId" = ${tenantId}::uuid AND w."branchId" = ${shift.branchId}::uuid
        AND m."createdAt" >= ${shift.openedAt} AND m."createdAt" <= ${windowEnd}
      GROUP BY s.name, s."baseUnit", m.type
      ORDER BY s.name, m.type
      LIMIT 500`,
    db.auditLog.findMany({
      where: {
        tenantId,
        action: { in: AUDIT_ACTIONS },
        OR: [
          // The shift's own records (open, cash movements) whatever their timestamp.
          { entityType: 'shift', entityId: shiftId },
          {
            createdAt: window,
            OR: [
              { branchId: shift.branchId },
              ...(orderIds.length ? [{ entityId: { in: orderIds } }] : []),
            ],
          },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: 300,
    }),
  ]);

  // Cost of goods: recipe usage of these orders, else the item's unit cost.
  let costOfGoods = 0;
  if (orderIds.length) {
    const [recipes, manual] = await Promise.all([
      db.$queryRaw<{ cost: number | null }[]>`
        SELECT COALESCE(SUM(-m.quantity * m."unitCost"), 0)::float AS cost
        FROM stock_movements m
        WHERE m."tenantId" = ${tenantId}::uuid AND m.type = 'SALE'
          AND m."referenceType" = 'order' AND m."referenceId" = ANY(${orderIds}::text[])`,
      db.$queryRaw<{ cost: bigint | null }[]>`
        SELECT COALESCE(SUM(COALESCE(i."unitCost", 0) * i.quantity), 0)::bigint AS cost
        FROM order_items i
        WHERE i."orderId" = ANY(${orderIds}::uuid[]) AND i.status = 'ACTIVE'
          AND NOT EXISTS (SELECT 1 FROM recipe_lines r WHERE r."variantId" = i."variantId")`,
    ]);
    costOfGoods = Math.round(num(recipes[0]?.cost) + num(manual[0]?.cost));
  }

  // People of the shift: cashier, who closed, who took payments, who took the orders.
  const payers = await db.payment.findMany({
    where: { shiftId },
    distinct: ['createdById'],
    select: { createdById: true },
  });
  const takers = orderIds.length
    ? await db.order.findMany({
        where: { id: { in: orderIds } },
        distinct: ['createdById'],
        select: { createdById: true },
      })
    : [];
  const actorIds = new Set<string>();
  const tasks = new Map<string, Set<string>>();
  const task = (id: string | null | undefined, name: string) => {
    if (!id) return;
    actorIds.add(id);
    if (!tasks.has(id)) tasks.set(id, new Set());
    tasks.get(id)!.add(name);
  };
  task(shift.openedById, 'Smenani ochdi');
  task(shift.closedById, 'Smenani yopdi');
  for (const row of payers) task(row.createdById, 'To‘lov qabul qildi');
  for (const row of takers) task(row.createdById, 'Buyurtma oldi');
  for (const row of audits) if (row.actorUserId) actorIds.add(row.actorUserId);
  for (const row of movements) actorIds.add(row.createdById);
  const people = await db.user.findMany({
    where: { tenantId, id: { in: [...actorIds] } },
    select: {
      id: true,
      displayName: true,
      roles: { select: { role: { select: { name: true } } } },
    },
  });
  const nameOf = (id: string | null | undefined) =>
    id ? (people.find((user) => user.id === id)?.displayName ?? null) : null;

  const sum = (rows: { _sum: { amount: number | null } }[]) =>
    rows.reduce((total, row) => total + (row._sum.amount ?? 0), 0);
  const byMethod = (
    rows: { method: string; _sum: { amount: number | null } }[],
    method: string,
  ) => rows.find((row) => row.method === method)?._sum.amount ?? 0;
  const totalPayments = sum(payments);
  const totalRefunds = sum(refunds);
  const movementsIn = movements
    .filter((row) => row.amount > 0)
    .reduce((total, row) => total + row.amount, 0);
  const movementsOut = movements
    .filter((row) => row.amount < 0)
    .reduce((total, row) => total + row.amount, 0);
  const expectedNow =
    shift.openingCash +
    byMethod(payments, 'CASH') -
    byMethod(refunds, 'CASH') +
    movementsIn +
    movementsOut;
  const revenue = sales._sum.total ?? 0;
  const market = expenses
    .filter((row) => row.category === 'Bozorlik')
    .reduce((total, row) => total + row.amount, 0);
  const expenseTotal = expenses.reduce((total, row) => total + row.amount, 0);
  const operating = expenseTotal - market;
  const grossProfit = revenue - costOfGoods;
  const netSales = revenue - (sales._sum.serviceCharge ?? 0);

  return {
    version: Z_REPORT_VERSION,
    number: options.number,
    shiftId,
    reconstructed: !!options.reconstructed,
    generatedAt: options.now.toISOString(),
    business: {
      name: tenant.name,
      legalName: tenant.profile?.legalName ?? null,
      taxId: tenant.profile?.taxId ?? null,
    },
    branch: {
      id: branch.id,
      name: branch.name,
      address: branch.address,
      timezone: branch.timezone,
    },
    openedAt: shift.openedAt.toISOString(),
    closedAt: shift.closedAt?.toISOString() ?? null,
    openedBy: nameOf(shift.openedById),
    closedBy: nameOf(shift.closedById),
    staff: [...tasks.entries()].map(([id, done]) => {
      const user = people.find((row) => row.id === id);
      return {
        name: user?.displayName ?? '—',
        roles: user?.roles.map((row) => row.role.name) ?? [],
        tasks: [...done],
      };
    }),
    cash: {
      opening: shift.openingCash,
      cashPayments: byMethod(payments, 'CASH'),
      cashRefunds: byMethod(refunds, 'CASH'),
      movementsIn,
      movementsOut,
      // The figure saved when the shift closed wins (it is what the cashier saw).
      expected: shift.expectedCash ?? expectedNow,
      counted: shift.countedCash,
      variance: shift.variance,
    },
    payments: payments
      .map((row) => ({
        method: row.method,
        amount: row._sum.amount ?? 0,
        count: row._count,
      }))
      .sort((a, b) => b.amount - a.amount),
    totalPayments,
    refunds: refunds.map((row) => ({
      method: row.method,
      amount: row._sum.amount ?? 0,
      count: row._count,
      reasons: refundRows
        .filter((refund) => refund.method === row.method)
        .map((refund) => refund.reason)
        .slice(0, 20),
    })),
    totalRefunds,
    netCollected: totalPayments - totalRefunds,
    sales: {
      orders: sales._count,
      revenue,
      subtotal: sales._sum.subtotal ?? 0,
      discounts: sales._sum.discountTotal ?? 0,
      discountedOrders: discounted,
      serviceCharges: sales._sum.serviceCharge ?? 0,
      deliveryFees: sales._sum.deliveryFee ?? 0,
      averageCheck:
        sales._count > 0 ? Math.round(revenue / sales._count) : null,
      openPaidOrders: Number(openPaid[0]?.n ?? 0),
    },
    cancellations: {
      orders: cancelledOrders._count,
      ordersAmount: cancelledOrders._sum.total ?? 0,
      items: cancelledItems._count,
      itemsAmount: cancelledItems._sum.lineTotal ?? 0,
    },
    products: items.map((row) => ({
      name: row.productName,
      variant: row.variantName,
      quantity: row._sum.quantity ?? 0,
      total: row._sum.lineTotal ?? 0,
    })),
    expenses: {
      rows: expenses.map((row) => ({
        at: row.createdAt.toISOString(),
        category: row.category,
        amount: row.amount,
        fromCash: row.fromCash,
        recipient: row.recipient,
        note: row.note,
      })),
      total: expenseTotal,
      market,
      operating,
      fromCash: expenses
        .filter((row) => row.fromCash)
        .reduce((total, row) => total + row.amount, 0),
    },
    profit: {
      costOfGoods,
      grossProfit,
      operatingExpenses: operating,
      netResult: grossProfit - operating,
      marginBp:
        netSales > 0
          ? Math.round(((netSales - costOfGoods) * 10_000) / netSales)
          : null,
    },
    movements: movements.map((row) => ({
      at: row.createdAt.toISOString(),
      amount: row.amount,
      reason: row.reason,
      by: nameOf(row.createdById),
    })),
    stock: stock.map((row) => ({
      item: row.item,
      unit: row.unit,
      type: row.type,
      quantity: Number(row.quantity),
      moves: Number(row.moves),
    })),
    closeNote: shift.closeNote,
    audit: audits.map((row) => ({
      at: row.createdAt.toISOString(),
      action: row.action,
      actor: nameOf(row.actorUserId),
      detail: auditDetail(row.action, row.data),
    })),
  };
}

/** A short Uzbek line of what an audit record changed (never secrets: data is ours). */
function auditDetail(
  action: string,
  data: Prisma.JsonValue | null,
): string | null {
  const value = (data ?? {}) as Record<string, unknown>;
  const money = (key: string) =>
    typeof value[key] === 'number'
      ? `${groupMoney(value[key] as number)} so‘m`
      : null;
  switch (action) {
    case 'shift.open':
      return money('openingCash');
    case 'shift.close':
      return (
        [money('countedCash'), money('variance')].filter(Boolean).join(' · ') ||
        null
      );
    case 'shift.cash_movement':
      return (
        [
          money('amount'),
          typeof value.reason === 'string' ? value.reason : null,
        ]
          .filter(Boolean)
          .join(' · ') || null
      );
    case 'expense.create':
      return (
        [
          typeof value.category === 'string' ? value.category : null,
          money('amount'),
        ]
          .filter(Boolean)
          .join(' · ') || null
      );
    case 'purchase.market':
      return money('total');
    case 'payment.refund':
      return money('amount');
    default:
      return typeof value.reason === 'string'
        ? value.reason.slice(0, 120)
        : null;
  }
}

// U+2212 minus: a text starting with '-' would be escaped in spreadsheets.
const groupMoney = (value: number) =>
  `${value < 0 ? '−' : ''}${String(Math.abs(Math.round(value))).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')}`;

/** Next running number of the branch (call under the branch's advisory lock). */
export async function nextZNumber(tx: Tx, branchId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`zreport:${branchId}`}))`;
  const last = await tx.zReport.aggregate({
    where: { branchId },
    _max: { number: true },
  });
  return (last._max.number ?? 0) + 1;
}

/**
 * The saved snapshot of a closed shift. Shifts closed before 1.20.0 get theirs now,
 * rebuilt once from the stored records and marked as such.
 */
export async function ensureZReport(db: Db, shiftId: string, now: Date) {
  const existing = await db.zReport.findFirst({ where: { shiftId } });
  if (existing) return existing;
  return db.$transaction(async (tx) => {
    const again = await tx.zReport.findFirst({ where: { shiftId } });
    if (again) return again;
    const shift = await tx.cashShift.findUniqueOrThrow({
      where: { id: shiftId },
    });
    const number = await nextZNumber(tx, shift.branchId);
    const data = await buildZSnapshot(tx, shiftId, {
      number,
      now,
      reconstructed: true,
    });
    return tx.zReport.create({
      data: {
        tenantId: shift.tenantId,
        branchId: shift.branchId,
        shiftId,
        number,
        data: data as unknown as Prisma.InputJsonValue,
        reconstructed: true,
        createdById: null,
      },
    });
  });
}

/** What this viewer may see of a snapshot: cost and profit are restricted finance data. */
export function canSeeProfit(auth: AuthContext) {
  return (
    auth.permissions.has('finance.view') &&
    auth.financial.margin &&
    auth.reportFields.margin
  );
}

export function viewSnapshot(snapshot: ZSnapshot, auth: AuthContext) {
  if (canSeeProfit(auth)) return { ...snapshot, profitHidden: false };
  return { ...snapshot, profit: null, profitHidden: true };
}

// ------------------------------------------------------------- documents

export const methodLabels: Record<string, string> = {
  CASH: 'Naqd',
  CARD: 'Karta',
  CLICK: 'Click',
  PAYME: 'Payme',
  UZUM: 'Uzum',
  QR: 'QR (Paynet)',
  LOYALTY: 'Sodiqlik ballari',
  CREDIT: 'Qarzga (nasiya / xona hisobi)',
  OTHER: 'Boshqa',
};

export const stockTypeLabels: Record<string, string> = {
  RECEIPT: 'Kirim',
  SALE: 'Sotuv (retsept)',
  WASTE: 'Isrof',
  ADJUSTMENT: 'Tuzatish',
  STOCKTAKE: 'Inventarizatsiya',
  TRANSFER_IN: 'Ko‘chirish (kirdi)',
  TRANSFER_OUT: 'Ko‘chirish (chiqdi)',
  RETURN: 'Qaytarish',
  SUPPLIER_RETURN: 'Yetkazuvchiga qaytarish',
};

export const auditLabels: Record<string, string> = {
  'shift.open': 'Smena ochildi',
  'shift.cash_movement': 'Kassa kirim/chiqimi',
  'shift.close': 'Smena yopildi',
  'order.cancel': 'Buyurtma bekor qilindi',
  'order.item.cancel': 'Taom bekor qilindi',
  'order.discount': 'Chegirma berildi',
  'payment.refund': 'Pul qaytarildi',
  'expense.create': 'Xarajat yozildi',
  'expense.delete': 'Xarajat o‘chirildi',
  'purchase.market': 'Bozorlik',
  'inventory.receipt': 'Omborga kirim',
  'inventory.stocktake': 'Inventarizatsiya',
};

const unitLabels: Record<string, string> = { G: 'g', ML: 'ml', PCS: 'dona' };
export const NA = 'Ma’lumot yo‘q';

/** "2026-12-25 14:05" in the branch's own timezone. */
export function zTime(value: string | null, timezone: string): string {
  if (!value) return '—';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(value));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

const c = (
  key: string,
  label: string,
  kind: Column['kind'] = 'text',
  fixed = false,
): Column => ({
  key,
  label,
  kind,
  align: kind === 'text' || kind === 'time' ? 'left' : 'right',
  ...(fixed ? { fixed } : {}),
});

/**
 * One document for Excel, PDF and Word: exactly the saved snapshot, in Uzbek, with
 * money in so‘m. Restricted figures (cost, profit) only when the viewer may see them.
 */
export function zReportDoc(
  snapshot: ZSnapshot,
  options: { showProfit: boolean; generatedAt: Date; filters?: string[] },
): ReportDoc {
  const tz = snapshot.branch.timezone;
  const money = (value: number | null) =>
    value === null ? NA : { value, kind: 'money' as const };
  const sections: SectionDoc[] = [];
  const key = 'summary' as SectionDoc['key'];
  const pairCols = [
    c('name', 'Ko‘rsatkich', 'text', true),
    c('value', 'Qiymat'),
  ];
  const pair = (
    name: string,
    value: string | number | null | { value: number; kind: 'money' | 'int' },
  ) => ({
    name,
    value: value === null ? NA : value,
  });
  sections.push({
    key,
    title: 'Smena',
    columns: pairCols,
    rows: [
      pair('Z-hisobot raqami', `№ ${snapshot.number}`),
      pair('Smena ID', snapshot.shiftId),
      pair('Restoran', snapshot.business.name),
      pair('Filial', snapshot.branch.name),
      pair('Ochilgan vaqt', zTime(snapshot.openedAt, tz)),
      pair('Yopilgan vaqt', zTime(snapshot.closedAt, tz)),
      pair('Kassir (ochgan)', snapshot.openedBy),
      pair('Yopgan', snapshot.closedBy),
      pair('Izoh', snapshot.closeNote ?? '—'),
    ],
  });
  sections.push({
    key,
    title: 'Kassa (naqd pul)',
    columns: pairCols,
    rows: [
      pair('Boshlang‘ich naqd', money(snapshot.cash.opening)),
      pair('Naqd to‘lovlar', money(snapshot.cash.cashPayments)),
      pair('Naqd qaytarishlar', money(-snapshot.cash.cashRefunds)),
      pair('Kassaga kirim', money(snapshot.cash.movementsIn)),
      pair(
        'Kassadan chiqim (xarajat, bozorlik)',
        money(snapshot.cash.movementsOut),
      ),
      pair('Kutilgan naqd', money(snapshot.cash.expected)),
      pair('Sanalgan naqd', money(snapshot.cash.counted)),
      pair('Farq', money(snapshot.cash.variance)),
    ],
  });
  sections.push({
    key,
    title: 'Savdo',
    columns: pairCols,
    rows: [
      pair('Yakunlangan buyurtmalar', {
        value: snapshot.sales.orders,
        kind: 'int',
      }),
      pair('Jami savdo', money(snapshot.sales.revenue)),
      pair('Chegirmagacha summa', money(snapshot.sales.subtotal)),
      pair('Chegirmalar', money(snapshot.sales.discounts)),
      pair('Chegirmali buyurtmalar', {
        value: snapshot.sales.discountedOrders,
        kind: 'int',
      }),
      pair('Xizmat haqi', money(snapshot.sales.serviceCharges)),
      pair('Yetkazib berish haqi', money(snapshot.sales.deliveryFees)),
      pair(
        'O‘rtacha chek',
        snapshot.sales.averageCheck === null
          ? NA
          : money(snapshot.sales.averageCheck),
      ),
      pair('To‘langan, hali yakunlanmagan buyurtmalar', {
        value: snapshot.sales.openPaidOrders,
        kind: 'int',
      }),
      pair('Bekor qilingan buyurtmalar (filial, smena vaqtida)', {
        value: snapshot.cancellations.orders,
        kind: 'int',
      }),
      pair(
        'Bekor qilingan buyurtmalar summasi',
        money(snapshot.cancellations.ordersAmount),
      ),
      pair('Bekor qilingan taomlar (shu smena buyurtmalarida)', {
        value: snapshot.cancellations.items,
        kind: 'int',
      }),
      pair(
        'Bekor qilingan taomlar summasi',
        money(snapshot.cancellations.itemsAmount),
      ),
    ],
  });
  sections.push({
    key: 'payments' as SectionDoc['key'],
    title: 'To‘lov turlari',
    columns: [
      c('method', 'To‘lov turi', 'text', true),
      c('count', 'Soni', 'int'),
      c('amount', 'Summa', 'money'),
    ],
    rows: snapshot.payments.map((row) => ({
      method: methodLabels[row.method] ?? row.method,
      count: row.count,
      amount: row.amount,
    })),
    totals: {
      method: 'Jami',
      count: snapshot.payments.reduce((a, r) => a + r.count, 0),
      amount: snapshot.totalPayments,
    },
    ...(snapshot.payments.length
      ? {}
      : { note: 'Bu smenada to‘lov bo‘lmagan.' }),
  });
  sections.push({
    key: 'payments' as SectionDoc['key'],
    title: 'Qaytarishlar',
    columns: [
      c('method', 'To‘lov turi', 'text', true),
      c('count', 'Soni', 'int'),
      c('amount', 'Summa', 'money'),
      c('reasons', 'Sabablar'),
    ],
    rows: snapshot.refunds.map((row) => ({
      method: methodLabels[row.method] ?? row.method,
      count: row.count,
      amount: row.amount,
      reasons: row.reasons.join('; ') || '—',
    })),
    totals: {
      method: 'Jami',
      count: snapshot.refunds.reduce((a, r) => a + r.count, 0),
      amount: snapshot.totalRefunds,
      reasons: '',
    },
    ...(snapshot.refunds.length ? {} : { note: 'Qaytarish bo‘lmagan.' }),
  });
  sections.push({
    key: 'products' as SectionDoc['key'],
    title: 'Sotilgan taomlar',
    columns: [
      c('name', 'Taom', 'text', true),
      c('variant', 'O‘lcham'),
      c('quantity', 'Soni', 'int'),
      c('total', 'Summa', 'money'),
    ],
    rows: snapshot.products.map((row) => ({ ...row })),
    totals: {
      name: 'Jami',
      variant: '',
      quantity: snapshot.products.reduce((a, r) => a + r.quantity, 0),
      total: snapshot.products.reduce((a, r) => a + r.total, 0),
    },
    ...(snapshot.products.length
      ? {}
      : { note: 'Yakunlangan buyurtma bo‘lmagan.' }),
  });
  sections.push({
    key,
    title: 'Xarajatlar va bozorlik (filial, smena vaqtida)',
    columns: [
      c('at', 'Vaqt', 'time', true),
      c('category', 'Turi'),
      c('recipient', 'Kimga'),
      c('fromCash', 'Kassadan'),
      c('amount', 'Summa', 'money'),
    ],
    rows: snapshot.expenses.rows.map((row) => ({
      at: zTime(row.at, tz),
      category: row.category,
      recipient: row.recipient ?? '—',
      fromCash: row.fromCash ? 'Ha' : 'Yo‘q',
      amount: row.amount,
    })),
    totals: {
      at: 'Jami',
      category: '',
      recipient: '',
      fromCash: '',
      amount: snapshot.expenses.total,
    },
    note: `Bozorlik: ${groupMoney(snapshot.expenses.market)} so‘m · boshqa xarajatlar: ${groupMoney(snapshot.expenses.operating)} so‘m · kassadan to‘langani: ${groupMoney(snapshot.expenses.fromCash)} so‘m (kutilgan naqdga kiritilgan).`,
  });
  if (options.showProfit && snapshot.profit)
    sections.push({
      key,
      title: 'Foyda (Moliya qoidalari bo‘yicha)',
      columns: pairCols,
      rows: [
        pair('Jami savdo', money(snapshot.sales.revenue)),
        pair('Tannarx', money(-snapshot.profit.costOfGoods)),
        pair('Yalpi foyda', money(snapshot.profit.grossProfit)),
        pair(
          'Xarajatlar (bozorliksiz)',
          money(-snapshot.profit.operatingExpenses),
        ),
        pair('Sof natija', money(snapshot.profit.netResult)),
        pair(
          'Marja',
          snapshot.profit.marginBp === null
            ? NA
            : `${(snapshot.profit.marginBp / 100).toFixed(1)} %`,
        ),
      ],
      note: 'Bozorlik omborga xarid: tannarx orqali hisobga olinadi, xarajat sifatida qayta ayirilmaydi. Ish haqi smena hisobotiga kirmaydi.',
    });
  sections.push({
    key,
    title: 'Kassa kirim / chiqimlari',
    columns: [
      c('at', 'Vaqt', 'time', true),
      c('reason', 'Sabab'),
      c('by', 'Kim'),
      c('amount', 'Summa', 'money'),
    ],
    rows: snapshot.movements.map((row) => ({
      at: zTime(row.at, tz),
      reason: row.reason,
      by: row.by ?? '—',
      amount: row.amount,
    })),
    ...(snapshot.movements.length ? {} : { note: 'Kirim/chiqim bo‘lmagan.' }),
  });
  sections.push({
    key: 'stockMovements' as SectionDoc['key'],
    title: 'Ombor harakatlari (filial, smena vaqtida)',
    columns: [
      c('item', 'Mahsulot', 'text', true),
      c('type', 'Harakat'),
      c('quantity', 'Miqdor', 'qty'),
      c('unit', 'Birlik'),
      c('moves', 'Yozuvlar', 'int'),
    ],
    rows: snapshot.stock.map((row) => ({
      item: row.item,
      type: stockTypeLabels[row.type] ?? row.type,
      quantity: row.quantity,
      unit: unitLabels[row.unit] ?? row.unit,
      moves: row.moves,
    })),
    ...(snapshot.stock.length ? {} : { note: 'Ombor harakati bo‘lmagan.' }),
  });
  sections.push({
    key: 'cashiers' as SectionDoc['key'],
    title: 'Xodimlar',
    columns: [
      c('name', 'Xodim', 'text', true),
      c('roles', 'Roli'),
      c('tasks', 'Smenada'),
    ],
    rows: snapshot.staff.map((row) => ({
      name: row.name,
      roles: row.roles.join(', ') || '—',
      tasks: row.tasks.join(', '),
    })),
  });
  sections.push({
    key,
    title: 'Audit (smenaga oid hodisalar)',
    columns: [
      c('at', 'Vaqt', 'time', true),
      c('action', 'Hodisa'),
      c('actor', 'Kim'),
      c('detail', 'Tafsilot'),
    ],
    rows: snapshot.audit.map((row) => ({
      at: zTime(row.at, tz),
      action: auditLabels[row.action] ?? row.action,
      actor: row.actor ?? '—',
      detail: row.detail ?? '—',
    })),
  });
  const notes = [
    'Bu hisobot smena yopilganda saqlangan o‘zgarmas nusxadan olingan.',
    ...(snapshot.reconstructed
      ? [
          'Smena 1.20.0 versiyasidan oldin yopilgan: nusxa saqlangan yozuvlardan qayta tiklangan.',
        ]
      : []),
    ...(options.showProfit
      ? []
      : ['Tannarx va foyda ko‘rsatilmadi: buning uchun moliya ruxsati kerak.']),
    `«${NA}» — tizim bu qiymatni yozmagan (masalan, kassa sanab yopilmagan).`,
  ];
  return {
    title: `Z-hisobot № ${snapshot.number}`,
    restaurant: snapshot.business.name,
    branch: snapshot.branch.name,
    period: `${zTime(snapshot.openedAt, tz)} — ${zTime(snapshot.closedAt, tz)}`,
    generatedAt: zTime(options.generatedAt.toISOString(), tz),
    filters: options.filters ?? [
      `Smena: № ${snapshot.number} (${snapshot.shiftId})`,
    ],
    notes,
    sections,
  };
}
