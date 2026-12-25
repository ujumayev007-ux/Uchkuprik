import { useQuery, useQueryClient } from '@tanstack/react-query';
import { shellKind } from '../../lib/shell';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { meKey } from '../../auth/session';
import { Button, FormError, TextField } from '../../components/ui';
import { t } from '../../i18n';
import { api, ApiError, post } from '../../lib/api';
import { formatDateTime } from '../../lib/format';
import { AuthLayout } from './AuthLayout';

const TENANT_KEY = 'ff-last-tenant';
const POLL_MS = 4000;

type DeviceRequest = {
  requestId: string;
  status:
    'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED' | 'REVOKED' | 'BLOCKED';
  stage?: 'ADMIN' | 'OWNER' | null;
  remote?: boolean;
  deviceName: string;
  expiresAt: string | null;
  // One-time token kept instead of the password (servers from 1.20.0).
  completionToken?: string;
};
const text = t.loginDevices;

function rememberedTenant() {
  try {
    return localStorage.getItem(TENANT_KEY) ?? '';
  } catch {
    return '';
  }
}

/** The Kassa, Ofitsiant, Oshxona, TV and FastFood applications go straight to the PIN keypad once this device is registered. */
function usesPinShell() {
  return ['cashier', 'waiter', 'kitchen', 'tv', 'universal'].includes(
    shellKind(),
  );
}

export function LoginPage() {
  const navigate = useNavigate();
  const client = useQueryClient();
  const pinDevice = useQuery({
    queryKey: ['pin-device'],
    queryFn: () => api('/pin/device'),
    enabled: usesPinShell(),
    retry: false,
  });
  // The FastFood application keeps the password sign-in open on a registered computer:
  // it is how the administrator reaches the panel (e.g. to give the staff their PINs).
  useEffect(() => {
    if (usesPinShell() && shellKind() !== 'universal' && pinDevice.data)
      navigate('/pin', { replace: true });
  }, [pinDevice.data, navigate]);
  // On the central address (fastfood.azum.uz) a restaurant is reached through its
  // server's remote-access link, when its Owner switched that on.
  const health = useQuery({
    queryKey: ['health-live'],
    queryFn: () => api<{ central?: boolean }>('/health/live'),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const [tenant, setTenant] = useState(rememberedTenant);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  // A computer or phone the restaurant Owner has not approved yet: wait for the answer.
  const [waiting, setWaiting] = useState<DeviceRequest | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const resubmitting = useRef(false);

  const signIn = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      if (health.data?.central)
        await post('/relay/select', {
          code: tenant.trim().toLowerCase(),
        }).catch(async (caught) => {
          // No remote link for this code: sign in on the central server as before.
          if (caught instanceof ApiError && caught.status < 500) {
            await post('/relay/exit').catch(() => undefined);
            return;
          }
          throw caught;
        });
      await post('/auth/login', { tenant, username, password });
      setWaiting(null);
      try {
        localStorage.setItem(TENANT_KEY, tenant.trim().toLowerCase());
      } catch {
        /* Remembering the business code is a convenience only. */
      }
      await client.invalidateQueries({ queryKey: meKey });
      navigate('/', { replace: true });
    } catch (caught) {
      if (
        caught instanceof ApiError &&
        caught.code === 'DEVICE_APPROVAL_PENDING'
      ) {
        const request = caught.details as DeviceRequest;
        // With a one-time token the password is forgotten right away: after the Owner's
        // approval the sign-in finishes with the token. Older servers give no token,
        // then the password stays only in this screen's memory until the answer.
        if (request.completionToken) setPassword('');
        setWaiting(request);
        setNotice(null);
        return;
      }
      if (caught instanceof ApiError && caught.code === 'DEVICE_BLOCKED') {
        setWaiting(null);
        setPassword('');
        setNotice(text.blockedNow);
        return;
      }
      setWaiting(null);
      setError(caught);
      setPassword('');
    } finally {
      setBusy(false);
      resubmitting.current = false;
    }
  }, [tenant, username, password, client, navigate, health.data]);

  // After the approval: finishes this very request once (no password sent again).
  const finish = useCallback(
    async (request: DeviceRequest) => {
      try {
        await post('/auth/login-device/complete', {
          requestId: request.requestId,
          token: request.completionToken,
        });
        setWaiting(null);
        try {
          localStorage.setItem(TENANT_KEY, tenant.trim().toLowerCase());
        } catch {
          /* Remembering the business code is a convenience only. */
        }
        await client.invalidateQueries({ queryKey: meKey });
        navigate('/', { replace: true });
      } catch (caught) {
        setWaiting(null);
        setPassword('');
        setNotice(
          caught instanceof ApiError && caught.code === 'REQUEST_STALE'
            ? text.completeStale
            : text.expiredNow,
        );
      } finally {
        resubmitting.current = false;
      }
    },
    [tenant, client, navigate],
  );

  useEffect(() => {
    if (!waiting) return;
    let stopped = false;
    const timer = window.setInterval(async () => {
      try {
        const state = await api<DeviceRequest>(
          `/auth/login-device/status?requestId=${encodeURIComponent(waiting.requestId)}`,
        );
        if (stopped) return;
        if (state.status === 'APPROVED' && !resubmitting.current) {
          resubmitting.current = true;
          setNotice(text.approvedNow);
          if (waiting.completionToken) void finish(waiting);
          else void signIn();
        } else if (state.status === 'PENDING') {
          // The Admin may have passed the request on to the Owner: show the new stage.
          setWaiting((current) =>
            current &&
            (current.stage !== state.stage ||
              current.expiresAt !== state.expiresAt)
              ? {
                  ...current,
                  stage: state.stage ?? null,
                  expiresAt: state.expiresAt,
                }
              : current,
          );
        } else if (state.status === 'BLOCKED') {
          setWaiting(null);
          setPassword('');
          setNotice(text.blockedNow);
        } else if (state.status === 'REJECTED') {
          setWaiting(null);
          setPassword('');
          setNotice(text.rejectedNow);
        } else if (state.status === 'EXPIRED' || state.status === 'REVOKED') {
          setWaiting(null);
          setPassword('');
          setNotice(text.expiredNow);
        }
      } catch {
        /* Network hiccup: the next poll tries again. */
      }
    }, POLL_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [waiting, signIn, finish]);

  if (waiting)
    return (
      <AuthLayout
        title={text.waitingTitle}
        subtitle={t.auth.subtitle}
        tenant={tenant}
      >
        <div className="stack" role="status" aria-live="polite">
          <p>{text.waitingText.replace('{device}', waiting.deviceName)}</p>
          {waiting.stage && text.waitingStage[waiting.stage] && (
            <p>
              <strong>{text.waitingStage[waiting.stage]}</strong>
            </p>
          )}
          {waiting.remote && <p className="muted">{text.waitingRemote}</p>}
          {waiting.completionToken && (
            <p className="muted small">{text.waitingSafe}</p>
          )}
          {waiting.expiresAt && (
            <p className="muted">
              {text.waitingUntil.replace(
                '{time}',
                formatDateTime(waiting.expiresAt),
              )}
            </p>
          )}
          {notice && <p className="form-success">{notice}</p>}
          <Button
            busy
            aria-label={text.waitingTitle}
            variant="secondary"
            size="lg"
          >
            {text.waitingTitle}
          </Button>
          <Button
            variant="ghost"
            onClick={() => {
              setWaiting(null);
              setPassword('');
            }}
          >
            {text.waitingCancel}
          </Button>
        </div>
      </AuthLayout>
    );

  return (
    <AuthLayout title={t.auth.title} subtitle={t.auth.subtitle} tenant={tenant}>
      <form
        className="stack"
        onSubmit={async (event) => {
          event.preventDefault();
          await signIn();
        }}
      >
        <TextField
          label={t.auth.tenant}
          hint={t.auth.tenantHint}
          autoComplete="organization"
          autoCapitalize="none"
          spellCheck={false}
          value={tenant}
          onChange={(event) => setTenant(event.target.value)}
          required
        />
        <TextField
          label={t.auth.username}
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          value={username}
          onChange={(event) => setUsername(event.target.value)}
          required
          autoFocus={!!tenant}
        />
        <TextField
          label={t.auth.password}
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          required
        />
        {notice && (
          <p className="form-error" role="alert">
            {notice}
          </p>
        )}
        <FormError error={error} />
        <Button type="submit" variant="primary" size="lg" busy={busy}>
          {t.auth.submit}
        </Button>
        <Link className="text-link center" to="/pin">
          {t.auth.pinLogin}
        </Link>
        <Link className="text-link center" to="/royxatdan-otish">
          {t.register.noAccount}
        </Link>
      </form>
    </AuthLayout>
  );
}
