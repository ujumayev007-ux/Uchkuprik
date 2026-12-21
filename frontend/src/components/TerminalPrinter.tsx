import { useCallback, useEffect, useMemo, useState } from 'react';
import { t } from '../i18n';
import { api } from '../lib/api';
import { copiesOf, type PrintPlan } from '../lib/print-rules';
import { useRealtimeEvent } from '../lib/realtime';
import { formatDateTime } from '../lib/format';
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  FormError,
  SelectField,
  useToast,
} from './ui';

/** This terminal's own printer of one role; offered only by the Kassa application. */
export type TerminalPrinterConfig = {
  deviceName: string;
  widthMm: 58 | 80;
  copies: number;
  auto: boolean;
};
type PrinterInfo = { name: string; label: string; isDefault: boolean };
type PrinterRole = 'receipt' | 'kitchen' | 'extra';
type PrinterState = 'READY' | 'OFFLINE' | 'MISSING' | 'UNKNOWN';
type PrinterStatus = {
  role: PrinterRole;
  label: string;
  deviceName: string;
  resolvedName: string | null;
  auto: boolean;
  state: PrinterState;
  connectionType: 'USB' | 'NETWORK' | 'SHARED' | 'SERIAL' | 'OTHER' | null;
  address: string | null;
  port: string | null;
  pending: number;
  failed: number;
};
type PrintJobStatus = 'PENDING' | 'PRINTING' | 'DONE' | 'SKIPPED' | 'FAILED';
type PrintJob = {
  id: string;
  role: PrinterRole;
  roleLabel: string;
  orderId: string | null;
  number: string | null;
  kind: 'receipt' | 'ticket';
  status: PrintJobStatus;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
};
type PrinterBridge = {
  list: () => Promise<PrinterInfo[]>;
  get: () => Promise<TerminalPrinterConfig>;
  set: (value: TerminalPrinterConfig) => Promise<TerminalPrinterConfig>;
  print: (pagePath: string) => Promise<{ ok: true }>;
  // Kitchen printer (Kassa 1.6.0 and later).
  kitchenGet?: () => Promise<TerminalPrinterConfig>;
  kitchenSet?: (value: TerminalPrinterConfig) => Promise<TerminalPrinterConfig>;
  kitchenTest?: () => Promise<{ ok: true }>;
  kitchenOrder?: (
    orderId: string,
  ) => Promise<{ printed: boolean; number?: string }>;
  // Additional (bar) printer, print queue and status (FastFood 1.17 and later).
  extraGet?: () => Promise<TerminalPrinterConfig>;
  extraSet?: (value: TerminalPrinterConfig) => Promise<TerminalPrinterConfig>;
  extraTest?: () => Promise<{ ok: true }>;
  queue?: () => Promise<PrintJob[]>;
  retry?: (jobId: string) => Promise<{ ok: true }>;
  status?: () => Promise<PrinterStatus[]>;
};

// The application reports a failed call as "Error invoking remote method 'printer:print':
// Error: <reason>"; the cashier sees only the reason (e.g. the printer is disconnected).
const printerError = (error: unknown) =>
  new Error(
    (error instanceof Error ? error.message : String(error)).replace(
      /^Error invoking remote method '[^']+':\s*(Error:\s*)?/,
      '',
    ),
  );

export const terminalPrinter = (): PrinterBridge | undefined => {
  const bridge = (window as unknown as { fastfoodPrinter?: PrinterBridge })
    .fastfoodPrinter;
  if (!bridge) return undefined;
  return Object.fromEntries(
    Object.entries(bridge).map(([name, call]) => [
      name,
      (...args: unknown[]) =>
        (call as (...a: unknown[]) => Promise<unknown>)(...args).catch(
          (error: unknown) => {
            throw printerError(error);
          },
        ),
    ]),
  ) as PrinterBridge;
};

/** The printing rule of this order's receipt now (bill, paid or credit receipt). */
// Unreachable rules never stop printing: the receipt then prints as before the rules.
const receiptPlan = (orderId: string) =>
  api<{ printRule?: PrintPlan }>(`/orders/${orderId}/receipt`)
    .then((data) => data.printRule)
    .catch(() => undefined);

/** Prints the order's receipt on this terminal's printer (silently). */
/** One page per call: the rule's copies are printed one after another. */
export async function printOnTerminal(orderId: string) {
  const plan = await receiptPlan(orderId);
  if (plan?.enabled === false) throw new Error(t.printRules.off);
  for (const _ of copiesOf(plan?.copies ?? 1))
    await terminalPrinter()!.print(`/chek/${orderId}`);
}

/** After a payment: prints by itself when this terminal asked for it. */
export async function autoPrintReceipt(orderId: string) {
  const bridge = terminalPrinter();
  if (!bridge) return false;
  const config = await bridge.get();
  if (!config.auto) return false;
  // The rule decides: switched off, printed by hand only, or by the server itself.
  const plan = await receiptPlan(orderId);
  if (plan && (!plan.enabled || plan.trigger === 'MANUAL' || plan.printerId))
    return false;
  for (const _ of copiesOf(plan?.copies ?? 1))
    await bridge.print(`/chek/${orderId}`);
  return true;
}

/** autoPrintReceipt with the usual messages (Kassa and Buyurtmalar pages). */
export function receiptAfterPayment(
  orderId: string,
  toast: (message: string, tone?: 'error') => void,
) {
  void autoPrintReceipt(orderId)
    .then((printed) => printed && toast(t.terminalPrinter.printed))
    .catch((error: unknown) =>
      toast(
        `${t.terminalPrinter.failed}: ${error instanceof Error ? error.message : ''}`,
        'error',
      ),
    );
}

/**
 * Sends the order to this terminal's kitchen (and bar) printers. The application prints
 * only what each printer has not printed yet, so calling it again for one order is safe.
 */
export function printForKitchen(
  orderId: string,
  toast?: (message: string, tone?: 'error') => void,
) {
  const bridge = terminalPrinter();
  if (!bridge?.kitchenOrder) return;
  void bridge
    .kitchenOrder(orderId)
    .catch((error: unknown) =>
      toast?.(
        `${t.terminalPrinter.kitchenFailed}: ${error instanceof Error ? error.message : ''}`,
        'error',
      ),
    );
}

/**
 * Kassa application: every new or changed order of this branch (from this cashier, a
 * waiter or online) goes to the kitchen printer when automatic printing is on.
 */
export function KitchenAutoPrint() {
  const toast = useToast();
  const available = !!terminalPrinter()?.kitchenOrder;
  useRealtimeEvent((event, payload) => {
    if (!available) return;
    if (event !== 'order.changed' && event !== 'order.updated') return;
    const orderId = payload.orderId;
    if (typeof orderId === 'string') printForKitchen(orderId, toast);
  });
  return null;
}

function PrinterFields({
  printers,
  form,
  onChange,
  autoLabel,
}: {
  printers: PrinterInfo[];
  form: TerminalPrinterConfig;
  onChange: (value: TerminalPrinterConfig) => void;
  autoLabel: string;
}) {
  return (
    <>
      <SelectField
        label={t.terminalPrinter.printer}
        value={form.deviceName}
        onChange={(e) => onChange({ ...form, deviceName: e.target.value })}
      >
        <option value="">{t.terminalPrinter.systemDefault}</option>
        {printers.map((printer) => (
          <option key={printer.name} value={printer.name}>
            {printer.label}
          </option>
        ))}
        {/* A saved printer that Windows does not list now stays selected (and named). */}
        {form.deviceName &&
          !printers.some((printer) => printer.name === form.deviceName) && (
            <option value={form.deviceName}>
              {form.deviceName} ({t.terminalPrinter.states.MISSING})
            </option>
          )}
      </SelectField>
      <div className="toolbar">
        <SelectField
          label={t.terminalPrinter.paper}
          value={String(form.widthMm)}
          onChange={(e) =>
            onChange({ ...form, widthMm: e.target.value === '58' ? 58 : 80 })
          }
        >
          <option value="80">80 mm</option>
          <option value="58">58 mm</option>
        </SelectField>
        <SelectField
          label={t.terminalPrinter.copies}
          value={String(form.copies)}
          onChange={(e) =>
            onChange({ ...form, copies: Number(e.target.value) })
          }
        >
          {[1, 2, 3, 4, 5].map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </SelectField>
      </div>
      <Checkbox
        label={autoLabel}
        checked={form.auto}
        onChange={(checked) => onChange({ ...form, auto: checked })}
      />
    </>
  );
}

const stateTone = (state: PrinterState) =>
  state === 'READY' ? 'success' : state === 'UNKNOWN' ? 'neutral' : 'danger';

function StatusLine({ status }: { status: PrinterStatus | undefined }) {
  if (!status) return null;
  const text = t.terminalPrinter;
  const help = text.stateHelp[status.state];
  return (
    <div className="stack compact">
      <div className="toolbar">
        <span className="muted small">{text.status}:</span>
        <Badge tone={stateTone(status.state)}>{text.states[status.state]}</Badge>
        {status.connectionType && (
          <span className="muted small">
            {text.connection[status.connectionType]}
            {status.address ? ` · ${status.address}` : ''}
            {status.port && !status.address ? ` · ${status.port}` : ''}
          </span>
        )}
        {status.pending > 0 && (
          <Badge tone="warning">
            {status.pending} {text.pendingCount}
          </Badge>
        )}
        {status.failed > 0 && (
          <Badge tone="danger">
            {status.failed} {text.failedCount}
          </Badge>
        )}
      </div>
      {help && <p className="muted small">⚠ {help}</p>}
    </div>
  );
}

const jobTone = (status: PrintJobStatus) =>
  status === 'DONE'
    ? 'success'
    : status === 'FAILED'
      ? 'danger'
      : status === 'SKIPPED'
        ? 'neutral'
        : 'warning';

/** «Printerlar» button: this terminal's receipt, kitchen and additional printers. */
export function TerminalPrinterButton() {
  // One bridge for the life of the button: a new object on every render made the
  // loading effect run again and put the saved printer back over the cashier's choice.
  const bridge = useMemo(() => terminalPrinter(), []);
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [printers, setPrinters] = useState<PrinterInfo[]>([]);
  const [form, setForm] = useState<TerminalPrinterConfig | null>(null);
  const [kitchen, setKitchen] = useState<TerminalPrinterConfig | null>(null);
  const [extra, setExtra] = useState<TerminalPrinterConfig | null>(null);
  const [statuses, setStatuses] = useState<PrinterStatus[]>([]);
  const [jobs, setJobs] = useState<PrintJob[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const hasKitchen = !!bridge?.kitchenGet;
  const hasExtra = !!bridge?.extraGet;

  const refreshState = useCallback(() => {
    if (!bridge) return;
    if (bridge.status)
      void bridge
        .status()
        .then(setStatuses)
        .catch(() => setStatuses([]));
    if (bridge.queue)
      void bridge
        .queue()
        .then(setJobs)
        .catch(() => setJobs([]));
  }, [bridge]);

  useEffect(() => {
    if (!open || !bridge) return;
    setError(null);
    void Promise.all([
      bridge.list(),
      bridge.get(),
      bridge.kitchenGet ? bridge.kitchenGet() : Promise.resolve(null),
      bridge.extraGet ? bridge.extraGet() : Promise.resolve(null),
    ])
      .then(([list, config, kitchenConfig, extraConfig]) => {
        setPrinters(list);
        setForm(config);
        setKitchen(kitchenConfig);
        setExtra(extraConfig);
      })
      .catch(setError);
    refreshState();
    // While the window is open the queue and the printers' state stay current.
    const timer = window.setInterval(refreshState, 5000);
    return () => window.clearInterval(timer);
  }, [open, bridge, refreshState]);

  if (!bridge) return null;
  const run = async (action: () => Promise<unknown>, done: string) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      toast(done);
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
      refreshState();
    }
  };
  const text = t.terminalPrinter;
  const statusOf = (role: PrinterRole) =>
    statuses.find((status) => status.role === role);
  const saveAll = async () => {
    const saved = await bridge.set(form!);
    if (saved.deviceName !== form!.deviceName) throw new Error(text.notSaved);
    setForm(saved);
    if (kitchen && bridge.kitchenSet)
      setKitchen(await bridge.kitchenSet(kitchen));
    if (extra && bridge.extraSet) setExtra(await bridge.extraSet(extra));
  };
  return (
    <>
      <Button onClick={() => setOpen(true)}>
        🖨 {hasKitchen ? text.openBoth : text.open}
      </Button>
      <Dialog
        open={open}
        title={hasExtra ? text.titleAll : hasKitchen ? text.titleBoth : text.title}
        onClose={() => setOpen(false)}
        footer={
          <Button
            variant="primary"
            disabled={!form}
            busy={busy}
            onClick={() =>
              void run(async () => {
                await saveAll();
                setOpen(false);
              }, text.saved)
            }
          >
            {text.save}
          </Button>
        }
      >
        <div className="stack">
          <p className="muted">{text.hint}</p>
          {form && (
            <section className="card stack">
              <h3 style={{ margin: 0 }}>🧾 {text.receiptSection}</h3>
              <StatusLine status={statusOf('receipt')} />
              <PrinterFields
                printers={printers}
                form={form}
                onChange={setForm}
                autoLabel={text.auto}
              />
              <div>
                <Button
                  busy={busy}
                  onClick={() =>
                    void run(async () => {
                      await bridge.set(form);
                      await bridge.print('/chek-sinov');
                    }, text.testSent)
                  }
                >
                  {text.test}
                </Button>
              </div>
            </section>
          )}
          {kitchen && (
            <section className="card stack">
              <h3 style={{ margin: 0 }}>🍳 {text.kitchenSection}</h3>
              <p className="muted small">{text.kitchenHint}</p>
              <StatusLine status={statusOf('kitchen')} />
              <PrinterFields
                printers={printers}
                form={kitchen}
                onChange={setKitchen}
                autoLabel={text.kitchenAuto}
              />
              {form &&
                kitchen.auto &&
                form.deviceName === kitchen.deviceName && (
                  <p className="muted small">⚠ {text.samePrinter}</p>
                )}
              <div>
                <Button
                  busy={busy}
                  onClick={() =>
                    void run(async () => {
                      await bridge.kitchenSet!(kitchen);
                      await bridge.kitchenTest!();
                    }, text.testSent)
                  }
                >
                  {text.kitchenTest}
                </Button>
              </div>
            </section>
          )}
          {extra && (
            <section className="card stack">
              <h3 style={{ margin: 0 }}>🥤 {text.extraSection}</h3>
              <p className="muted small">{text.extraHint}</p>
              <StatusLine status={statusOf('extra')} />
              <PrinterFields
                printers={printers}
                form={extra}
                onChange={setExtra}
                autoLabel={text.extraAuto}
              />
              <div>
                <Button
                  busy={busy}
                  onClick={() =>
                    void run(async () => {
                      await bridge.extraSet!(extra);
                      await bridge.extraTest!();
                    }, text.testSent)
                  }
                >
                  {text.extraTest}
                </Button>
              </div>
            </section>
          )}
          {bridge.queue && (
            <section className="card stack">
              <div className="toolbar" style={{ justifyContent: 'space-between' }}>
                <h3 style={{ margin: 0 }}>🗂 {text.queueTitle}</h3>
                <Button size="sm" onClick={refreshState}>
                  {text.refresh}
                </Button>
              </div>
              <p className="muted small">{text.queueHint}</p>
              {jobs.length === 0 ? (
                <p className="muted">{text.queueEmpty}</p>
              ) : (
                <ul className="print-queue">
                  {jobs.slice(0, 30).map((job) => (
                    <li key={job.id}>
                      <div className="toolbar">
                        <strong>
                          {job.number ? `№${job.number} · ` : ''}
                          {job.roleLabel}
                        </strong>
                        <Badge tone={jobTone(job.status)}>
                          {text.jobStatus[job.status]}
                        </Badge>
                        <span className="muted small">
                          {formatDateTime(job.updatedAt)}
                          {job.attempts > 1
                            ? ` · ${job.attempts} ${text.attempts}`
                            : ''}
                        </span>
                        {(job.status === 'FAILED' ||
                          job.status === 'PENDING') &&
                          bridge.retry && (
                            <Button
                              size="sm"
                              busy={busy}
                              onClick={() =>
                                void run(
                                  () => bridge.retry!(job.id),
                                  text.retried,
                                )
                              }
                            >
                              {text.retry}
                            </Button>
                          )}
                      </div>
                      {job.lastError && job.status !== 'DONE' && (
                        <p className="muted small">⚠ {job.lastError}</p>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
          <FormError error={error} />
        </div>
      </Dialog>
    </>
  );
}
