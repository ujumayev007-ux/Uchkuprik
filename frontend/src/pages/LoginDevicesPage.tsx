import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  EmptyState,
  ErrorState,
  FormError,
  LoadingState,
  PageHeader,
  SelectField,
  TextField,
  useConfirm,
  useToast,
} from '../components/ui';
import { useMe } from '../auth/session';
import { t } from '../i18n';
import { api, errorMessage, patch, post } from '../lib/api';
import { formatDateTime } from '../lib/format';

// Response time for a sign-in request: 15 minutes to 1 year (the server checks too).
export const TTL_MIN = 15;
export const TTL_MAX = 365 * 24 * 60;
type TtlUnit = 'minute' | 'hour' | 'day';
const TTL_UNIT: Record<TtlUnit, number> = { minute: 1, hour: 60, day: 1440 };
export function splitTtl(minutes: number): { value: number; unit: TtlUnit } {
  if (minutes % 1440 === 0) return { value: minutes / 1440, unit: 'day' };
  if (minutes % 60 === 0) return { value: minutes / 60, unit: 'hour' };
  return { value: minutes, unit: 'minute' };
}

type Status =
  'PENDING' | 'APPROVED' | 'REJECTED' | 'REVOKED' | 'EXPIRED' | 'BLOCKED';

type LoginDevice = {
  id: string;
  userId: string;
  userName: string;
  username: string;
  name: string;
  kind: string;
  status: Status;
  stage: 'ADMIN' | 'OWNER' | null;
  remote: boolean;
  requestNonce: string | null;
  requestedAt: string | null;
  expiresAt: string | null;
  approvedAt: string | null;
  approvedVia: string | null;
  adminApprovedAt: string | null;
  decisionReason: string | null;
  ownerNote: string | null;
  roles: string[];
  isOwnerUser: boolean;
  lastUsedAt: string | null;
  lastIp: string | null;
  activeSessions: number;
};

type Listing = {
  viewer: 'owner' | 'admin';
  ttlMinutes: number;
  policy: {
    ownerApproval: 'ALL' | 'ROLES' | 'REMOTE_ONLY';
    ownerRoleIds: string[];
    remoteAccess: boolean;
  };
  roles: { id: string; name: string }[];
  currentDeviceId: string | null;
  devices: LoginDevice[];
};

const text = t.loginDevices;
export const loginDevicesKey = ['login-devices'];

const kindIcon = (kind: string) =>
  kind === 'PHONE'
    ? '📱'
    : kind === 'TABLET'
      ? '📲'
      : kind === 'DESKTOP'
        ? '🖥'
        : '🌐';

const tone = (status: Status) =>
  status === 'APPROVED'
    ? 'success'
    : status === 'PENDING'
      ? 'warning'
      : status === 'REJECTED' || status === 'BLOCKED'
        ? 'danger'
        : 'neutral';

/** "30 daqiqa", "2 soat", "7 kun". */
export function ttlText(minutes: number) {
  const { value, unit } = splitTtl(minutes);
  return `${value} ${text.ttlUnits[unit]}`;
}

/** Sign-ins from new computers and phones: Admin first, then the Owner when required. */
export function LoginDevicesPage() {
  const { data: me } = useMe();
  const client = useQueryClient();
  const toast = useToast();
  const { confirm, element: confirmElement } = useConfirm();
  const query = useQuery({
    queryKey: loginDevicesKey,
    queryFn: () => api<Listing>('/auth/login-devices'),
    refetchInterval: 20_000,
  });
  const [renaming, setRenaming] = useState<LoginDevice | null>(null);
  const [name, setName] = useState('');
  const [noting, setNoting] = useState<LoginDevice | null>(null);
  const [note, setNote] = useState('');
  const [reason, setReason] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [ttl, setTtl] = useState('');
  const [ttlUnit, setTtlUnit] = useState<TtlUnit>('minute');
  const [policy, setPolicy] = useState<Listing['policy'] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (query.data && ttl === '') {
      const shown = splitTtl(query.data.ttlMinutes);
      setTtl(String(shown.value));
      setTtlUnit(shown.unit);
    }
    if (query.data && !policy) setPolicy(query.data.policy);
  }, [query.data, ttl, policy]);

  if (query.isLoading) return <LoadingState />;
  if (query.error)
    return <ErrorState error={query.error} onRetry={() => query.refetch()} />;
  const data = query.data!;
  const isOwner = data.viewer === 'owner';
  // An Admin answers only requests waiting at the Admin stage.
  const answerable = (device: LoginDevice) =>
    device.status === 'PENDING' &&
    !!device.requestNonce &&
    (isOwner || device.stage === 'ADMIN');
  const pending = data.devices.filter((device) => device.status === 'PENDING');
  const approved = data.devices.filter(
    (device) => device.status === 'APPROVED',
  );
  const others = data.devices.filter(
    (device) => device.status !== 'PENDING' && device.status !== 'APPROVED',
  );
  const chosen = pending.filter(
    (device) => selected.has(device.id) && answerable(device),
  );

  const refresh = async () => {
    await client.invalidateQueries({ queryKey: loginDevicesKey });
    await client.invalidateQueries({ queryKey: ['login-devices-pending'] });
  };
  const run = async (
    id: string,
    action: () => Promise<unknown>,
    done: string | (() => string),
  ) => {
    setBusy(id);
    setError(null);
    try {
      await action();
      toast(typeof done === 'function' ? done() : done);
    } catch (caught) {
      setError(caught);
      toast(errorMessage(caught), 'error');
    } finally {
      setBusy(null);
      await refresh();
    }
  };
  const label = (device: LoginDevice, template: string) =>
    template
      .replace('{device}', device.name)
      .replace('{employee}', device.userName);
  const reasonBody = () => (reason.trim() ? { reason: reason.trim() } : {});

  const approve = (device: LoginDevice) => {
    let result: { status?: string } = {};
    return run(
      device.id,
      async () => {
        result = await post<{ status: string }>(
          `/auth/login-devices/${device.id}/approve`,
          { requestNonce: device.requestNonce, ...reasonBody() },
        );
      },
      () =>
        result.status === 'PENDING' ? text.approvedToOwner : text.approved,
    );
  };

  const bulk = async (action: 'approve' | 'reject') => {
    if (!chosen.length) return;
    if (
      action === 'reject' &&
      !(await confirm(
        text.bulkReject.replace('{count}', String(chosen.length)),
      ))
    )
      return;
    let summary = { ok: 0, failed: 0 };
    await run(
      'bulk',
      async () => {
        const result = await post<{ results: { ok: boolean }[] }>(
          '/auth/login-devices/bulk',
          {
            action,
            ...reasonBody(),
            items: chosen.map((device) => ({
              id: device.id,
              requestNonce: device.requestNonce,
            })),
          },
        );
        summary = {
          ok: result.results.filter((row) => row.ok).length,
          failed: result.results.filter((row) => !row.ok).length,
        };
        setSelected(new Set());
      },
      () =>
        text.bulkDone
          .replace('{ok}', String(summary.ok))
          .replace('{failed}', String(summary.failed)),
    );
  };

  const row = (device: LoginDevice) => (
    <tr key={device.id}>
      {device.status === 'PENDING' && (
        <td data-label={text.select}>
          {answerable(device) && (
            <input
              type="checkbox"
              aria-label={text.select}
              checked={selected.has(device.id)}
              onChange={(event) => {
                const next = new Set(selected);
                if (event.target.checked) next.add(device.id);
                else next.delete(device.id);
                setSelected(next);
              }}
            />
          )}
        </td>
      )}
      <td data-label={text.employee}>
        <strong>{device.userName}</strong>
        <small className="muted block">{device.username}</small>
        {device.roles.length > 0 && (
          <small className="muted block">
            {text.roles}: {device.roles.join(', ')}
          </small>
        )}
      </td>
      <td data-label={text.device}>
        <span aria-hidden="true">{kindIcon(device.kind)} </span>
        {device.name}
        <small className="muted block">
          {text.kinds[device.kind] ?? device.kind}
        </small>
        {device.id === data.currentDeviceId && (
          <>
            {' '}
            <Badge tone="accent">{text.thisDevice}</Badge>
          </>
        )}
        {device.remote && (
          <>
            {' '}
            <Badge tone="warning">{text.remoteBadge}</Badge>
          </>
        )}
        {device.approvedVia && device.status === 'APPROVED' && (
          <small className="muted block">
            {text.via[device.approvedVia] ?? device.approvedVia}
          </small>
        )}
        {device.ownerNote && (
          <small className="muted block">
            {text.note}: {device.ownerNote}
          </small>
        )}
      </td>
      <td data-label={text.ip}>
        {device.lastIp ?? '—'}
        <small className="muted block">
          {device.remote ? text.networkRemote : text.networkLocal}
        </small>
      </td>
      <td data-label={t.common.status}>
        <Badge tone={tone(device.status)}>
          {device.status === 'PENDING' && device.stage
            ? text.stage[device.stage]
            : text.status[device.status]}
        </Badge>
        {device.status === 'PENDING' && (
          <small className="muted block">
            {text.expires}: {formatDateTime(device.expiresAt)}
          </small>
        )}
        {device.adminApprovedAt && device.status === 'PENDING' && (
          <small className="muted block">
            {text.adminApproved}: {formatDateTime(device.adminApprovedAt)}
          </small>
        )}
        {device.decisionReason && (
          <small className="muted block">
            {text.reason}: {device.decisionReason}
          </small>
        )}
      </td>
      <td data-label={text.lastUsed}>
        {device.status === 'APPROVED'
          ? `${formatDateTime(device.lastUsedAt)} · ${text.sessions}: ${device.activeSessions}`
          : formatDateTime(device.requestedAt)}
      </td>
      <td data-label={t.common.actions}>
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            justifyContent: 'flex-end',
            gap: 6,
          }}
        >
          {answerable(device) && (
            <>
              <Button
                variant="primary"
                busy={busy === device.id}
                onClick={() => approve(device)}
              >
                {text.approve}
              </Button>
              <Button
                variant="danger"
                disabled={busy === device.id}
                onClick={async () => {
                  if (!(await confirm(label(device, text.confirmReject))))
                    return;
                  await run(
                    device.id,
                    () =>
                      post(`/auth/login-devices/${device.id}/reject`, {
                        requestNonce: device.requestNonce,
                        ...reasonBody(),
                      }),
                    text.rejected,
                  );
                }}
              >
                {text.reject}
              </Button>
            </>
          )}
          {device.status === 'APPROVED' && (
            <>
              <Button
                onClick={() => {
                  setRenaming(device);
                  setName(device.name);
                }}
              >
                {text.rename}
              </Button>
              <Button
                disabled={busy === device.id || device.activeSessions === 0}
                onClick={async () => {
                  if (!(await confirm(label(device, text.confirmEnd)))) return;
                  let ended = 0;
                  await run(
                    device.id,
                    async () => {
                      ended = (
                        await post<{ sessionsEnded: number }>(
                          `/auth/login-devices/${device.id}/end-sessions`,
                        )
                      ).sessionsEnded;
                    },
                    () => text.sessionsEnded.replace('{count}', String(ended)),
                  );
                }}
              >
                {text.endSessions}
              </Button>
              <Button
                variant="danger"
                disabled={busy === device.id}
                onClick={async () => {
                  if (!(await confirm(label(device, text.confirmRevoke))))
                    return;
                  await run(
                    device.id,
                    () =>
                      post(
                        `/auth/login-devices/${device.id}/revoke`,
                        reasonBody(),
                      ),
                    text.revoked,
                  );
                }}
              >
                {text.revoke}
              </Button>
            </>
          )}
          {device.status === 'REJECTED' && (
            <Button
              disabled={busy === device.id}
              onClick={() =>
                run(
                  device.id,
                  () => post(`/auth/login-devices/${device.id}/reopen`),
                  text.forgotten,
                )
              }
            >
              {text.forget}
            </Button>
          )}
          {isOwner && device.status === 'BLOCKED' && (
            <Button
              disabled={busy === device.id}
              onClick={() =>
                run(
                  device.id,
                  () => post(`/auth/login-devices/${device.id}/reopen`),
                  text.unblocked,
                )
              }
            >
              {text.unblock}
            </Button>
          )}
          {isOwner && device.status !== 'BLOCKED' && (
            <Button
              variant="danger"
              disabled={busy === device.id}
              onClick={async () => {
                if (!(await confirm(label(device, text.confirmBlock)))) return;
                await run(
                  device.id,
                  () =>
                    post(
                      `/auth/login-devices/${device.id}/block`,
                      reasonBody(),
                    ),
                  text.blocked,
                );
              }}
            >
              {text.block}
            </Button>
          )}
          {isOwner && (
            <Button
              onClick={() => {
                setNoting(device);
                setNote(device.ownerNote ?? '');
              }}
            >
              {text.note}
            </Button>
          )}
        </div>
      </td>
    </tr>
  );

  const table = (rows: LoginDevice[], withSelect = false) => (
    <div className="table-wrap">
      <table className="table ld-table">
        <thead>
          <tr>
            {withSelect && <th>{text.select}</th>}
            <th>{text.employee}</th>
            <th>{text.device}</th>
            <th>{text.ip}</th>
            <th>{t.common.status}</th>
            <th>{text.lastUsed}</th>
            <th className="right">{t.common.actions}</th>
          </tr>
        </thead>
        <tbody>{rows.map(row)}</tbody>
      </table>
    </div>
  );

  const savePolicy = (next: Partial<Listing['policy']>, done: string) =>
    run(
      'policy',
      async () => {
        await api('/auth/login-devices/settings', {
          method: 'PUT',
          body: next,
        });
        setPolicy((old) => (old ? { ...old, ...next } : old));
      },
      done,
    );

  return (
    <div className="page stack">
      <PageHeader
        title={text.title}
        subtitle={
          me
            ? `${text.restaurant}: ${me.tenant.name} · ${text.subtitle}`
            : text.subtitle
        }
      />
      {!isOwner && <p className="muted">{text.adminView}</p>}
      <p className="muted">{text.roleNote}</p>
      <FormError error={error} />
      <section className="card stack">
        <h2>{text.pendingTitle}</h2>
        {pending.length ? (
          <>
            <TextField
              label={text.reasonLabel}
              value={reason}
              maxLength={300}
              onChange={(event) => setReason(event.target.value)}
            />
            {chosen.length > 0 && (
              <div className="row">
                <Button
                  variant="primary"
                  busy={busy === 'bulk'}
                  onClick={() => bulk('approve')}
                >
                  {text.bulkApprove.replace('{count}', String(chosen.length))}
                </Button>
                <Button
                  variant="danger"
                  disabled={busy === 'bulk'}
                  onClick={() => bulk('reject')}
                >
                  {text.bulkReject.replace('{count}', String(chosen.length))}
                </Button>
              </div>
            )}
            {table(pending, true)}
          </>
        ) : (
          <EmptyState title={text.noPending} />
        )}
      </section>
      <section className="card stack">
        <h2>{text.approvedTitle}</h2>
        {approved.length ? (
          table(approved)
        ) : (
          <EmptyState title={text.noApproved} />
        )}
      </section>
      {others.length > 0 && (
        <section className="card stack">
          <h2>{text.otherTitle}</h2>
          {table(others)}
        </section>
      )}
      {isOwner && policy && (
        <section className="card stack">
          <h2>{text.policyTitle}</h2>
          <p className="muted">{text.policyHint}</p>
          <SelectField
            label={text.policyTitle}
            value={policy.ownerApproval}
            onChange={(event) =>
              setPolicy({
                ...policy,
                ownerApproval: event.target
                  .value as Listing['policy']['ownerApproval'],
              })
            }
          >
            {(['ALL', 'ROLES', 'REMOTE_ONLY'] as const).map((key) => (
              <option key={key} value={key}>
                {text.policy[key]}
              </option>
            ))}
          </SelectField>
          {policy.ownerApproval === 'ROLES' && (
            <fieldset className="stack">
              <legend>{text.policyRoles}</legend>
              {data.roles.map((role) => (
                <Checkbox
                  key={role.id}
                  label={role.name}
                  checked={policy.ownerRoleIds.includes(role.id)}
                  onChange={(value) =>
                    setPolicy({
                      ...policy,
                      ownerRoleIds: value
                        ? [...policy.ownerRoleIds, role.id]
                        : policy.ownerRoleIds.filter((id) => id !== role.id),
                    })
                  }
                />
              ))}
            </fieldset>
          )}
          <div className="row">
            <Button
              busy={busy === 'policy'}
              onClick={() =>
                savePolicy(
                  {
                    ownerApproval: policy.ownerApproval,
                    ownerRoleIds: policy.ownerRoleIds,
                  },
                  text.policySaved,
                )
              }
            >
              {text.save}
            </Button>
          </div>
        </section>
      )}
      {isOwner && policy && (
        <section className="card stack">
          <div className="toolbar">
            <h2>{text.remoteTitle}</h2>
            <Badge tone={policy.remoteAccess ? 'warning' : 'neutral'}>
              {policy.remoteAccess ? text.remoteOn : text.remoteOff}
            </Badge>
          </div>
          <p className="muted">{text.remoteHint}</p>
          <div className="row">
            <Button
              variant={policy.remoteAccess ? 'danger' : 'primary'}
              busy={busy === 'policy'}
              onClick={async () => {
                if (
                  !policy.remoteAccess &&
                  !(await confirm(text.confirmRemote))
                )
                  return;
                await savePolicy(
                  { remoteAccess: !policy.remoteAccess },
                  text.remoteSaved,
                );
              }}
            >
              {policy.remoteAccess ? text.remoteDisable : text.remoteEnable}
            </Button>
          </div>
        </section>
      )}
      {isOwner && (
        <section className="card stack">
          <p>
            <strong>
              {text.ttlCurrent.replace('{value}', ttlText(data.ttlMinutes))}
            </strong>
          </p>
          <form
            className="row"
            onSubmit={async (event) => {
              event.preventDefault();
              const ttlMinutes = Math.round(Number(ttl) * TTL_UNIT[ttlUnit]);
              if (
                !Number.isFinite(ttlMinutes) ||
                ttlMinutes < TTL_MIN ||
                ttlMinutes > TTL_MAX
              ) {
                toast(text.ttlRange, 'error');
                return;
              }
              await run(
                'ttl',
                () =>
                  api('/auth/login-devices/settings', {
                    method: 'PUT',
                    body: { ttlMinutes },
                  }),
                text.ttlSaved,
              );
            }}
          >
            <TextField
              label={text.ttlLabel}
              hint={text.ttlHint}
              type="number"
              min={1}
              max={Math.floor(TTL_MAX / TTL_UNIT[ttlUnit])}
              step="any"
              value={ttl}
              onChange={(event) => setTtl(event.target.value)}
              required
            />
            <SelectField
              label={text.ttlUnitLabel}
              value={ttlUnit}
              onChange={(event) => setTtlUnit(event.target.value as TtlUnit)}
            >
              <option value="minute">{text.ttlUnits.minute}</option>
              <option value="hour">{text.ttlUnits.hour}</option>
              <option value="day">{text.ttlUnits.day}</option>
            </SelectField>
            <Button type="submit" busy={busy === 'ttl'}>
              {text.save}
            </Button>
          </form>
          <p className="muted">{text.recovery}</p>
        </section>
      )}
      <Dialog
        open={renaming !== null}
        title={text.renameTitle}
        onClose={() => setRenaming(null)}
        footer={
          <Button
            variant="primary"
            busy={busy === renaming?.id}
            onClick={async () => {
              const device = renaming!;
              await run(
                device.id,
                () =>
                  patch(`/auth/login-devices/${device.id}`, {
                    name: name.trim(),
                  }),
                text.renamed,
              );
              setRenaming(null);
            }}
            disabled={!name.trim()}
          >
            {text.save}
          </Button>
        }
      >
        <TextField
          label={text.nameLabel}
          value={name}
          maxLength={80}
          onChange={(event) => setName(event.target.value)}
        />
      </Dialog>
      <Dialog
        open={noting !== null}
        title={text.noteTitle}
        onClose={() => setNoting(null)}
        footer={
          <Button
            variant="primary"
            busy={busy === noting?.id}
            onClick={async () => {
              const device = noting!;
              await run(
                device.id,
                () =>
                  patch(`/auth/login-devices/${device.id}`, {
                    ownerNote: note.trim() || null,
                  }),
                text.noteSaved,
              );
              setNoting(null);
            }}
          >
            {text.save}
          </Button>
        }
      >
        <TextField
          label={text.note}
          value={note}
          maxLength={300}
          onChange={(event) => setNote(event.target.value)}
        />
      </Dialog>
      {confirmElement}
    </div>
  );
}

/** Banner for the Owner / Admin while sign-in requests wait for their answer. */
export function LoginDevicesBanner({ onOpen }: { onOpen: () => void }) {
  const query = useQuery({
    queryKey: ['login-devices-pending'],
    queryFn: () => api<{ pending: number }>('/auth/login-devices/pending'),
    refetchInterval: 20_000,
    retry: false,
  });
  const count = query.data?.pending ?? 0;
  if (!count) return null;
  return (
    <div className="billing-banner warning" role="status">
      <span>{text.banner.replace('{count}', String(count))}</span>
      <Button size="sm" variant="primary" onClick={onOpen}>
        {text.open}
      </Button>
    </div>
  );
}
