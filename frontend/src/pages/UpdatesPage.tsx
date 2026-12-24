import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import {
  Badge,
  Button,
  ErrorState,
  LoadingState,
  PageHeader,
  useConfirm,
  useToast,
} from '../components/ui';
import { t } from '../i18n';
import { api, errorMessage, post } from '../lib/api';
import { formatDateTime } from '../lib/format';
import { appVersion } from '../lib/pwa';

const text = t.appUpdates;

type Release = {
  version: string;
  notes: string | null;
  size: number | null;
  publishedAt: string | null;
} | null;

type UpdatesView = {
  serverVersion: string;
  linked: boolean;
  lastContactAt: string | null;
  lastError: string | null;
  server: Release;
  terminal: Release;
  activeOrders: number;
  idle: boolean;
  minVersion: string | null;
  beat?: string | null;
};

type ShellUpdate = {
  current: string;
  serverVersion?: string | null;
  reason?: string | null;
  update: {
    version: string;
    notes: string;
    size: number | null;
    publishedAt: string | null;
  } | null;
};

// The FastFood Server window (Kassa computer) and the FastFood Terminal application
// expose their own installers; a browser or phone sees the versions only.
const desktop = (
  window as unknown as {
    fastfoodDesktop?: {
      checkUpdate?: () => Promise<ShellUpdate & { error?: string }>;
      installUpdate?: () => Promise<{ ok: boolean; version: string }>;
    };
  }
).fastfoodDesktop;
const shell = (
  window as unknown as {
    fastfoodShell?: {
      version?: string;
      updates?: {
        check: () => Promise<ShellUpdate>;
        install: () => Promise<{ ok: boolean; version: string }>;
        onProgress: (callback: (percent: number) => void) => () => void;
      };
    };
  }
).fastfoodShell;
const androidVersion = /FastFoodAndroid\/(\d+\.\d+\.\d+)/.exec(
  navigator.userAgent,
)?.[1];

export const updatesKey = ['app', 'updates'] as const;

function compare(a: string, b: string) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

const cleanError = (caught: unknown) =>
  (caught instanceof Error ? caught.message : String(caught)).replace(
    /^Error invoking remote method '[^']+': (Error: )?/,
    '',
  );

function sizeText(size: number | null | undefined) {
  return size ? text.size.replace('{mb}', (size / 1048576).toFixed(1)) : '';
}

/** Admin → Versiya va yangilanishlar: every FastFood program's version in one place. */
export function UpdatesPage() {
  const toast = useToast();
  const client = useQueryClient();
  const { confirm, element } = useConfirm();
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState<'server' | 'terminal' | null>(
    null,
  );
  const [progress, setProgress] = useState<number | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [local, setLocal] = useState<ShellUpdate | null>(null);

  const query = useQuery({
    queryKey: updatesKey,
    queryFn: () => api<UpdatesView>('/app/updates'),
    refetchInterval: 5 * 60_000,
  });

  const checkLocal = async () => {
    try {
      if (shell?.updates) setLocal(await shell.updates.check());
      else if (desktop?.checkUpdate) setLocal(await desktop.checkUpdate());
    } catch {
      setLocal(null);
    }
  };

  useEffect(() => {
    void checkLocal();
    if (!shell?.updates) return;
    return shell.updates.onProgress((percent) => setProgress(percent));
  }, []);

  if (query.isLoading) return <LoadingState />;
  if (query.error)
    return <ErrorState error={query.error} onRetry={() => query.refetch()} />;
  const data = query.data!;

  const check = async () => {
    setChecking(true);
    setFailure(null);
    try {
      const fresh = await post<UpdatesView>('/app/updates/check', {});
      client.setQueryData(updatesKey, fresh);
      await checkLocal();
      toast(
        fresh.beat === 'offline' ? text.offline : text.checked,
        fresh.beat === 'offline' ? 'error' : 'success',
      );
    } catch (caught) {
      toast(errorMessage(caught), 'error');
    } finally {
      setChecking(false);
    }
  };

  const install = async (kind: 'server' | 'terminal', version: string) => {
    const question =
      text.confirm.replace('{version}', version) +
      (kind === 'server' ? ` ${text.confirmServer}` : '');
    if (!(await confirm(question))) return;
    setInstalling(kind);
    setFailure(null);
    setProgress(kind === 'terminal' ? 0 : null);
    try {
      if (kind === 'terminal') await shell!.updates!.install();
      else await desktop!.installUpdate!();
      toast(text.started, 'success');
    } catch (caught) {
      setFailure(cleanError(caught));
      setInstalling(null);
      setProgress(null);
    }
  };

  const serverLatest = data.server?.version ?? null;
  const terminalLatest = data.terminal?.version ?? null;
  const terminalInstalled = shell?.version ?? null;

  const statusOf = (
    installed: string | null,
    latest: string | null,
    extra?: string | null,
  ) => {
    if (extra) return <Badge tone="warning">{extra}</Badge>;
    if (!installed) return <Badge>{text.status.unknown}</Badge>;
    if (latest && compare(latest, installed) > 0)
      return <Badge tone="accent">{text.status.available}</Badge>;
    return <Badge tone="success">{text.status.current}</Badge>;
  };

  const serverWaiting =
    !!serverLatest &&
    compare(serverLatest, data.serverVersion) > 0 &&
    !data.idle
      ? text.status.waitingIdle
      : null;
  const terminalBlocked =
    !!terminalLatest &&
    !!terminalInstalled &&
    compare(terminalLatest, terminalInstalled) > 0 &&
    compare(terminalLatest, data.serverVersion) > 0
      ? text.status.serverFirst
      : null;

  const rows: {
    key: string;
    app: string;
    installed: string | null;
    release: Release;
    status: React.ReactNode;
    action: React.ReactNode;
  }[] = [
    {
      key: 'server',
      app: text.apps.server,
      installed: data.serverVersion,
      release: data.server,
      status: statusOf(data.serverVersion, serverLatest, serverWaiting),
      action:
        serverLatest &&
        compare(serverLatest, data.serverVersion) > 0 &&
        desktop?.installUpdate ? (
          <Button
            size="sm"
            variant="primary"
            busy={installing === 'server'}
            disabled={!data.idle || installing !== null}
            onClick={() => install('server', serverLatest)}
          >
            {text.install}
          </Button>
        ) : serverLatest && compare(serverLatest, data.serverVersion) > 0 ? (
          <span className="muted">{text.serverWindowOnly}</span>
        ) : null,
    },
    {
      key: 'terminal',
      app: text.apps.terminal,
      installed: terminalInstalled,
      release: data.terminal,
      status: statusOf(terminalInstalled, terminalLatest, terminalBlocked),
      action:
        shell?.updates && local?.update ? (
          <Button
            size="sm"
            variant="primary"
            busy={installing === 'terminal'}
            disabled={installing !== null}
            onClick={() => install('terminal', local.update!.version)}
          >
            {text.installHere}
          </Button>
        ) : terminalLatest && !shell?.updates ? (
          <span className="muted">{text.terminalOnly}</span>
        ) : local?.reason ? (
          <span className="muted">{local.reason}</span>
        ) : null,
    },
    {
      key: 'android',
      app: text.apps.android,
      installed: androidVersion ?? null,
      release: {
        version: appVersion,
        notes: null,
        size: null,
        publishedAt: null,
      },
      status: androidVersion ? (
        statusOf(androidVersion, appVersion)
      ) : (
        <Badge>{text.status.unknown}</Badge>
      ),
      action: (
        <a className="btn btn-secondary btn-sm" href="/downloads/FastFood.apk">
          {text.downloadApk}
        </a>
      ),
    },
    {
      key: 'web',
      app: text.apps.web,
      installed: appVersion,
      release: null,
      status: statusOf(appVersion, data.serverVersion),
      action: null,
    },
  ];

  return (
    <div className="stack">
      <PageHeader
        title={text.title}
        subtitle={text.subtitle}
        actions={
          <Button variant="primary" busy={checking} onClick={check}>
            {text.check}
          </Button>
        }
      />
      {element}

      <section className="card stack">
        <p className="muted">
          {text.lastContact}:{' '}
          {data.lastContactAt ? formatDateTime(data.lastContactAt) : text.never}
        </p>
        {!data.linked && <p className="form-error">{text.unlinked}</p>}
        {data.linked && data.lastError && (
          <p className="form-error">{text.offline}</p>
        )}
        {data.minVersion && (
          <p className="muted">
            {text.minVersion.replace('{version}', data.minVersion)}
          </p>
        )}
        {data.activeOrders > 0 && (
          <p className="muted">
            {text.activeOrders.replace('{count}', String(data.activeOrders))}
          </p>
        )}
        {progress !== null && (
          <div role="status" aria-live="polite">
            <p>
              {text.status.downloading.replace('{percent}', String(progress))}
            </p>
            <progress max={100} value={progress} style={{ width: '100%' }} />
          </div>
        )}
        {failure && (
          <p className="form-error" role="alert">
            {text.status.failed}: {failure}
          </p>
        )}
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>{text.col.app}</th>
                <th>{text.col.installed}</th>
                <th>{text.col.latest}</th>
                <th>{text.col.date}</th>
                <th>{text.col.status}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key}>
                  <td>
                    {row.app}
                    {row.release?.notes && (
                      <div className="muted">
                        {text.notesTitle}: {row.release.notes}
                      </div>
                    )}
                  </td>
                  <td>{row.installed ?? '—'}</td>
                  <td>
                    {row.release?.version ?? '—'}{' '}
                    <span className="muted">{sizeText(row.release?.size)}</span>
                  </td>
                  <td>
                    {row.release?.publishedAt
                      ? formatDateTime(row.release.publishedAt)
                      : '—'}
                  </td>
                  <td>{row.status}</td>
                  <td>{row.action}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card">
        <h2>{text.orderTitle}</h2>
        <ol>
          {text.order.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ol>
      </section>
      <section className="card">
        <h2>{text.recoveryTitle}</h2>
        <ul>
          {text.recovery.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </section>
      <section className="card">
        <h2>{text.manualTitle}</h2>
        <ol>
          {text.manual.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ol>
      </section>
    </div>
  );
}
