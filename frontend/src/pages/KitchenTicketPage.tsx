import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useParams } from 'react-router';
import { ErrorState, LoadingState } from '../components/ui';
import { t } from '../i18n';
import { api } from '../lib/api';
import { formatDateTime } from '../lib/format';
import type { Order, OrderItem } from '../lib/orders';
import { formatOrderNo } from '../lib/uzbek-number';
import { copiesOf, usePrintRules } from '../lib/print-rules';
import type { ReceiptLayout } from '../lib/receipt';

/** A named KITCHEN template from the receipt designer (fields, texts, sizes). */
type Design = Partial<ReceiptLayout>;

// Kitchen ticket printed by the Kassa application on its own kitchen printer. The
// application says what was printed before (?printed=&cancelled=&known=1&since=), the
// page shows only what the kitchen has not seen yet and reports it back in data-*.

type Line = {
  id: string;
  quantity: number;
  name: string;
  extras: string[];
  note: string | null;
};

const toLine = (item: OrderItem): Line => ({
  id: item.id,
  quantity: item.quantity,
  name: `${item.productName}${item.variantName === 'Standart' ? '' : ` (${item.variantName})`}`,
  extras: [
    ...item.modifiers.map((modifier) => `+ ${modifier.name}`),
    ...(item.components ?? []).map((part) => `${part.quantity}× ${part.name}`),
  ],
  note: item.note,
});

const css = (widthMm: number) => `
@page { size: ${widthMm}mm auto; margin: 0; }
html, body { margin: 0; padding: 0; background: #fff; }
.kitchen-ticket { width: ${widthMm}mm; box-sizing: border-box; padding: 2mm 3mm 4mm;
  color: #000; font-family: Arial, 'Segoe UI', sans-serif; font-size: ${widthMm === 58 ? 12 : 14}px; }
.kitchen-ticket .kt-title { text-align: center; font-weight: 700; letter-spacing: 1px; }
.kitchen-ticket .kt-number { text-align: center; font-size: ${widthMm === 58 ? 30 : 38}px; font-weight: 800; line-height: 1.1; margin: 1mm 0; }
.kitchen-ticket .kt-banner { text-align: center; font-weight: 800; border: 2px solid #000; padding: 1mm; margin: 1.5mm 0; }
.kitchen-ticket .kt-meta { display: flex; justify-content: space-between; gap: 2mm; flex-wrap: wrap; font-weight: 600; }
.kitchen-ticket hr { border: 0; border-top: 1px dashed #000; margin: 2mm 0; }
.kitchen-ticket .kt-item { margin: 1.5mm 0; }
.kitchen-ticket .kt-name { font-size: ${widthMm === 58 ? 15 : 18}px; font-weight: 800; }
.kitchen-ticket .kt-extra { padding-left: 4mm; }
.kitchen-ticket .kt-note { padding-left: 4mm; font-style: italic; font-weight: 700; }
.kitchen-ticket .kt-gone .kt-name { text-decoration: line-through; }
.kitchen-ticket .kt-foot { text-align: center; font-size: 11px; margin-top: 2mm; }
`;

const widthOf = (params: URLSearchParams) =>
  Number(params.get('width')) === 58 ? 58 : 80;

function Ticket({
  widthMm,
  number,
  meta,
  banner,
  fresh,
  gone,
  note,
  data,
  copies = 1,
  design,
}: {
  widthMm: number;
  number: string;
  meta: string[];
  banner: string | null;
  fresh: Line[];
  gone: Line[];
  note: string | null;
  data: Record<string, string>;
  // Copies of a rule: repeated inside the one ticket the Kassa application prints.
  copies?: number;
  design?: Design | null;
}) {
  const text = t.kitchenTicket;
  const on = (value: boolean | undefined) => value !== false;
  const itemSize =
    design?.kitchenItemSize ?? (design?.largeItems === false ? 'normal' : null);
  const nameStyle =
    itemSize === 'normal'
      ? { fontSize: '1em', fontWeight: 700 }
      : itemSize === 'big'
        ? { fontSize: '1.9em' }
        : undefined;
  const item = (line: Line) => (
    <div key={line.id} className="kt-item">
      <div className="kt-name" style={nameStyle}>
        {line.quantity} × {line.name}
      </div>
      {line.extras
        .filter((extra) => on(design?.showModifiers) || !extra.startsWith('+ '))
        .map((extra) => (
          <div key={extra} className="kt-extra">
            {extra}
          </div>
        ))}
      {line.note && on(design?.showNotes) && (
        <div className="kt-note">
          {text.note}: {line.note}
        </div>
      )}
    </div>
  );
  return (
    <>
      <style>{css(widthMm)}</style>
      <div
        className="kitchen-ticket"
        {...Object.fromEntries(
          Object.entries(data).map(([key, value]) => [`data-${key}`, value]),
        )}
      >
        {copiesOf(copies).map((copy) => (
          <div key={copy}>
            {copy > 0 && <hr />}
            <div className="kt-title">{design?.title || text.title}</div>
            {on(design?.showOrderNumber) && (
              <div
                className="kt-number"
                style={
                  design?.kitchenLargeNumber === false
                    ? { fontSize: '1.3em' }
                    : undefined
                }
              >
                {number}
              </div>
            )}
            {banner && <div className="kt-banner">{banner}</div>}
            <div className="kt-meta">
              {meta.map((part) => (
                <span key={part}>{part}</span>
              ))}
            </div>
            <hr />
            {fresh.map(item)}
            {gone.length > 0 && (
              <>
                <div className="kt-banner">{text.removed}</div>
                <div className="kt-gone">{gone.map(item)}</div>
              </>
            )}
            {note && on(design?.showNotes) && (
              <>
                <hr />
                <div className="kt-note">
                  {text.orderNote}: {note}
                </div>
              </>
            )}
            {design?.extraLines && (
              <>
                <hr />
                {design.extraLines.split('\n').map((line) => (
                  <div key={line} className="kt-foot">
                    {line}
                  </div>
                ))}
              </>
            )}
            {design?.thankYou && (
              <div className="kt-foot">{design.thankYou}</div>
            )}
            <hr />
            <div className="kt-foot">
              {text.printedAt}: {formatDateTime(new Date().toISOString())}
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

export function KitchenTicketPage() {
  const { id } = useParams();
  const params = new URLSearchParams(window.location.search);
  const order = useQuery({
    queryKey: ['kitchen-ticket', id],
    queryFn: () => api<Order>(`/orders/${id}`),
    retry: 1,
  });
  // Chop etish qoidalari: kitchen, change and cancellation tickets.
  const rules = usePrintRules();
  // The restaurant's KITCHEN template from the receipt designer, when it has one.
  const template = useQuery({
    queryKey: ['receipt-templates', 'resolve', 'KITCHEN'],
    queryFn: () =>
      api<{ settings: Design; source: string }>(
        '/receipt-templates/resolve?kind=KITCHEN',
      ),
    retry: 1,
  });
  const design =
    template.data && template.data.source !== 'DEFAULT'
      ? template.data.settings
      : null;
  // Only the categories the kitchen prepares («Fast Food»); null = every item.
  const filter = useQuery({
    queryKey: ['kitchen-filter'],
    queryFn: () => api<{ variantIds: string[] | null }>('/kitchen/filter'),
    retry: 1,
  });
  // Departments of the terminal printers: bar items (additional printer) and items that
  // are printed on no ticket (department «Kassa»).
  const routes = useQuery({
    queryKey: ['kitchen-print-routes'],
    queryFn: () =>
      api<{ extra: string[]; none: string[] }>('/kitchen/print-routes'),
    retry: 1,
  });
  // ?dept=extra: the additional printer; kitchen-split: the kitchen printer while the
  // additional printer takes the bar items; kitchen (or none): every kitchen item.
  const dept = params.get('dept') ?? 'kitchen';
  // Opened by a person from the order (?all=1): print dialog once it is drawn.
  const byHand = params.get('all') === '1' && params.get('silent') !== '1';
  const drawn =
    order.isSuccess &&
    filter.isSuccess &&
    !routes.isPending &&
    !rules.isPending &&
    !template.isPending;
  useEffect(() => {
    if (!byHand || !drawn) return;
    const timer = window.setTimeout(() => window.print(), 300);
    return () => window.clearTimeout(timer);
  }, [byHand, drawn]);
  if (
    order.isPending ||
    filter.isPending ||
    routes.isPending ||
    rules.isPending ||
    template.isPending
  )
    return <LoadingState />;
  if (order.error) return <ErrorState error={order.error} />;
  if (filter.error) return <ErrorState error={filter.error} />;
  const kitchenIds = filter.data.variantIds
    ? new Set(filter.data.variantIds)
    : null;
  // Older servers have no routes: everything stays as before.
  const extraIds = new Set(routes.data?.extra ?? []);
  const noneIds = new Set(routes.data?.none ?? []);
  const o = {
    ...order.data,
    items: order.data.items.filter((item) =>
      dept === 'extra'
        ? extraIds.has(item.variantId)
        : !noneIds.has(item.variantId) &&
          !(dept === 'kitchen-split' && extraIds.has(item.variantId)) &&
          (!kitchenIds || kitchenIds.has(item.variantId)),
    ),
  };
  const list = (key: string) =>
    new Set((params.get(key) ?? '').split(',').filter(Boolean));
  const printed = list('printed');
  const cancelled = list('cancelled');
  const since = params.get('since');
  const active = o.items.filter((item) => item.status === 'ACTIVE');
  const placedAt = o.placedAt ?? o.createdAt;
  let fresh: OrderItem[] = [];
  let gone: OrderItem[] = [];
  let baseline = false;
  const ruleSet = rules.data ?? {};
  const kitchenRule = ruleSet.KITCHEN;
  // Opened by a person (?all=1, not the Kassa application): everything active.
  const manual = params.get('all') === '1' && params.get('silent') !== '1';
  // The rule waits for a manual print or for the full payment.
  const waiting =
    !manual &&
    !!kitchenRule &&
    (kitchenRule.trigger === 'MANUAL' ||
      (kitchenRule.trigger === 'AFTER_PAYMENT' && o.due > 0));
  if (o.status === 'DRAFT' || o.status === 'PENDING' || waiting) {
    // Not sent to the kitchen yet (or its rule waits): nothing printed, nothing marked.
  } else if (manual) {
    fresh = active;
  } else if (
    params.get('known') !== '1' &&
    (!since || new Date(placedAt) < new Date(since))
  ) {
    // Placed before automatic printing was switched on here: remembered, not printed.
    baseline = true;
  } else if (o.status === 'CANCELLED') {
    gone = o.items.filter(
      (item) => printed.has(item.id) && !cancelled.has(item.id),
    );
  } else {
    fresh = active.filter((item) => !printed.has(item.id));
    gone = o.items.filter(
      (item) =>
        item.status === 'CANCELLED' &&
        printed.has(item.id) &&
        !cancelled.has(item.id),
    );
  }
  // A switched-off type is not printed but counts as handled (no flood later).
  const update = printed.size > 0;
  const freshOff = update
    ? ruleSet.MODIFICATION?.enabled === false
    : kitchenRule?.enabled === false;
  const goneOff = ruleSet.CANCELLATION?.enabled === false;
  const shownFresh = freshOff ? [] : fresh;
  const shownGone = goneOff ? [] : gone;
  const copies =
    (update ? ruleSet.MODIFICATION?.copies : kitchenRule?.copies) ?? 1;
  const print = !baseline && (shownFresh.length > 0 || shownGone.length > 0);
  const text = t.kitchenTicket;
  const banner =
    o.status === 'CANCELLED'
      ? text.orderCancelled
      : printed.size > 0
        ? text.update
        : null;
  return (
    <Ticket
      widthMm={widthOf(params)}
      number={formatOrderNo(o.number)}
      meta={[
        ...(design?.showOrderType === false ? [] : [t.pos.types[o.type]]),
        ...(o.table && design?.showTable !== false
          ? [`${t.pos.table}: ${o.table.name}`]
          : []),
        ...(design?.showDateTime === false ? [] : [formatDateTime(placedAt)]),
      ]}
      design={design}
      banner={banner}
      fresh={shownFresh.map(toLine)}
      gone={shownGone.map(toLine)}
      note={o.note}
      copies={copies}
      data={{
        print: print ? '1' : '0',
        number: String(o.number),
        fresh: (baseline ? active : fresh).map((item) => item.id).join(','),
        gone: (baseline
          ? o.items.filter((item) => item.status === 'CANCELLED')
          : gone
        )
          .map((item) => item.id)
          .join(','),
      }}
    />
  );
}

/** Test ticket from the printer settings (sample data, nothing is remembered). */
export function KitchenTicketTestPage() {
  const params = new URLSearchParams(window.location.search);
  const text = t.kitchenTicket;
  return (
    <Ticket
      widthMm={widthOf(params)}
      number={text.testNumber}
      meta={[t.pos.types.TAKEAWAY, formatDateTime(new Date().toISOString())]}
      banner={text.test}
      fresh={[
        {
          id: 'a',
          quantity: 2,
          name: 'Lavash (Katta)',
          extras: ['+ Pishloq'],
          note: 'Achchiq bo‘lmasin',
        },
        { id: 'b', quantity: 1, name: 'Coca-Cola 0,5', extras: [], note: null },
      ]}
      gone={[]}
      note={null}
      data={{ print: '1', number: '0', fresh: '', gone: '' }}
    />
  );
}
