import { EscPos } from './escpos.js';
import { localDateTime } from './receipt.js';

/**
 * Network-printer layouts of the receipt types that are not customer receipts or
 * kitchen tickets: shift report (Smena hisoboti), refund (Qaytarish cheki) and the
 * courier's delivery slip (Yetkazish cheki).
 */
const money = (value: number) =>
  value.toLocaleString('en-US').replace(/,/g, ' ');
const columnsOf = (paperWidth: number) => (paperWidth === 58 ? 32 : 48);
const METHOD: Record<string, string> = {
  CASH: 'Naqd',
  CARD: 'Karta',
  LOYALTY: 'Bonus',
  CLICK: 'Click',
  PAYME: 'Payme',
  UZUM: 'Uzum',
  QR: 'QR',
  OTHER: 'Boshqa',
  CREDIT: 'Qarzga',
};
const label = (method: string) => METHOD[method] ?? method;

export function refundSlip(input: {
  paperWidth: number;
  business: string;
  branch: string;
  timezone: string;
  number: number;
  createdAt: Date;
  method: string;
  amount: number;
  reason: string;
  approvedBy: string | null;
  copy: number;
}) {
  const esc = new EscPos(columnsOf(input.paperWidth));
  esc
    .align('center')
    .bold(true)
    .line(input.business)
    .bold(false)
    .line(input.branch);
  esc.bold(true).size(2, 2).line('QAYTARISH').size(1, 1).bold(false);
  if (input.copy > 0) esc.line('NUSXA');
  esc.align('left').rule();
  esc.pair(
    `Buyurtma №${input.number}`,
    localDateTime(input.createdAt, input.timezone),
  );
  esc.pair('Usul', label(input.method));
  esc.bold(true).pair('QAYTARILDI', money(input.amount)).bold(false);
  esc.line(`Sabab: ${input.reason}`);
  if (input.approvedBy) esc.line(`Tasdiqladi: ${input.approvedBy}`);
  esc.feed(2).line('Mijoz imzosi: ______________');
  return esc.feed(4).cut().build();
}

export function deliverySlip(input: {
  paperWidth: number;
  business: string;
  timezone: string;
  number: number;
  createdAt: Date;
  customerName: string | null;
  customerPhone: string | null;
  address: string | null;
  landmark: string | null;
  note: string | null;
  items: { name: string; quantity: number }[];
  total: number;
  due: number;
  deliveryFee: number;
}) {
  const esc = new EscPos(columnsOf(input.paperWidth));
  esc.align('center').bold(true).line(input.business).bold(false);
  esc
    .bold(true)
    .size(2, 2)
    .line(`YETKAZISH №${input.number}`)
    .size(1, 1)
    .bold(false);
  esc.line(localDateTime(input.createdAt, input.timezone));
  esc.align('left').rule();
  if (input.customerName) esc.line(`Mijoz: ${input.customerName}`);
  if (input.customerPhone)
    esc.bold(true).line(`Tel: ${input.customerPhone}`).bold(false);
  if (input.address) esc.line(`Manzil: ${input.address}`);
  if (input.landmark) esc.line(`Mo‘ljal: ${input.landmark}`);
  if (input.note) esc.line(`Izoh: ${input.note}`);
  esc.rule();
  for (const item of input.items) esc.line(`${item.quantity} x ${item.name}`);
  esc.rule();
  if (input.deliveryFee > 0) esc.pair('Yetkazish', money(input.deliveryFee));
  esc.bold(true).pair('JAMI', money(input.total)).bold(false);
  esc
    .bold(true)
    .pair(input.due > 0 ? 'OLINADI' : 'TO‘LANGAN', money(input.due))
    .bold(false);
  esc.feed(2).line('Qabul qildi: ______________');
  return esc.feed(4).cut().build();
}

/**
 * Z-report on a network receipt printer (1.20.0): the saved snapshot of the shift.
 * Cost and profit are printed only when `showProfit` (finance permission).
 */
export function zReportSlip(input: {
  paperWidth: number;
  snapshot: ZSlipSnapshot;
  showProfit: boolean;
  reprint: boolean;
}) {
  const s = input.snapshot;
  const tz = s.branch.timezone;
  const esc = new EscPos(columnsOf(input.paperWidth));
  const na = 'Ma’lumot yo‘q';
  const signed = (value: number) =>
    `${value < 0 ? '-' : ''}${money(Math.abs(value))}`;
  esc
    .align('center')
    .bold(true)
    .line(s.business.name)
    .bold(false)
    .line(s.branch.name);
  esc.bold(true).size(2, 2).line('Z-HISOBOT').size(1, 1).bold(false);
  esc.line(`No ${s.number}${input.reprint ? ' (NUSXA)' : ''}`);
  esc.align('left').rule();
  esc.line(`Smena: ${s.shiftId.slice(0, 8)}`);
  esc.line(`Ochildi: ${localDateTime(new Date(s.openedAt), tz)}`);
  if (s.openedBy) esc.line(`  ${s.openedBy}`);
  if (s.closedAt)
    esc.line(`Yopildi: ${localDateTime(new Date(s.closedAt), tz)}`);
  if (s.closedBy) esc.line(`  ${s.closedBy}`);
  esc.rule().bold(true).line('Savdo').bold(false);
  esc.pair('Buyurtmalar', String(s.sales.orders));
  esc.pair('Jami savdo', money(s.sales.revenue));
  esc.pair('Chegirmalar', money(s.sales.discounts));
  if (s.sales.serviceCharges)
    esc.pair('Xizmat haqi', money(s.sales.serviceCharges));
  esc.pair(
    'Bekor qilingan',
    `${s.cancellations.orders} / ${money(s.cancellations.ordersAmount)}`,
  );
  esc.bold(true).line('To‘lovlar').bold(false);
  for (const row of s.payments)
    esc.pair(`${label(row.method)} (${row.count})`, money(row.amount));
  esc.pair('Jami to‘lovlar', money(s.totalPayments));
  if (s.refunds.length) {
    esc.bold(true).line('Qaytarishlar').bold(false);
    for (const row of s.refunds)
      esc.pair(`${label(row.method)} (${row.count})`, money(row.amount));
    esc.pair('Jami qaytarish', money(s.totalRefunds));
  }
  if (s.expenses.rows.length) {
    esc.bold(true).line('Xarajat / bozorlik').bold(false);
    esc.pair('Bozorlik', money(s.expenses.market));
    esc.pair('Boshqa xarajat', money(s.expenses.operating));
  }
  if (input.showProfit && s.profit) {
    esc.bold(true).line('Foyda').bold(false);
    esc.pair('Tannarx', money(s.profit.costOfGoods));
    esc.pair('Yalpi foyda', signed(s.profit.grossProfit));
    esc.pair('Sof natija', signed(s.profit.netResult));
  }
  esc.rule().bold(true).line('Kassa').bold(false);
  esc.pair('Boshlang‘ich naqd', money(s.cash.opening));
  esc.pair('Kirim', money(s.cash.movementsIn));
  esc.pair('Chiqim', signed(s.cash.movementsOut));
  esc.bold(true).pair('Kutilgan naqd', money(s.cash.expected)).bold(false);
  esc.pair(
    'Sanalgan naqd',
    s.cash.counted === null ? na : money(s.cash.counted),
  );
  esc.pair('Farq', s.cash.variance === null ? na : signed(s.cash.variance));
  if (s.products.length) {
    esc.rule().bold(true).line('Sotilgan taomlar').bold(false);
    for (const row of s.products.slice(0, 60))
      esc.pair(`${row.quantity} x ${row.name}`.slice(0, 30), money(row.total));
  }
  if (s.closeNote) esc.rule().line(`Izoh: ${s.closeNote}`);
  return esc.feed(4).cut().build();
}

export type ZSlipSnapshot = {
  number: number;
  shiftId: string;
  business: { name: string };
  branch: { name: string; timezone: string };
  openedAt: string;
  closedAt: string | null;
  openedBy: string | null;
  closedBy: string | null;
  sales: {
    orders: number;
    revenue: number;
    discounts: number;
    serviceCharges: number;
  };
  cancellations: { orders: number; ordersAmount: number };
  payments: { method: string; amount: number; count: number }[];
  totalPayments: number;
  refunds: { method: string; amount: number; count: number }[];
  totalRefunds: number;
  expenses: { rows: unknown[]; market: number; operating: number };
  profit: {
    costOfGoods: number;
    grossProfit: number;
    netResult: number;
  } | null;
  cash: {
    opening: number;
    movementsIn: number;
    movementsOut: number;
    expected: number;
    counted: number | null;
    variance: number | null;
  };
  products: { name: string; quantity: number; total: number }[];
  closeNote: string | null;
};
