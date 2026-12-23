import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import {
  Badge,
  Button,
  Checkbox,
  LoadingState,
  useConfirm,
  useToast,
} from '../../components/ui';
import { t } from '../../i18n';
import { formatDateTime } from '../../lib/format';
import { ownerApi, ownerPost } from '../../lib/owner';

const s = t.owner.devices.staff;

type StaffRow = {
  localId: string;
  username: string;
  displayName: string;
  roles: string[];
  status: string;
  hasPassword: boolean;
  hasPin: boolean;
  lastLoginAt: string | null;
  lastActiveAt: string | null;
  lastDevice: string | null;
  failedLogins: number;
  failedPins: number;
  lockedUntil: string | null;
  devices: {
    name: string;
    kind: string;
    status: string;
    lastUsedAt: string | null;
  }[];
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
  agent: string | null;
};

type StaffReport = {
  reportedAt: string | null;
  agreement: {
    version: string;
    acceptedAt: string;
    acceptedBy: string | null;
  } | null;
  staff: StaffRow[];
  logins: LoginRow[];
};

const outcomeTone = (outcome: string) =>
  outcome === 'SUCCESS' ? 'success' : 'danger';

const reasonText = (reason: string | null) =>
  reason ? (s.reason[reason] ?? reason) : '';

/** Owner → Qurilmalar → one restaurant server: its employees and sign-in history. */
export function StaffSection({ deviceId }: { deviceId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="small">{s.title}</summary>
      {open && <StaffReportView deviceId={deviceId} />}
    </details>
  );
}

function StaffReportView({ deviceId }: { deviceId: string }) {
  const toast = useToast();
  const { confirm, element } = useConfirm();
  const [onlyFailed, setOnlyFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const query = useQuery({
    queryKey: ['owner', 'staff', deviceId, onlyFailed],
    queryFn: () =>
      ownerApi<StaffReport>(
        `/devices/${deviceId}/staff${onlyFailed ? '?failed=1' : ''}`,
      ),
    refetchInterval: 60_000,
  });
  if (query.isPending) return <LoadingState />;
  if (query.error)
    return <p className="form-error small">{query.error.message}</p>;
  const report = query.data;
  const now = Date.now();
  return (
    <div className="stack">
      {element}
      <p className="muted small">{s.note}</p>
      <p className="small">
        <b>{s.agreement}:</b>{' '}
        {report.agreement
          ? s.agreementAccepted
              .replace('{version}', report.agreement.version)
              .replace('{time}', formatDateTime(report.agreement.acceptedAt))
              .replace('{user}', report.agreement.acceptedBy ?? '—')
          : s.agreementMissing}
      </p>
      {report.staff.length === 0 ? (
        <p className="muted small">{s.notReported}</p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>{s.employee}</th>
                <th>{s.roles}</th>
                <th>{s.access}</th>
                <th>{s.lastLogin}</th>
                <th>{s.lastActive}</th>
                <th>{s.lastDevice}</th>
                <th>{s.failed}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {report.staff.map((person) => {
                const locked =
                  person.lockedUntil &&
                  new Date(person.lockedUntil).getTime() > now;
                return (
                  <tr key={person.localId}>
                    <td>
                      <strong>{person.displayName}</strong>
                      <div className="muted small">
                        {person.username} ·{' '}
                        {s.status[person.status as keyof typeof s.status] ??
                          person.status}
                      </div>
                      {person.devices.length > 0 && (
                        <div className="muted small">
                          {s.devices}:{' '}
                          {person.devices
                            .map(
                              (device) =>
                                `${device.name} (${
                                  s.deviceStatus[
                                    device.status as keyof typeof s.deviceStatus
                                  ] ?? device.status
                                })`,
                            )
                            .join(', ')}
                        </div>
                      )}
                    </td>
                    <td className="small">{person.roles.join(', ') || '—'}</td>
                    <td className="small">
                      {[
                        person.hasPassword ? s.password : null,
                        person.hasPin ? s.pin : null,
                      ]
                        .filter(Boolean)
                        .join(' + ') || s.none}
                    </td>
                    <td className="small">
                      {formatDateTime(person.lastLoginAt)}
                    </td>
                    <td className="small">
                      {formatDateTime(person.lastActiveAt)}
                    </td>
                    <td className="small">{person.lastDevice ?? '—'}</td>
                    <td className="small">
                      {person.failedLogins + person.failedPins}
                      {locked && (
                        <div>
                          <Badge tone="danger">
                            {s.locked.replace(
                              '{time}',
                              formatDateTime(person.lockedUntil),
                            )}
                          </Badge>
                        </div>
                      )}
                    </td>
                    <td>
                      {locked && person.status !== 'DELETED' && (
                        <Button
                          size="sm"
                          disabled={busy}
                          onClick={async () => {
                            if (!(await confirm(s.unlockConfirm))) return;
                            setBusy(true);
                            try {
                              await ownerPost(
                                `/devices/${deviceId}/staff/${person.localId}/unlock`,
                              );
                              toast(s.unlockQueued);
                              await query.refetch();
                            } catch (error) {
                              toast(
                                error instanceof Error
                                  ? error.message
                                  : t.common.errorTitle,
                                'error',
                              );
                            } finally {
                              setBusy(false);
                            }
                          }}
                        >
                          {s.unlock}
                        </Button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted small">{s.resetHint}</p>
      <div className="toolbar">
        <strong className="grow small">{s.logins}</strong>
        <Checkbox
          label={s.onlyFailed}
          checked={onlyFailed}
          onChange={setOnlyFailed}
        />
      </div>
      {report.logins.length === 0 ? (
        <p className="muted small">{s.noLogins}</p>
      ) : (
        <ul className="ops-list">
          {report.logins.map((event) => (
            <li key={event.id} className="ops-item">
              <div className="grow small">
                <strong>{event.username ?? '—'}</strong> ·{' '}
                {s.method[event.method] ?? event.method}
                {event.reason ? ` · ${reasonText(event.reason)}` : ''}
                <div className="muted">
                  {formatDateTime(event.at)} · {event.device ?? '—'} ·{' '}
                  {event.ip ?? '—'}
                  {event.agent ? ` · ${event.agent}` : ''}
                </div>
              </div>
              <Badge tone={outcomeTone(event.outcome)}>
                {s.outcome[event.outcome as keyof typeof s.outcome] ??
                  event.outcome}
              </Badge>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

type CentralAttempt = {
  id: string;
  at: string;
  outcome: string;
  reason: string | null;
  business: string | null;
  username: string | null;
  agent: string | null;
  ip: string | null;
};

/** Sign-ins tried on the central server (a terminal connected to the wrong address). */
export function CentralLoginAttempts() {
  const [open, setOpen] = useState(false);
  const query = useQuery({
    queryKey: ['owner', 'central-logins'],
    queryFn: () => ownerApi<{ attempts: CentralAttempt[] }>('/central-logins'),
    enabled: open,
  });
  return (
    <details
      className="card"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{s.central}</summary>
      <p className="muted small">{s.centralNote}</p>
      {open && query.isPending && <LoadingState />}
      {query.error && <p className="form-error small">{query.error.message}</p>}
      {query.data &&
        (query.data.attempts.length === 0 ? (
          <p className="muted small">{s.noLogins}</p>
        ) : (
          <ul className="ops-list">
            {query.data.attempts.map((attempt) => (
              <li key={attempt.id} className="ops-item">
                <div className="grow small">
                  <strong>{attempt.username ?? '—'}</strong> · {s.business}:{' '}
                  {attempt.business ?? '—'}
                  {attempt.reason ? ` · ${reasonText(attempt.reason)}` : ''}
                  <div className="muted">
                    {formatDateTime(attempt.at)} · {attempt.ip ?? '—'}
                    {attempt.agent ? ` · ${s.agent}: ${attempt.agent}` : ''}
                  </div>
                </div>
                <Badge tone={outcomeTone(attempt.outcome)}>
                  {s.outcome[attempt.outcome as keyof typeof s.outcome] ??
                    attempt.outcome}
                </Badge>
              </li>
            ))}
          </ul>
        ))}
    </details>
  );
}
