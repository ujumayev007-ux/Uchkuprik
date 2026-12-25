import { terminalPrinter } from '../components/TerminalPrinter';
import { t } from '../i18n';
import { api, post } from './api';
import type { PrintPlan } from './print-rules';

/** The saved Z-report snapshot (server: modules/shifts/zreport.ts). */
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
  } | null;
  profitHidden: boolean;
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

export type ZPrint = {
  id: string;
  kind: string;
  channel: string;
  status: string;
  error: string | null;
  at: string;
  by: string | null;
};

export type ZReportView = {
  id: string;
  number: number;
  shiftId: string;
  reconstructed: boolean;
  createdAt: string;
  report: ZSnapshot;
  prints: ZPrint[];
  printRule?: PrintPlan;
};

export const zReportKey = (shiftId: string) => ['z-report', shiftId] as const;
export const loadZReport = (shiftId: string) =>
  api<ZReportView>(`/shifts/${shiftId}/z-report`);

type Toast = (message: string, tone?: 'success' | 'error') => void;

const reasonOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error ?? '');

/** The Kassa application before 1.20 prints receipts only (it refuses this page). */
const oldKassa = (error: unknown) => /Noto‘g‘ri sahifa/.test(reasonOf(error));

/** What the screen did with the print, saved with the report (never blocks printing). */
const logPrint = (
  shiftId: string,
  kind: 'CLOSE' | 'REPRINT',
  channel: 'TERMINAL' | 'BROWSER',
  ok: boolean,
  error?: string,
) =>
  post(`/shifts/${shiftId}/z-report/prints`, {
    kind,
    channel,
    ok,
    ...(ok ? {} : { error: (error ?? '').slice(0, 300) }),
  }).catch(() => undefined);

/** Browser printing: the print window of the report (the page prints itself). */
function browserPrint(
  shiftId: string,
  kind: 'CLOSE' | 'REPRINT',
  toast: Toast,
) {
  const opened = window.open(
    `/z-hisobot/${shiftId}`,
    '_blank',
    'width=420,height=760',
  );
  if (!opened) {
    void logPrint(shiftId, kind, 'BROWSER', false, t.zreport.popupBlocked);
    toast(
      t.zreport.failed.replace('{reason}', t.zreport.popupBlocked),
      'error',
    );
    return false;
  }
  void logPrint(shiftId, kind, 'BROWSER', true);
  toast(t.zreport.dialog, 'success');
  return true;
}

/**
 * Prints the saved Z-report of a closed shift: the server's network printer when the
 * «Smena hisoboti» rule names one (`network` from the server), else this Kassa
 * computer's receipt printer, else the browser's print window. A failure never loses
 * the report: it stays saved and «Qayta chop etish» prints it later.
 */
export async function printZReport(
  shiftId: string,
  kind: 'CLOSE' | 'REPRINT',
  toast: Toast,
  options: { network?: 'QUEUED' | 'NONE' | 'FAILED' } = {},
): Promise<boolean> {
  let network = options.network;
  if (kind === 'REPRINT') {
    const answer = await post<{ network: 'QUEUED' | 'NONE' }>(
      `/shifts/${shiftId}/z-report/reprint`,
      {},
    );
    network = answer.network;
  }
  if (network === 'QUEUED') {
    toast(t.zreport.queued, 'success');
    return true;
  }
  // The rule may switch the Z-report off: saved, not printed.
  const view = await loadZReport(shiftId).catch(() => null);
  if (view?.printRule && view.printRule.enabled === false) {
    toast(t.zreport.ruleOff, 'success');
    return false;
  }
  const bridge = terminalPrinter();
  if (bridge) {
    try {
      toast(t.zreport.printing, 'success');
      await bridge.print(`/z-hisobot/${shiftId}`);
      void logPrint(shiftId, kind, 'TERMINAL', true);
      toast(t.zreport.printed, 'success');
      return true;
    } catch (error) {
      if (oldKassa(error)) return browserPrint(shiftId, kind, toast);
      void logPrint(shiftId, kind, 'TERMINAL', false, reasonOf(error));
      toast(t.zreport.failed.replace('{reason}', reasonOf(error)), 'error');
      return false;
    }
  }
  return browserPrint(shiftId, kind, toast);
}

/** A stable key for one close attempt: a retry after a timeout sends the same key. */
export function closeKey(shiftId: string) {
  const name = `ff-close-${shiftId}`;
  try {
    const saved = sessionStorage.getItem(name);
    if (saved) return saved;
    const fresh = `${shiftId.slice(0, 8)}-${crypto.randomUUID()}`;
    sessionStorage.setItem(name, fresh);
    return fresh;
  } catch {
    return `${shiftId.slice(0, 8)}-${shiftId}`;
  }
}
