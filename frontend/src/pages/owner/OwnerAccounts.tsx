import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import {
  Badge,
  Button,
  Dialog,
  ErrorState,
  LoadingState,
  SelectField,
  TextField,
  useConfirm,
  useToast,
} from '../../components/ui';
import { t } from '../../i18n';
import { formatDateTime } from '../../lib/format';
import { ownerApi, ownerDownload, ownerPost } from '../../lib/owner';

const a = t.ownerAccounts;

type LoginDevice = {
  id?: string;
  name: string;
  kind: string;
  status: string;
  stage?: string | null;
  remote?: boolean;
  lastUsedAt: string | null;
  requestedAt?: string | null;
  lastIp?: string | null;
};

type Account = {
  activationId: string;
  localId: string;
  customerId: string;
  customer: string;
  restaurant: string | null;
  server: string | null;
  serverVersion: string | null;
  serverSeenAt: string | null;
  username: string;
  displayName: string;
  roles: string[];
  status: string;
  disabledReason: string | null;
  mustChangePassword: boolean | null;
  hasPassword: boolean;
  hasPin: boolean;
  locked: boolean;
  lockedUntil: string | null;
  lastLoginAt: string | null;
  lastActiveAt: string | null;
  lastDevice: string | null;
  devices: LoginDevice[];
  reportedAt: string;
};

type LoginRow = {
  id: string;
  at: string;
  method: string;
  outcome: string;
  reason: string | null;
  username: string | null;
  device: string | null;
  ip: string | null;
};

const deviceTone = (status: string) =>
  status === 'APPROVED'
    ? 'success'
    : status === 'PENDING'
      ? 'warning'
      : status === 'BLOCKED' || status === 'REJECTED'
        ? 'danger'
        : 'neutral';

const statusTone = (status: string) =>
  status === 'ACTIVE'
    ? 'success'
    : status === 'DISABLED'
      ? 'warning'
      : 'danger';

const message = (error: unknown) =>
  error instanceof Error ? error.message : t.common.errorTitle;

/** Owner → Akkauntlar: every employee of every restaurant, without any password. */
export function AccountsTab() {
  const toast = useToast();
  const { confirm, element } = useConfirm();
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [customerId, setCustomerId] = useState('');
  const [deviceStatus, setDeviceStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [temp, setTemp] = useState<{
    username: string;
    password: string;
  } | null>(null);
  const [disabling, setDisabling] = useState<Account | null>(null);
  const [reason, setReason] = useState('');
  const [history, setHistory] = useState<Account | null>(null);

  const params = new URLSearchParams();
  if (q.trim()) params.set('q', q.trim());
  if (status) params.set('status', status);
  if (customerId) params.set('customerId', customerId);
  if (deviceStatus) params.set('deviceStatus', deviceStatus);
  const search = params.toString();

  const query = useQuery({
    queryKey: ['owner', 'accounts', search],
    queryFn: () =>
      ownerApi<{
        accounts: Account[];
        customers: { id: string; name: string }[];
      }>(`/accounts${search ? `?${search}` : ''}`),
    refetchInterval: 60_000,
  });

  const base = (row: Account) =>
    `/devices/${row.activationId}/staff/${encodeURIComponent(row.localId)}`;

  const run = async (action: () => Promise<unknown>, done = a.queued) => {
    setBusy(true);
    try {
      await action();
      toast(done, 'success');
      await query.refetch();
      return true;
    } catch (error) {
      toast(message(error), 'error');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const reset = async (row: Account) => {
    if (!(await confirm(a.confirmReset.replace('{name}', row.displayName))))
      return;
    setBusy(true);
    try {
      const result = await ownerPost<{ temporaryPassword: string }>(
        `${base(row)}/reset-password`,
      );
      setTemp({ username: row.username, password: result.temporaryPassword });
      await query.refetch();
    } catch (error) {
      toast(message(error), 'error');
    } finally {
      setBusy(false);
    }
  };

  const deviceAction = async (
    row: Account,
    device: LoginDevice,
    action: 'revoke' | 'block' | 'reopen',
  ) => {
    if (!device.id) return;
    if (
      !(await confirm(
        a.confirmDevice
          .replace('{device}', device.name)
          .replace('{action}', a.action[action]),
      ))
    )
      return;
    await run(() =>
      ownerPost(`${base(row)}/login-devices/${device.id}`, { action }),
    );
  };

  return (
    <div className="stack">
      {element}
      <section className="card stack">
        <div>
          <h2>{a.title}</h2>
          <p className="muted small">{a.subtitle}</p>
        </div>
        <p className="small">
          <Badge tone="accent">🔒</Badge> {a.privacy}
        </p>
        <div className="form-grid">
          <TextField
            label={t.common.search}
            placeholder={a.search}
            value={q}
            onChange={(event) => setQ(event.target.value)}
          />
          <SelectField
            label={a.col.place}
            value={customerId}
            onChange={(event) => setCustomerId(event.target.value)}
          >
            <option value="">{a.allCustomers}</option>
            {query.data?.customers.map((customer) => (
              <option key={customer.id} value={customer.id}>
                {customer.name}
              </option>
            ))}
          </SelectField>
          <SelectField
            label={a.col.status}
            value={status}
            onChange={(event) => setStatus(event.target.value)}
          >
            <option value="">{a.allStatuses}</option>
            {Object.entries(a.filter).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </SelectField>
          <SelectField
            label={a.col.devices}
            value={deviceStatus}
            onChange={(event) => setDeviceStatus(event.target.value)}
          >
            <option value="">{a.allDevices}</option>
            {Object.entries(a.deviceStatus).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </SelectField>
        </div>
        <div className="toolbar">
          <span className="grow muted small">
            {query.data
              ? a.count.replace('{count}', String(query.data.accounts.length))
              : ''}
          </span>
          <Button
            size="sm"
            onClick={() =>
              void ownerDownload(
                `/accounts/export${search ? `?${search}` : ''}`,
                `kirish-hisoboti-${new Date().toISOString().slice(0, 10)}.csv`,
              ).catch((error) => toast(message(error), 'error'))
            }
          >
            {a.export}
          </Button>
        </div>
        <p className="muted small">{a.exportHint}</p>
      </section>

      {query.isPending ? (
        <LoadingState />
      ) : query.error ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : query.data.accounts.length === 0 ? (
        <p className="muted">{a.empty}</p>
      ) : (
        <div className="table-wrap card">
          <table className="table">
            <thead>
              <tr>
                <th>{a.col.person}</th>
                <th>{a.col.place}</th>
                <th>{a.col.roles}</th>
                <th>{a.col.status}</th>
                <th>{a.col.devices}</th>
                <th>{a.col.last}</th>
                <th>{a.col.actions}</th>
              </tr>
            </thead>
            <tbody>
              {query.data.accounts.map((row) => {
                const deleted = row.status === 'DELETED';
                return (
                  <tr key={`${row.activationId}:${row.localId}`}>
                    <td>
                      <strong>{row.displayName}</strong>
                      <div className="muted small">{row.username}</div>
                    </td>
                    <td className="small">
                      {row.customer}
                      {row.restaurant && (
                        <div className="muted">{row.restaurant}</div>
                      )}
                      <div className="muted">
                        {a.server
                          .replace('{name}', row.server ?? '—')
                          .replace('{version}', row.serverVersion ?? '—')}
                      </div>
                    </td>
                    <td className="small">{row.roles.join(', ') || '—'}</td>
                    <td className="small">
                      <Badge tone={statusTone(row.status)}>
                        {a.filter[row.status] ?? row.status}
                      </Badge>
                      {row.locked && (
                        <div>
                          <Badge tone="danger">{a.locked}</Badge>
                        </div>
                      )}
                      {row.mustChangePassword && (
                        <div>
                          <Badge tone="warning">{a.mustChange}</Badge>
                        </div>
                      )}
                      {row.disabledReason && row.status !== 'ACTIVE' && (
                        <div className="muted">
                          {a.disabledBecause.replace(
                            '{reason}',
                            row.disabledReason,
                          )}
                        </div>
                      )}
                    </td>
                    <td className="small">
                      {row.devices.length === 0
                        ? '—'
                        : row.devices.map((device, index) => (
                            <div key={device.id ?? index} className="stack-xs">
                              <span>
                                {device.name}{' '}
                                <Badge tone={deviceTone(device.status)}>
                                  {a.deviceStatus[device.status] ??
                                    device.status}
                                </Badge>
                                {device.remote && (
                                  <span className="muted"> · {a.remote}</span>
                                )}
                              </span>
                              {device.id && !deleted && (
                                <span className="toolbar">
                                  {(device.status === 'APPROVED' ||
                                    device.status === 'PENDING') && (
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      disabled={busy}
                                      onClick={() =>
                                        void deviceAction(row, device, 'revoke')
                                      }
                                    >
                                      {a.action.revoke}
                                    </Button>
                                  )}
                                  {device.status !== 'BLOCKED' && (
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      disabled={busy}
                                      onClick={() =>
                                        void deviceAction(row, device, 'block')
                                      }
                                    >
                                      {a.action.block}
                                    </Button>
                                  )}
                                  {(device.status === 'BLOCKED' ||
                                    device.status === 'REJECTED') && (
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      disabled={busy}
                                      onClick={() =>
                                        void deviceAction(row, device, 'reopen')
                                      }
                                    >
                                      {a.action.reopen}
                                    </Button>
                                  )}
                                </span>
                              )}
                            </div>
                          ))}
                    </td>
                    <td className="small">
                      {formatDateTime(row.lastLoginAt)}
                      <div className="muted">
                        {formatDateTime(row.lastActiveAt)}
                      </div>
                      {row.lastDevice && (
                        <div className="muted">{row.lastDevice}</div>
                      )}
                    </td>
                    <td>
                      {!deleted && (
                        <div className="stack-xs">
                          <Button
                            size="sm"
                            disabled={busy}
                            onClick={() => void reset(row)}
                          >
                            {a.action.reset}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            onClick={async () => {
                              if (
                                !(await confirm(
                                  a.confirmSessions.replace(
                                    '{name}',
                                    row.displayName,
                                  ),
                                ))
                              )
                                return;
                              await run(() =>
                                ownerPost(`${base(row)}/revoke-sessions`),
                              );
                            }}
                          >
                            {a.action.sessions}
                          </Button>
                          {row.locked && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={busy}
                              onClick={() =>
                                void run(() => ownerPost(`${base(row)}/unlock`))
                              }
                            >
                              {a.action.unlock}
                            </Button>
                          )}
                          {row.status === 'ACTIVE' ? (
                            <Button
                              size="sm"
                              variant="danger"
                              disabled={busy}
                              onClick={() => {
                                setReason('');
                                setDisabling(row);
                              }}
                            >
                              {a.action.disable}
                            </Button>
                          ) : (
                            <Button
                              size="sm"
                              disabled={busy}
                              onClick={async () => {
                                if (
                                  !(await confirm(
                                    a.confirmEnable.replace(
                                      '{name}',
                                      row.displayName,
                                    ),
                                  ))
                                )
                                  return;
                                await run(() =>
                                  ownerPost(`${base(row)}/status`, {
                                    enable: true,
                                  }),
                                );
                              }}
                            >
                              {a.action.enable}
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => setHistory(row)}
                          >
                            {a.action.history}
                          </Button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <Dialog
        open={temp !== null}
        title={a.tempTitle}
        onClose={() => setTemp(null)}
        footer={
          <Button variant="primary" onClick={() => setTemp(null)}>
            {a.tempDone}
          </Button>
        }
      >
        {temp && (
          <div className="stack">
            <p className="form-error">{a.tempWarning}</p>
            <p className="small">
              {a.tempUser.replace('{username}', temp.username)}
            </p>
            <div className="toolbar">
              <code
                className="grow"
                style={{ fontSize: '1.4rem', letterSpacing: '0.08em' }}
              >
                {temp.password}
              </code>
              <Button
                size="sm"
                onClick={() =>
                  void navigator.clipboard
                    .writeText(temp.password)
                    .then(() => toast(a.copied, 'success'))
                    .catch(() => undefined)
                }
              >
                {a.copy}
              </Button>
            </div>
          </div>
        )}
      </Dialog>

      <Dialog
        open={disabling !== null}
        title={`${a.action.disable}: ${disabling?.displayName ?? ''}`}
        onClose={() => setDisabling(null)}
        footer={
          <>
            <Button onClick={() => setDisabling(null)}>
              {t.common.cancel}
            </Button>
            <Button
              variant="danger"
              busy={busy}
              disabled={!reason.trim()}
              onClick={async () => {
                const row = disabling;
                if (!row || !reason.trim()) return;
                if (
                  await run(() =>
                    ownerPost(`${base(row)}/status`, {
                      enable: false,
                      reason: reason.trim(),
                    }),
                  )
                )
                  setDisabling(null);
              }}
            >
              {a.action.disable}
            </Button>
          </>
        }
      >
        <TextField
          label={a.reasonTitle}
          hint={a.reasonRequired}
          placeholder={a.reasonPlaceholder}
          maxLength={300}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
      </Dialog>

      {history && (
        <HistoryDialog account={history} onClose={() => setHistory(null)} />
      )}
    </div>
  );
}

function HistoryDialog({
  account,
  onClose,
}: {
  account: Account;
  onClose: () => void;
}) {
  const s = t.owner.devices.staff;
  const query = useQuery({
    queryKey: ['owner', 'staff', account.activationId, false],
    queryFn: () =>
      ownerApi<{ logins: LoginRow[] }>(
        `/devices/${account.activationId}/staff`,
      ),
  });
  const rows =
    query.data?.logins.filter(
      (event) =>
        event.username?.toLowerCase() === account.username.toLowerCase(),
    ) ?? [];
  return (
    <Dialog
      open
      wide
      title={a.historyTitle.replace('{name}', account.displayName)}
      onClose={onClose}
      footer={<Button onClick={onClose}>{t.common.close}</Button>}
    >
      {query.isPending ? (
        <LoadingState />
      ) : query.error ? (
        <p className="form-error">{message(query.error)}</p>
      ) : rows.length === 0 ? (
        <p className="muted">{a.noHistory}</p>
      ) : (
        <ul className="ops-list">
          {rows.map((event) => (
            <li key={event.id} className="ops-item">
              <div className="grow small">
                {s.method[event.method] ?? event.method}
                {event.reason
                  ? ` · ${s.reason[event.reason] ?? event.reason}`
                  : ''}
                <div className="muted">
                  {formatDateTime(event.at)} · {event.device ?? '—'} ·{' '}
                  {event.ip ?? '—'}
                </div>
              </div>
              <Badge tone={event.outcome === 'SUCCESS' ? 'success' : 'danger'}>
                {s.outcome[event.outcome as keyof typeof s.outcome] ??
                  event.outcome}
              </Badge>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
