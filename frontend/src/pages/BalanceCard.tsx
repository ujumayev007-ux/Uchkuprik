import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { useMe, type Me } from '../auth/session';
import {
  Badge,
  Button,
  ErrorState,
  LoadingState,
  useToast,
} from '../components/ui';
import { t } from '../i18n';
import { api, errorMessage, post } from '../lib/api';
import { formatDateTime, formatMoney } from '../lib/format';

type Entry = {
  txId: string;
  kind: string;
  amount: number;
  balanceAfter: number;
  method: string | null;
  note: string | null;
  periodFrom: string | null;
  periodTo: string | null;
  at: string;
};

export type BalanceInfo = {
  linked: boolean;
  billing: {
    asOf: string;
    balance: number;
    tariffMonthly: number | null;
    graceDays: number;
    nextChargeAt: string | null;
    state: string;
    warning: string | null;
    monthsCovered: number | null;
    entries: Entry[];
  } | null;
  asOf: string | null;
  lastContactAt: string | null;
  lastError: string | null;
  online: boolean;
  heartbeatSeconds: number;
};

export const balanceKey = ['license', 'billing'] as const;

/** Owner, or staff allowed to see finance or settings (the server checks the same). */
export function canSeeBalance(me: Me | null | undefined) {
  return (
    !!me &&
    me.tenantKind === 'BUSINESS' &&
    (me.roleKeys.includes('owner') ||
      me.permissions.includes('finance.view') ||
      me.permissions.includes('settings.manage'))
  );
}

const tone = (state: string) =>
  state === 'OK'
    ? 'success'
    : state === 'LOW' || state === 'GRACE'
      ? 'warning'
      : state === 'BLOCKED'
        ? 'danger'
        : 'neutral';

/**
 * The restaurant's balance kept by the Owner (central server). The server stores the
 * centre's signed answer every minute; this card refreshes by itself and on «Yangilash».
 */
export function BalanceCard({
  compact = false,
  placement = 'page',
}: {
  compact?: boolean;
  // dashboard: bottom section of the Admin panel (last operations + link to history).
  placement?: 'page' | 'dashboard';
}) {
  const dashboard = placement === 'dashboard';
  const { data: me } = useMe();
  const text = t.balance;
  const toast = useToast();
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const allowed = canSeeBalance(me);
  const query = useQuery({
    queryKey: balanceKey,
    queryFn: () => api<BalanceInfo>('/license/billing'),
    enabled: allowed,
    refetchInterval: 60_000,
  });
  if (!allowed) return null;
  if (query.isLoading)
    return (
      <section className="card">
        <h2>{text.title}</h2>
        <LoadingState />
      </section>
    );
  if (query.error)
    return (
      <section className="card">
        <h2>{text.title}</h2>
        <ErrorState error={query.error} onRetry={() => query.refetch()} />
      </section>
    );
  const data = query.data!;
  // Self-hosted servers only: a cloud (SaaS) tenant has no Owner balance.
  if (!data.linked && compact && !dashboard) return null;
  const billing = data.billing;

  const refresh = async () => {
    setBusy(true);
    try {
      const fresh = await post<BalanceInfo>('/license/billing/refresh', {});
      client.setQueryData(balanceKey, fresh);
      toast(
        fresh.online ? text.refreshed : text.offline,
        fresh.online ? 'success' : 'error',
      );
    } catch (error) {
      toast(errorMessage(error), 'error');
    } finally {
      setBusy(false);
    }
  };

  const sync = (
    <p className="muted">
      {text.syncedAt}:{' '}
      {data.lastContactAt ? formatDateTime(data.lastContactAt) : text.never}
      {data.asOf && (
        <>
          {' '}
          · {text.asOf}: {formatDateTime(data.asOf)}
        </>
      )}
    </p>
  );

  return (
    <section
      className={`card stack${dashboard ? ' balance-section' : ''}`}
      aria-label={text.title}
    >
      <div className="toolbar">
        <h2>{text.title}</h2>
        {billing && (
          <Badge tone={tone(billing.state)}>
            {text.state[billing.state] ?? billing.state}
          </Badge>
        )}
      </div>
      {!data.linked ? (
        <p className="muted">{text.unlinked}</p>
      ) : !billing ? (
        <p className="muted">{text.waiting}</p>
      ) : (
        <>
          <p className="big">{formatMoney(billing.balance)}</p>
          {billing.warning && <p className="form-error">{billing.warning}</p>}
          <dl className="totals">
            {billing.tariffMonthly !== null && (
              <>
                <dt>{text.tariff}</dt>
                <dd>{formatMoney(billing.tariffMonthly)}</dd>
              </>
            )}
            {billing.nextChargeAt && (
              <>
                <dt>{text.nextCharge}</dt>
                <dd>{formatDateTime(billing.nextChargeAt)}</dd>
              </>
            )}
            {billing.monthsCovered !== null && (
              <>
                <dt>{text.monthsCovered}</dt>
                <dd>{billing.monthsCovered}</dd>
              </>
            )}
          </dl>
        </>
      )}
      {!data.online && data.linked && <p className="muted">{text.offline}</p>}
      {sync}
      <div className="row">
        {data.linked && (
          <Button onClick={refresh} busy={busy}>
            {busy ? text.refreshing : text.refresh}
          </Button>
        )}
        {(compact || dashboard) && billing && (
          <Link to="/obuna" className="quick-link">
            {dashboard ? text.allHistory : text.open}
          </Link>
        )}
      </div>
      {dashboard && billing && (
        <div className="stack-xs">
          <h3>{text.recent}</h3>
          {billing.entries.length === 0 ? (
            <p className="muted">{text.noHistory}</p>
          ) : (
            <ul className="balance-recent">
              {billing.entries.slice(0, 3).map((entry) => (
                <li key={entry.txId}>
                  <span>{formatDateTime(entry.at)}</span>
                  <span>{text.kind[entry.kind] ?? entry.kind}</span>
                  <strong>
                    {entry.amount > 0 ? '+' : ''}
                    {formatMoney(entry.amount)}
                  </strong>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {!compact && !dashboard && billing && (
        <>
          <h3>{text.history}</h3>
          {billing.entries.length === 0 ? (
            <p className="muted">{text.noHistory}</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>{text.col.at}</th>
                    <th>{text.col.kind}</th>
                    <th className="right">{text.col.amount}</th>
                    <th>{text.col.reason}</th>
                    <th className="right">{text.col.after}</th>
                  </tr>
                </thead>
                <tbody>
                  {billing.entries.map((entry) => (
                    <tr key={entry.txId}>
                      <td>{formatDateTime(entry.at)}</td>
                      <td>{text.kind[entry.kind] ?? entry.kind}</td>
                      <td className="right">
                        {entry.amount > 0 ? '+' : ''}
                        {formatMoney(entry.amount)}
                      </td>
                      <td>
                        {entry.note ?? '—'}
                        {entry.periodFrom && entry.periodTo && (
                          <span className="muted">
                            {' '}
                            ({text.periodFor}:{' '}
                            {formatDateTime(entry.periodFrom)} —{' '}
                            {formatDateTime(entry.periodTo)})
                          </span>
                        )}
                        <br />
                        <small className="muted">{entry.txId}</small>
                      </td>
                      <td className="right">
                        {formatMoney(entry.balanceAfter)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}
