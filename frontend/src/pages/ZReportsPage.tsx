import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { can, useMe } from '../auth/session';
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  LoadingState,
  PageHeader,
  SelectField,
  TextField,
  useToast,
} from '../components/ui';
import { t } from '../i18n';
import { api } from '../lib/api';
import { formatDateTime, formatMoney } from '../lib/format';
import {
  loadZReport,
  printZReport,
  zReportKey,
  type ZSnapshot,
} from '../lib/zreport';

const z = t.zreport;
const methodName = (method: string) =>
  (t.payment.methods as Record<string, string>)[method] ?? method;
const money = (value: number | null | undefined) =>
  value === null || value === undefined ? z.na : formatMoney(value);
const units: Record<string, string> = { G: 'g', ML: 'ml', PCS: 'dona' };

function Rows({ rows }: { rows: [string, string | number][] }) {
  return (
    <dl className="totals">
      {rows.map(([label, value]) => (
        <div key={label} className="totals-row">
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * The saved Z-report as one sheet. `receipt`: the narrow page the Kassa printer and
 * the browser print; otherwise the full screen view with every section.
 */
export function ZReportSheet({
  report,
  receipt = false,
}: {
  report: ZSnapshot;
  receipt?: boolean;
}) {
  const r = z.rows;
  const s = z.sections;
  return (
    <div className={receipt ? 'zreport zreport-receipt' : 'zreport stack'}>
      <section>
        <h3>{s.shift}</h3>
        <Rows
          rows={[
            [z.number, `№ ${report.number}`],
            [z.shiftId, receipt ? report.shiftId.slice(0, 8) : report.shiftId],
            [r.restaurant, report.business.name],
            [r.branch, report.branch.name],
            [z.opened, formatDateTime(report.openedAt)],
            [z.closed, report.closedAt ? formatDateTime(report.closedAt) : '—'],
            [z.openedBy, report.openedBy ?? '—'],
            [z.closedBy, report.closedBy ?? '—'],
            ...(report.closeNote
              ? ([[r.note, report.closeNote]] as [string, string][])
              : []),
          ]}
        />
      </section>
      <section>
        <h3>{s.sales}</h3>
        <Rows
          rows={[
            [r.orders, report.sales.orders],
            [r.revenue, money(report.sales.revenue)],
            [r.subtotal, money(report.sales.subtotal)],
            [r.discounts, money(report.sales.discounts)],
            [r.discountedOrders, report.sales.discountedOrders],
            [r.serviceCharges, money(report.sales.serviceCharges)],
            [r.deliveryFees, money(report.sales.deliveryFees)],
            [r.averageCheck, money(report.sales.averageCheck)],
            [r.openPaid, report.sales.openPaidOrders],
            [
              r.cancelledOrders,
              `${report.cancellations.orders} · ${money(report.cancellations.ordersAmount)}`,
            ],
            [
              r.cancelledItems,
              `${report.cancellations.items} · ${money(report.cancellations.itemsAmount)}`,
            ],
          ]}
        />
      </section>
      <section>
        <h3>{s.payments}</h3>
        <Rows
          rows={[
            ...report.payments.map(
              (row) =>
                [
                  `${methodName(row.method)} (${row.count})`,
                  money(row.amount),
                ] as [string, string],
            ),
            [r.total, money(report.totalPayments)],
          ]}
        />
      </section>
      {report.refunds.length > 0 && (
        <section>
          <h3>{s.refunds}</h3>
          <Rows
            rows={[
              ...report.refunds.map(
                (row) =>
                  [
                    `${methodName(row.method)} (${row.count})${row.reasons.length && !receipt ? ` — ${row.reasons.join('; ')}` : ''}`,
                    money(row.amount),
                  ] as [string, string],
              ),
              [r.total, money(report.totalRefunds)],
            ]}
          />
        </section>
      )}
      <section>
        <h3>{s.expenses}</h3>
        {!receipt &&
          report.expenses.rows.map((row, index) => (
            <p key={index} className="small">
              {formatDateTime(row.at)} · {row.category}
              {row.recipient ? ` · ${row.recipient}` : ''}
              {row.fromCash ? ' · kassadan' : ''} —{' '}
              <strong>{formatMoney(row.amount)}</strong>
            </p>
          ))}
        <Rows
          rows={[
            [r.market, money(report.expenses.market)],
            [r.operating, money(report.expenses.operating)],
            [r.fromCash, money(report.expenses.fromCash)],
          ]}
        />
      </section>
      {report.profit ? (
        <section>
          <h3>{s.profit}</h3>
          <Rows
            rows={[
              [r.revenue, money(report.sales.revenue)],
              [r.cogs, money(-report.profit.costOfGoods)],
              [r.gross, money(report.profit.grossProfit)],
              [r.expensesNoMarket, money(-report.profit.operatingExpenses)],
              [r.net, money(report.profit.netResult)],
              [
                r.margin,
                report.profit.marginBp === null
                  ? z.na
                  : `${(report.profit.marginBp / 100).toFixed(1)} %`,
              ],
            ]}
          />
          {!receipt && <p className="muted small">{r.profitNote}</p>}
        </section>
      ) : (
        !receipt && <p className="muted small">{z.profitHidden}</p>
      )}
      <section>
        <h3>{s.cash}</h3>
        <Rows
          rows={[
            [r.opening, money(report.cash.opening)],
            [r.cashPayments, money(report.cash.cashPayments)],
            [r.cashRefunds, money(-report.cash.cashRefunds)],
            [r.movementsIn, money(report.cash.movementsIn)],
            [r.movementsOut, money(report.cash.movementsOut)],
            [r.expected, money(report.cash.expected)],
            [r.counted, money(report.cash.counted)],
            [r.variance, money(report.cash.variance)],
          ]}
        />
      </section>
      {report.movements.length > 0 && (
        <section>
          <h3>{s.movements}</h3>
          <Rows
            rows={report.movements.map(
              (row) =>
                [
                  `${receipt ? '' : `${formatDateTime(row.at)} · `}${row.reason}`,
                  money(row.amount),
                ] as [string, string],
            )}
          />
        </section>
      )}
      <section>
        <h3>{s.products}</h3>
        {report.products.length === 0 ? (
          <p className="muted small">{r.none}</p>
        ) : (
          <Rows
            rows={report.products.map(
              (row) =>
                [
                  `${row.quantity} × ${row.name}${row.variant && row.variant !== 'Standart' ? ` (${row.variant})` : ''}`,
                  money(row.total),
                ] as [string, string],
            )}
          />
        )}
      </section>
      {!receipt && (
        <>
          <section>
            <h3>{s.stock}</h3>
            {report.stock.length === 0 ? (
              <p className="muted small">{r.none}</p>
            ) : (
              <Rows
                rows={report.stock.map(
                  (row) =>
                    [
                      `${row.item} · ${z.stockTypes[row.type] ?? row.type}`,
                      `${row.quantity} ${units[row.unit] ?? row.unit}`,
                    ] as [string, string],
                )}
              />
            )}
          </section>
          <section>
            <h3>{s.staff}</h3>
            {report.staff.map((row) => (
              <p key={row.name} className="small">
                <strong>{row.name}</strong>
                {row.roles.length ? ` (${row.roles.join(', ')})` : ''} —{' '}
                {row.tasks.join(', ')}
              </p>
            ))}
          </section>
          <section>
            <h3>{s.audit}</h3>
            {report.audit.map((row, index) => (
              <p key={index} className="small">
                {formatDateTime(row.at)} · {z.audit[row.action] ?? row.action}
                {row.actor ? ` · ${row.actor}` : ''}
                {row.detail ? ` — ${row.detail}` : ''}
              </p>
            ))}
          </section>
        </>
      )}
      {report.reconstructed && <p className="muted small">{z.reconstructed}</p>}
    </div>
  );
}

/** One report opened from the list: the sheet, prints, downloads and reprint. */
function ZReportDetail({
  shiftId,
  onClose,
}: {
  shiftId: string;
  onClose: () => void;
}) {
  const { data: me } = useMe();
  const toast = useToast();
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const view = useQuery({
    queryKey: zReportKey(shiftId),
    queryFn: () => loadZReport(shiftId),
  });
  if (view.isPending) return <LoadingState />;
  if (view.error)
    return (
      <ErrorState error={view.error} onRetry={() => void view.refetch()} />
    );
  const data = view.data;
  const reprint = async () => {
    setBusy(true);
    try {
      await printZReport(shiftId, 'REPRINT', toast);
    } catch (error) {
      toast(
        z.failed.replace(
          '{reason}',
          error instanceof Error ? error.message : '',
        ),
        'error',
      );
    } finally {
      setBusy(false);
      await client.invalidateQueries({ queryKey: zReportKey(shiftId) });
      await client.invalidateQueries({ queryKey: ['z-reports'] });
    }
  };
  const href = (format: string) =>
    `/api/shifts/${shiftId}/z-report/export?format=${format}`;
  return (
    <section className="card stack">
      <div className="toolbar">
        <h2>
          {z.number} {data.number}
        </h2>
        <Button variant="ghost" onClick={onClose}>
          {z.close}
        </Button>
      </div>
      <p className="muted small">{z.saved}</p>
      <div className="row wrap">
        {(can(me, 'shifts.manage') || can(me, 'reports.view')) && (
          <Button onClick={() => void reprint()} busy={busy}>
            {z.reprint}
          </Button>
        )}
        <a className="btn btn-secondary btn-md" href={href('xlsx')}>
          {z.download}: {z.excel}
        </a>
        <a className="btn btn-secondary btn-md" href={href('pdf')}>
          {z.download}: {z.pdf}
        </a>
        <a className="btn btn-secondary btn-md" href={href('docx')}>
          {z.download}: {z.word}
        </a>
      </div>
      <ZReportSheet report={data.report} />
      <h3>{z.prints}</h3>
      {data.prints.length === 0 ? (
        <p className="muted">{z.noPrints}</p>
      ) : (
        data.prints.map((row) => (
          <p key={row.id} className="small">
            {formatDateTime(row.at)} · {z.kind[row.kind] ?? row.kind} ·{' '}
            {z.channel[row.channel] ?? row.channel} ·{' '}
            <Badge
              tone={
                row.status === 'FAILED'
                  ? 'danger'
                  : row.status === 'OK'
                    ? 'success'
                    : 'neutral'
              }
            >
              {z.status[row.status] ?? row.status}
            </Badge>
            {row.by ? ` · ${row.by}` : ''}
            {row.error ? ` — ${row.error}` : ''}
          </p>
        ))
      )}
    </section>
  );
}

type ListRow = {
  shiftId: string;
  reportId: string | null;
  number: number | null;
  reconstructed: boolean;
  openedAt: string;
  closedAt: string | null;
  openedBy: string | null;
  closedBy: string | null;
  totalPayments: number;
  payments: number;
  countedCash: number | null;
  variance: number | null;
  lastPrint: { status: string; channel: string; at: string } | null;
};

/** Z-hisobotlar: find a closed shift's report by date, cashier or number. */
export function ZReportsPage() {
  const { data: me } = useMe();
  const [draft, setDraft] = useState({
    from: '',
    to: '',
    cashierId: '',
    number: '',
  });
  const [filters, setFilters] = useState(draft);
  const [open, setOpen] = useState<string | null>(null);
  const params = new URLSearchParams();
  if (me?.activeBranchId) params.set('branchId', me.activeBranchId);
  if (filters.from) params.set('from', filters.from);
  if (filters.to) params.set('to', filters.to);
  if (filters.cashierId) params.set('cashierId', filters.cashierId);
  if (filters.number) params.set('number', filters.number);
  const list = useQuery({
    queryKey: ['z-reports', params.toString()],
    queryFn: () =>
      api<{
        branch: { id: string; name: string };
        reports: ListRow[];
        cashiers: { id: string; name: string }[];
      }>(`/z-reports?${params.toString()}`),
    enabled: !!me?.activeBranchId,
  });
  return (
    <>
      <PageHeader title={z.title} subtitle={z.subtitle} />
      {open && <ZReportDetail shiftId={open} onClose={() => setOpen(null)} />}
      <section className="card stack">
        <form
          className="row wrap"
          onSubmit={(event) => {
            event.preventDefault();
            setFilters(draft);
          }}
        >
          <TextField
            label={z.filters.from}
            type="date"
            value={draft.from}
            onChange={(event) =>
              setDraft({ ...draft, from: event.target.value })
            }
          />
          <TextField
            label={z.filters.to}
            type="date"
            value={draft.to}
            onChange={(event) => setDraft({ ...draft, to: event.target.value })}
          />
          {(list.data?.cashiers.length ?? 0) > 0 && (
            <SelectField
              label={z.filters.cashier}
              value={draft.cashierId}
              onChange={(event) =>
                setDraft({ ...draft, cashierId: event.target.value })
              }
            >
              <option value="">{z.filters.all}</option>
              {list.data!.cashiers.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.name}
                </option>
              ))}
            </SelectField>
          )}
          <TextField
            label={z.filters.number}
            inputMode="numeric"
            value={draft.number}
            onChange={(event) =>
              setDraft({
                ...draft,
                number: event.target.value.replace(/\D/g, ''),
              })
            }
          />
          <Button type="submit">{z.filters.apply}</Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              const empty = { from: '', to: '', cashierId: '', number: '' };
              setDraft(empty);
              setFilters(empty);
            }}
          >
            {z.filters.reset}
          </Button>
        </form>
      </section>
      {list.isPending ? (
        <LoadingState />
      ) : list.error ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} />
      ) : list.data.reports.length === 0 ? (
        <EmptyState title={z.empty} />
      ) : (
        <div className="table-wrap">
          <table className="table z-table">
            <thead>
              <tr>
                <th>{z.number}</th>
                <th>{z.closed}</th>
                <th>{z.openedBy}</th>
                <th className="right">{z.payments}</th>
                <th className="right">{z.counted}</th>
                <th className="right">{z.variance}</th>
                <th>{z.lastPrint}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.data.reports.map((row) => (
                <tr key={row.shiftId}>
                  <td data-label={z.number}>
                    {row.number ? `№ ${row.number}` : '—'}
                  </td>
                  <td data-label={z.closed}>
                    {row.closedAt ? formatDateTime(row.closedAt) : '—'}
                  </td>
                  <td data-label={z.openedBy}>{row.openedBy ?? '—'}</td>
                  <td data-label={z.payments} className="right">
                    {formatMoney(row.totalPayments)}
                  </td>
                  <td data-label={z.counted} className="right">
                    {money(row.countedCash)}
                  </td>
                  <td
                    data-label={z.variance}
                    className={`right ${row.variance && row.variance < 0 ? 'danger-text' : ''}`}
                  >
                    {money(row.variance)}
                  </td>
                  <td data-label={z.lastPrint}>
                    {row.lastPrint ? (
                      <Badge
                        tone={
                          row.lastPrint.status === 'FAILED'
                            ? 'danger'
                            : row.lastPrint.status === 'OK'
                              ? 'success'
                              : 'neutral'
                        }
                      >
                        {z.status[row.lastPrint.status] ?? row.lastPrint.status}
                      </Badge>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td className="right">
                    <button
                      className="text-link"
                      onClick={() => setOpen(row.shiftId)}
                    >
                      {z.open}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
