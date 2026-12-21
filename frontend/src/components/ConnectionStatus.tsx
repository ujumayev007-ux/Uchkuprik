import { useQuery } from '@tanstack/react-query';
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { can, type Me } from '../auth/session';
import { t } from '../i18n';
import { api, connectionLog } from '../lib/api';
import { formatDateTime, formatMoney } from '../lib/format';
import {
  cancelOfflineOrder,
  clearFinished,
  flushOutbox,
  outboxPending,
  retryOfflineOrder,
  useOutbox,
  type OutboxEntry,
} from '../lib/order-outbox';
import { pingHealth, useServerDown } from '../lib/serverState';
import { terminalPrinter } from './TerminalPrinter';
import { Badge, Button, Dialog } from './ui';

const c = t.connection;

type State = keyof typeof c.states;
type SyncStatus =
  | { attached: false }
  | {
      attached: true;
      pending: number;
      conflicts: number;
      lastSyncAt: string | null;
      lastError: string | null;
    };
type QueueJob = { status: string; updatedAt: string; attempts: number };

const tone = (state: State) =>
  state === 'ok'
    ? 'success'
    : state === 'connecting' || state === 'syncing'
      ? 'warning'
      : 'danger';

const orderTone = (status: OutboxEntry['status']) =>
  status === 'SENT'
    ? 'success'
    : status === 'FAILED'
      ? 'danger'
      : status === 'CANCELLED'
        ? 'neutral'
        : 'warning';

/** Printing problems of this computer in the last half hour (failed or retrying). */
function usePrinterTrouble() {
  const bridge = useMemo(() => terminalPrinter(), []);
  const [trouble, setTrouble] = useState({ failed: 0, pending: 0 });
  useEffect(() => {
    if (!bridge?.queue) return;
    const check = () =>
      void bridge.queue!()
        .then((jobs: QueueJob[]) => {
          const recent = Date.now() - 30 * 60_000;
          setTrouble({
            failed: jobs.filter(
              (job) =>
                Date.parse(job.updatedAt) > recent &&
                (job.status === 'FAILED' ||
                  (job.status === 'PENDING' && job.attempts > 0)),
            ).length,
            pending: jobs.filter(
              (job) => job.status === 'PENDING' || job.status === 'PRINTING',
            ).length,
          });
        })
        .catch(() => undefined);
    check();
    const timer = window.setInterval(check, 15_000);
    return () => window.clearInterval(timer);
  }, [bridge]);
  return trouble;
}

/**
 * The connection state for the top bar: server reachable, live updates, orders kept on
 * this device, printing and central synchronisation. A click opens the diagnostics.
 */
export function ConnectionStatus({ me, online }: { me: Me; online: boolean }) {
  const down = useServerDown();
  const outbox = useOutbox();
  const pending = outboxPending(outbox);
  const printer = usePrinterTrouble();
  const admin = can(me, 'settings.manage');
  const sync = useQuery({
    queryKey: ['replication', 'status'],
    queryFn: () => api<SyncStatus>('/replication/status'),
    enabled: admin,
    refetchInterval: 30_000,
    retry: false,
  });
  const [open, setOpen] = useState(false);
  const syncing =
    pending.some((entry) => entry.status === 'SENDING') ||
    (sync.data?.attached === true && sync.data.pending > 0);
  const state: State = down
    ? pending.length > 0
      ? 'offline'
      : 'down'
    : pending.length > 0
      ? pending.some((entry) => entry.status === 'SENDING')
        ? 'syncing'
        : 'offline'
      : !online
        ? 'connecting'
        : printer.failed > 0
          ? 'printer'
          : syncing
            ? 'syncing'
            : 'ok';
  return (
    <>
      <button
        type="button"
        className={`connection-pill connection-${tone(state)}`}
        // Realtime link state (screens and E2E tests read it).
        data-live={online && !down ? 'on' : 'off'}
        title={`${c.states[state]} — ${c.help[state]}`}
        aria-label={`${c.states[state]}. ${c.open}`}
        onClick={() => setOpen(true)}
      >
        <span className="connection-dot" aria-hidden="true" />
        <span className="connection-text">
          {c.states[state]}
          {pending.length > 0 ? ` · ${pending.length}` : ''}
        </span>
      </button>
      {open && (
        <ConnectionDiagnostics
          state={state}
          online={online}
          admin={admin}
          sync={sync.data}
          printerPending={printer.pending}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

type PrinterStatus = {
  role: string;
  label: string;
  state: 'READY' | 'OFFLINE' | 'MISSING' | 'UNKNOWN';
  resolvedName: string | null;
  connectionType: string | null;
  address: string | null;
  pending: number;
  failed: number;
};

function ConnectionDiagnostics({
  state,
  online,
  admin,
  sync,
  printerPending,
  onClose,
}: {
  state: State;
  online: boolean;
  admin: boolean;
  sync: SyncStatus | undefined;
  printerPending: number;
  onClose: () => void;
}) {
  const outbox = useOutbox();
  const bridge = useMemo(() => terminalPrinter(), []);
  const [ping, setPing] = useState<{ ok: boolean; ms: number } | null>(null);
  const [printers, setPrinters] = useState<PrinterStatus[] | null>(null);
  const check = useCallback(async () => {
    setPing(null);
    const started = performance.now();
    const ok = await pingHealth();
    setPing({ ok, ms: Math.round(performance.now() - started) });
    if (bridge?.status)
      void bridge
        .status()
        .then((list) => setPrinters(list as PrinterStatus[]))
        .catch(() => setPrinters([]));
  }, [bridge]);
  useEffect(() => {
    void check();
  }, [check]);
  const pending = outboxPending(outbox);
  const row = (label: string, value: ReactNode) => (
    <tr>
      <th scope="row">{label}</th>
      <td>{value}</td>
    </tr>
  );
  return (
    <Dialog
      open
      wide
      title={c.diagnostics}
      onClose={onClose}
      footer={
        <>
          {pending.length > 0 && (
            <Button onClick={() => void flushOutbox()}>{c.sendNow}</Button>
          )}
          <Button variant="primary" onClick={() => void check()}>
            {c.recheck}
          </Button>
        </>
      }
    >
      <div className="stack">
        <div className="toolbar">
          <Badge tone={tone(state)}>{c.states[state]}</Badge>
          <span className="muted small">{c.help[state]}</span>
        </div>
        <table className="table diagnostics-table">
          <tbody>
            {admin && row(c.serverUrl, <code>{window.location.origin}</code>)}
            {admin && row(c.lanAddress, window.location.hostname)}
            {admin &&
              row(
                c.port,
                window.location.port ||
                  (window.location.protocol === 'https:' ? '443' : '80'),
              )}
            {row(
              c.ping,
              ping === null
                ? c.checking
                : ping.ok
                  ? `${ping.ms} ms`
                  : `${c.notWorking} (${ping.ms} ms)`,
            )}
            {row(
              c.api,
              ping === null ? (
                c.checking
              ) : (
                <Badge tone={ping.ok ? 'success' : 'danger'}>
                  {ping.ok ? c.working : c.notWorking}
                </Badge>
              ),
            )}
            {row(
              c.realtime,
              <Badge tone={online ? 'success' : 'warning'}>
                {online ? c.working : c.reconnecting}
              </Badge>,
            )}
            {row(
              c.lastOk,
              connectionLog.lastOkAt
                ? formatDateTime(connectionLog.lastOkAt)
                : c.none,
            )}
            {row(
              c.lastError,
              connectionLog.lastError ? (
                <span>
                  {formatDateTime(connectionLog.lastError.at)} —{' '}
                  {connectionLog.lastError.message}
                  {admin && (
                    <span className="muted small">
                      {' '}
                      ({connectionLog.lastError.path})
                    </span>
                  )}
                </span>
              ) : (
                c.none
              ),
            )}
            {row(c.retries, String(connectionLog.failures))}
            {row(c.pendingOrders, String(pending.length))}
            {bridge?.queue && row(c.pendingPrints, String(printerPending))}
            {admin &&
              row(
                c.sync,
                !sync || !sync.attached ? (
                  c.syncOff
                ) : (
                  <span>
                    {sync.pending} {c.syncPending} · {sync.conflicts}{' '}
                    {c.syncConflicts}
                    {sync.lastSyncAt
                      ? ` · ${formatDateTime(sync.lastSyncAt)}`
                      : ''}
                    {sync.lastError ? ` · ⚠ ${sync.lastError}` : ''}
                  </span>
                ),
              )}
          </tbody>
        </table>
        {printers && printers.length > 0 && (
          <section className="stack compact">
            <h3 style={{ margin: 0 }}>{c.printers}</h3>
            <ul className="print-queue">
              {printers.map((printer) => (
                <li key={printer.role} className="toolbar">
                  <strong>{printer.label}</strong>
                  <Badge
                    tone={
                      printer.state === 'READY'
                        ? 'success'
                        : printer.state === 'UNKNOWN'
                          ? 'neutral'
                          : 'danger'
                    }
                  >
                    {t.terminalPrinter.states[printer.state]}
                  </Badge>
                  <span className="muted small">
                    {printer.resolvedName ?? ''}
                    {printer.address ? ` · ${printer.address}` : ''}
                    {printer.failed > 0
                      ? ` · ${printer.failed} ${t.terminalPrinter.failedCount}`
                      : ''}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}
        {outbox.length > 0 && <OfflineOrders />}
        {!admin && <p className="muted small">{c.adminOnly}</p>}
      </div>
    </Dialog>
  );
}

/** Orders kept on this device: status, the reason when refused, retry and cancel. */
export function OfflineOrders({ compact = false }: { compact?: boolean }) {
  const outbox = useOutbox();
  const shown = compact
    ? outbox.filter(
        (entry) =>
          entry.status === 'PENDING' ||
          entry.status === 'SENDING' ||
          entry.status === 'FAILED',
      )
    : outbox;
  if (shown.length === 0) return null;
  return (
    <section className="offline-orders stack compact" role="status">
      <div className="toolbar" style={{ justifyContent: 'space-between' }}>
        <strong>📦 {c.offlineOrders}</strong>
        {!compact &&
          outbox.some(
            (entry) => entry.status === 'SENT' || entry.status === 'CANCELLED',
          ) && (
            <button className="text-link" onClick={clearFinished}>
              {c.clearDone}
            </button>
          )}
      </div>
      <ul>
        {shown
          .slice()
          .reverse()
          .map((entry) => (
            <li key={entry.key}>
              <div className="toolbar">
                <Badge tone={orderTone(entry.status)}>
                  {entry.status === 'PENDING' && entry.attempts > 0
                    ? c.reconnecting
                    : c.orderStatus[entry.status]}
                </Badge>
                <span className="small">
                  {entry.number ? `№${entry.number} · ` : ''}
                  {entry.summary} · {formatMoney(entry.total)}
                </span>
                <span className="muted small">
                  {formatDateTime(entry.createdAt)}
                </span>
              </div>
              {entry.lastError && entry.status !== 'SENT' && (
                <p className="muted small">⚠ {entry.lastError}</p>
              )}
              {(entry.status === 'FAILED' || entry.status === 'PENDING') && (
                <div className="toolbar">
                  <Button
                    size="sm"
                    onClick={() => retryOfflineOrder(entry.key)}
                  >
                    {c.retry}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      if (window.confirm(c.cancelAsk))
                        cancelOfflineOrder(entry.key);
                    }}
                  >
                    {c.cancelOrder}
                  </Button>
                </div>
              )}
            </li>
          ))}
      </ul>
    </section>
  );
}
