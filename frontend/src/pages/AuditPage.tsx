import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Fragment, useMemo, useState } from 'react';
import { useMe } from '../auth/session';
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  LoadingState,
  PageHeader,
} from '../components/ui';
import { t } from '../i18n';
import { api } from '../lib/api';
import { formatDateTime } from '../lib/format';

type Entry = {
  id: string;
  action: string;
  module?: string;
  outcome: 'SUCCESS' | 'FAILURE' | 'DENIED';
  entityType: string | null;
  entityId: string | null;
  branchName?: string | null;
  actorName: string | null;
  ipAddress: string | null;
  roles?: string | null;
  session?: string | null;
  deviceName?: string | null;
  data?: unknown;
  before?: unknown;
  after?: unknown;
  error?: unknown;
  createdAt: string;
};

const tones = {
  SUCCESS: 'success',
  FAILURE: 'danger',
  DENIED: 'warning',
} as const;

type Preset = keyof typeof t.audit.presets;

const isoDay = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

/** The from/to days (local, inclusive) of a period preset. */
function presetRange(preset: Preset): { from: string; to: string } | null {
  const now = new Date();
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (preset === 'today') return { from: isoDay(day), to: isoDay(day) };
  if (preset === 'yesterday') {
    const y = new Date(day);
    y.setDate(y.getDate() - 1);
    return { from: isoDay(y), to: isoDay(y) };
  }
  if (preset === 'week') {
    const monday = new Date(day);
    monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
    return { from: isoDay(monday), to: isoDay(day) };
  }
  if (preset === 'month')
    return {
      from: isoDay(new Date(day.getFullYear(), day.getMonth(), 1)),
      to: isoDay(day),
    };
  return null;
}

const show = (value: unknown) =>
  value === null || value === undefined
    ? '—'
    : typeof value === 'string'
      ? value
      : JSON.stringify(value, null, 2);

export function AuditPage({ platform = false }: { platform?: boolean }) {
  const { data: me } = useMe();
  const [action, setAction] = useState('');
  const [actor, setActor] = useState('');
  const [role, setRole] = useState('');
  const [branchId, setBranchId] = useState('');
  const [deviceId, setDeviceId] = useState('');
  const [shiftId, setShiftId] = useState('');
  const [orderNumber, setOrderNumber] = useState('');
  const [outcome, setOutcome] = useState('');
  const [preset, setPreset] = useState<Preset>('all');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const users = useQuery({
    queryKey: ['users', 'audit-filter'],
    queryFn: () =>
      api<{ users: { id: string; displayName: string }[] }>('/users').then(
        (data) => data.users,
      ),
    enabled: !platform,
  });
  const branches = useQuery({
    queryKey: ['branches', 'audit-filter'],
    queryFn: () =>
      api<{ branches: { id: string; name: string }[] }>('/branches').then(
        (data) => data.branches,
      ),
    enabled: !platform,
    retry: false,
  });
  const devices = useQuery({
    queryKey: ['devices', 'audit-filter'],
    queryFn: () =>
      api<{ devices: { id: string; name: string }[] }>('/devices').then(
        (data) => data.devices,
      ),
    enabled: !platform,
    retry: false,
  });
  const shiftBranch = branchId || me?.activeBranchId || '';
  const shifts = useQuery({
    queryKey: ['shift', 'history', shiftBranch, 'audit-filter'],
    queryFn: () =>
      api<{
        shifts: { id: string; openedAt: string; openedBy: string | null }[];
      }>(`/shifts?branchId=${shiftBranch}`).then((data) => data.shifts),
    enabled: !platform && !!shiftBranch,
    retry: false,
  });

  const range = preset === 'custom' ? { from, to } : presetRange(preset);
  const params = useMemo(() => {
    const params = new URLSearchParams();
    if (action) params.set('action', action);
    if (actor) params.set('actorUserId', actor);
    if (role) params.set('role', role);
    if (branchId) params.set('branchId', branchId);
    if (deviceId) params.set('deviceId', deviceId);
    if (shiftId) params.set('shiftId', shiftId);
    if (/^\d+$/.test(orderNumber)) params.set('orderNumber', orderNumber);
    if (outcome) params.set('outcome', outcome);
    if (range?.from)
      params.set('from', new Date(`${range.from}T00:00:00`).toISOString());
    if (range?.to)
      params.set('to', new Date(`${range.to}T23:59:59.999`).toISOString());
    return params.toString();
  }, [
    action,
    actor,
    role,
    branchId,
    deviceId,
    shiftId,
    orderNumber,
    outcome,
    range?.from,
    range?.to,
  ]);
  const base = platform ? '/platform/audit-logs' : '/audit-logs';
  const log = useInfiniteQuery({
    queryKey: ['audit', platform, params],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const page = new URLSearchParams(params);
      page.set('limit', '50');
      if (pageParam) page.set('before', pageParam);
      return api<{ entries: Entry[]; nextBefore: string | null }>(
        `${base}?${page}`,
      );
    },
    getNextPageParam: (page) => page.nextBefore,
  });
  const entries = log.data?.pages.flatMap((page) => page.entries) ?? [];
  const groups = [
    ...new Set(Object.keys(t.audit.actions).map((key) => key.split('.')[0]!)),
  ];
  const reset = () => {
    setAction('');
    setActor('');
    setRole('');
    setBranchId('');
    setDeviceId('');
    setShiftId('');
    setOrderNumber('');
    setOutcome('');
    setPreset('all');
    setFrom('');
    setTo('');
  };
  const link = (format: 'xlsx' | 'docx' | 'pdf', label: string) => (
    <a
      className="btn btn-secondary btn-md"
      href={`/api/audit-logs/export?format=${format}${params ? `&${params}` : ''}`}
      download
    >
      {label}
    </a>
  );

  return (
    <>
      <PageHeader
        title={platform ? t.nav.platformAudit : t.audit.title}
        subtitle={t.audit.subtitle}
      />
      <div className="toolbar">
        <select
          aria-label={t.audit.period}
          value={preset}
          onChange={(event) => {
            setPreset(event.target.value as Preset);
            setShiftId('');
          }}
        >
          {(Object.keys(t.audit.presets) as Preset[]).map((key) => (
            <option key={key} value={key}>
              {t.audit.presets[key]}
            </option>
          ))}
        </select>
        {preset === 'custom' && (
          <>
            <input
              className="input"
              type="date"
              aria-label={t.audit.from}
              value={from}
              onChange={(event) => setFrom(event.target.value)}
            />
            <input
              className="input"
              type="date"
              aria-label={t.audit.to}
              value={to}
              onChange={(event) => setTo(event.target.value)}
            />
          </>
        )}
        <select
          aria-label={t.audit.filter}
          value={action}
          onChange={(event) => setAction(event.target.value)}
        >
          <option value="">{t.audit.allModules}</option>
          {groups.map((group) => (
            <optgroup key={group} label={group}>
              <option value={`${group}.`}>
                {group} — {t.audit.moduleAll}
              </option>
              {Object.entries(t.audit.actions)
                .filter(([key]) => key.startsWith(`${group}.`))
                .map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
            </optgroup>
          ))}
        </select>
        {!platform && (
          <select
            aria-label={t.audit.employee}
            value={actor}
            onChange={(event) => setActor(event.target.value)}
          >
            <option value="">{t.audit.allEmployees}</option>
            {(users.data ?? []).map((user) => (
              <option key={user.id} value={user.id}>
                {user.displayName}
              </option>
            ))}
          </select>
        )}
        <select
          aria-label={t.audit.role}
          value={role}
          onChange={(event) => setRole(event.target.value)}
        >
          <option value="">{t.audit.allRoles}</option>
          {Object.entries(t.audit.roleNames).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
        {!platform && (branches.data?.length ?? 0) > 1 && (
          <select
            aria-label={t.audit.branch}
            value={branchId}
            onChange={(event) => {
              setBranchId(event.target.value);
              setShiftId('');
            }}
          >
            <option value="">{t.audit.allBranches}</option>
            {(branches.data ?? []).map((branch) => (
              <option key={branch.id} value={branch.id}>
                {branch.name}
              </option>
            ))}
          </select>
        )}
        {!platform && (devices.data?.length ?? 0) > 0 && (
          <select
            aria-label={t.audit.device}
            value={deviceId}
            onChange={(event) => setDeviceId(event.target.value)}
          >
            <option value="">{t.audit.allDevices}</option>
            {(devices.data ?? []).map((device) => (
              <option key={device.id} value={device.id}>
                {device.name}
              </option>
            ))}
          </select>
        )}
        {!platform && (shifts.data?.length ?? 0) > 0 && (
          <select
            aria-label={t.audit.shift}
            value={shiftId}
            onChange={(event) => setShiftId(event.target.value)}
          >
            <option value="">{t.audit.allShifts}</option>
            {(shifts.data ?? []).slice(0, 60).map((shift) => (
              <option key={shift.id} value={shift.id}>
                {formatDateTime(shift.openedAt)}
                {shift.openedBy ? ` · ${shift.openedBy}` : ''}
              </option>
            ))}
          </select>
        )}
        <input
          className="input"
          inputMode="numeric"
          placeholder={t.audit.orderNumber}
          aria-label={t.audit.orderNumber}
          value={orderNumber}
          onChange={(event) =>
            setOrderNumber(event.target.value.replace(/\D/g, ''))
          }
          style={{ maxWidth: 140 }}
        />
        <select
          aria-label={t.audit.outcome}
          value={outcome}
          onChange={(event) => setOutcome(event.target.value)}
        >
          <option value="">
            {t.audit.outcome}: {t.common.all}
          </option>
          {(['SUCCESS', 'DENIED', 'FAILURE'] as const).map((key) => (
            <option key={key} value={key}>
              {t.audit.outcomes[key]}
            </option>
          ))}
        </select>
        <Button variant="ghost" onClick={reset}>
          {t.audit.reset}
        </Button>
      </div>
      {!platform && (
        <div className="toolbar">
          <strong>{t.audit.exportTitle}</strong>
          {link('xlsx', t.reports.excel)}
          {link('docx', t.reports.word)}
          {link('pdf', t.reports.pdf)}
        </div>
      )}
      {log.isPending ? (
        <LoadingState />
      ) : log.error ? (
        <ErrorState error={log.error} onRetry={() => void log.refetch()} />
      ) : entries.length === 0 ? (
        <EmptyState />
      ) : (
        <>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>{t.audit.time}</th>
                  <th>{t.audit.action}</th>
                  <th>{t.audit.actor}</th>
                  <th>{t.audit.device}</th>
                  <th>{t.audit.outcome}</th>
                  <th>IP</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {entries.map((entry) => (
                  <Fragment key={entry.id}>
                    <tr>
                      <td className="nowrap">
                        {formatDateTime(entry.createdAt)}
                        {entry.branchName && (
                          <small className="muted block">
                            {entry.branchName}
                          </small>
                        )}
                      </td>
                      <td>
                        {t.audit.actions[entry.action] ?? entry.action}
                        <small className="muted block">
                          <code>{entry.action}</code>
                          {entry.entityType
                            ? ` · ${entry.entityType}${entry.entityId ? ` #${entry.entityId.slice(-6)}` : ''}`
                            : ''}
                        </small>
                      </td>
                      <td>
                        {entry.actorName ?? t.audit.system}
                        {entry.roles && (
                          <small className="muted block">
                            {entry.roles
                              .split(/[,\s]+/)
                              .filter(Boolean)
                              .map((key) => t.audit.roleNames[key] ?? key)
                              .join(', ')}
                          </small>
                        )}
                      </td>
                      <td>
                        {entry.deviceName ??
                          (entry.session ? `#${entry.session}` : '—')}
                      </td>
                      <td>
                        <Badge tone={tones[entry.outcome]}>
                          {t.audit.outcomes[entry.outcome]}
                        </Badge>
                      </td>
                      <td>
                        <code>{entry.ipAddress ?? '—'}</code>
                      </td>
                      <td>
                        {entry.data !== null && entry.data !== undefined && (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                              setOpen(open === entry.id ? null : entry.id)
                            }
                          >
                            {t.audit.details}
                          </Button>
                        )}
                      </td>
                    </tr>
                    {open === entry.id && (
                      <tr>
                        <td colSpan={7}>
                          {entry.error !== null &&
                            entry.error !== undefined && (
                              <p className="field-error">
                                {t.audit.errorReason}: {show(entry.error)}
                              </p>
                            )}
                          {(entry.before ?? null) !== null ||
                          (entry.after ?? null) !== null ? (
                            <div className="audit-diff">
                              <div>
                                <strong>{t.audit.before}</strong>
                                <pre className="audit-json">
                                  {show(entry.before)}
                                </pre>
                              </div>
                              <div>
                                <strong>{t.audit.after}</strong>
                                <pre className="audit-json">
                                  {show(entry.after)}
                                </pre>
                              </div>
                            </div>
                          ) : (
                            <>
                              <strong>{t.audit.data}</strong>
                              <pre className="audit-json">
                                {show(entry.data)}
                              </pre>
                            </>
                          )}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
          {log.hasNextPage && (
            <div className="center">
              <Button
                busy={log.isFetchingNextPage}
                onClick={() => void log.fetchNextPage()}
              >
                {t.common.more}
              </Button>
            </div>
          )}
        </>
      )}
    </>
  );
}
