import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import {
  Badge,
  Button,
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
import { t } from '../i18n';
import { api, patch, post } from '../lib/api';
import { formatDateTime } from '../lib/format';

// Response time for a sign-in request: 15 minutes to 1 year (the server checks too).
const TTL_MIN = 15;
const TTL_MAX = 365 * 24 * 60;
type TtlUnit = 'minute' | 'hour' | 'day';
const TTL_UNIT: Record<TtlUnit, number> = { minute: 1, hour: 60, day: 1440 };
function splitTtl(minutes: number): { value: number; unit: TtlUnit } {
  if (minutes % 1440 === 0) return { value: minutes / 1440, unit: 'day' };
  if (minutes % 60 === 0) return { value: minutes / 60, unit: 'hour' };
  return { value: minutes, unit: 'minute' };
}

type LoginDevice = {
  id: string;
  userId: string;
  userName: string;
  username: string;
  name: string;
  kind: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'REVOKED' | 'EXPIRED';
  requestNonce: string | null;
  requestedAt: string | null;
  expiresAt: string | null;
  approvedAt: string | null;
  approvedVia: string | null;
  lastUsedAt: string | null;
  lastIp: string | null;
  activeSessions: number;
};

type Listing = {
  ttlMinutes: number;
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

const tone = (status: LoginDevice['status']) =>
  status === 'APPROVED'
    ? 'success'
    : status === 'PENDING'
      ? 'warning'
      : status === 'REJECTED'
        ? 'danger'
        : 'neutral';

/** Restaurant Owner: approve sign-ins from new computers and phones, manage the approved ones. */
export function LoginDevicesPage() {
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
  const [ttl, setTtl] = useState('');
  const [ttlUnit, setTtlUnit] = useState<TtlUnit>('minute');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (query.data && ttl === '') {
      const shown = splitTtl(query.data.ttlMinutes);
      setTtl(String(shown.value));
      setTtlUnit(shown.unit);
    }
  }, [query.data, ttl]);

  if (query.isLoading) return <LoadingState />;
  if (query.error)
    return <ErrorState error={query.error} onRetry={() => query.refetch()} />;
  const data = query.data!;
  const pending = data.devices.filter((device) => device.status === 'PENDING');
  const approved = data.devices.filter(
    (device) => device.status === 'APPROVED',
  );
  const others = data.devices.filter(
    (device) => device.status !== 'PENDING' && device.status !== 'APPROVED',
  );

  const run = async (
    id: string,
    action: () => Promise<unknown>,
    done: string,
  ) => {
    setBusy(id);
    setError(null);
    try {
      await action();
      toast(done);
    } catch (caught) {
      setError(caught);
      toast(
        caught instanceof Error ? caught.message : t.common.errorTitle,
        'error',
      );
    } finally {
      setBusy(null);
      await client.invalidateQueries({ queryKey: loginDevicesKey });
      await client.invalidateQueries({ queryKey: ['login-devices-pending'] });
    }
  };
  const label = (device: LoginDevice, template: string) =>
    template
      .replace('{device}', device.name)
      .replace('{employee}', device.userName);

  const row = (device: LoginDevice) => (
    <tr key={device.id}>
      <td>
        <strong>{device.userName}</strong>
        <small className="muted block">{device.username}</small>
      </td>
      <td>
        <span aria-hidden="true">{kindIcon(device.kind)} </span>
        {device.name}
        {device.id === data.currentDeviceId && (
          <>
            {' '}
            <Badge tone="accent">{text.thisDevice}</Badge>
          </>
        )}
        {device.approvedVia && device.status === 'APPROVED' && (
          <small className="muted block">
            {text.via[device.approvedVia] ?? device.approvedVia}
          </small>
        )}
      </td>
      <td>{device.lastIp ?? '—'}</td>
      <td>
        <Badge tone={tone(device.status)}>{text.status[device.status]}</Badge>
        {device.status === 'PENDING' && (
          <small className="muted block">
            {text.expires}: {formatDateTime(device.expiresAt)}
          </small>
        )}
      </td>
      <td>
        {device.status === 'APPROVED'
          ? `${formatDateTime(device.lastUsedAt)} · ${text.sessions}: ${device.activeSessions}`
          : formatDateTime(device.requestedAt)}
      </td>
      <td>
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            justifyContent: 'flex-end',
            gap: 6,
            minWidth: 200,
          }}
        >
          {device.status === 'PENDING' && device.requestNonce && (
            <>
              <Button
                variant="primary"
                busy={busy === device.id}
                onClick={() =>
                  run(
                    device.id,
                    () =>
                      post(`/auth/login-devices/${device.id}/approve`, {
                        requestNonce: device.requestNonce,
                      }),
                    text.approved,
                  )
                }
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
                  await run(
                    device.id,
                    async () => {
                      const result = await post<{ sessionsEnded: number }>(
                        `/auth/login-devices/${device.id}/end-sessions`,
                      );
                      toast(
                        text.sessionsEnded.replace(
                          '{count}',
                          String(result.sessionsEnded),
                        ),
                      );
                    },
                    text.sessionsEnded.replace(
                      '{count}',
                      String(device.activeSessions),
                    ),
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
                    () => post(`/auth/login-devices/${device.id}/revoke`),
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
        </div>
      </td>
    </tr>
  );

  const table = (rows: LoginDevice[]) => (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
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

  return (
    <div className="page stack">
      <PageHeader title={text.title} subtitle={text.subtitle} />
      <FormError error={error} />
      <section className="card stack">
        <h2>{text.pendingTitle}</h2>
        {pending.length ? (
          table(pending)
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
      <section className="card stack">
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
      {confirmElement}
    </div>
  );
}

/** Banner for the restaurant Owner while sign-in requests wait for an answer. */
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
