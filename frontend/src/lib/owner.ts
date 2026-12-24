import { api, ApiError } from './api';

// Owner (SUPER_OWNER) API client. The Owner session is its own cookie; this module
// only adds the step-up (password + authenticator code) prompt on REAUTH_REQUIRED.

export type OwnerBridge = {
  // Public key and label of this Owner installation (private key never leaves it).
  deviceKey: () => Promise<{ publicKey: string; label: string }>;
  // Signs a JSON value with the installation's private key (canonical JSON).
  sign: (value: object) => Promise<string>;
  // Newer Owner applications keep the sign-in until the computer restarts.
  untilRestart?: boolean;
  // Newer Owner applications remember that this computer is trusted (no code needed).
  trustGet?: () => Promise<{ trusted: boolean }>;
  trustSet?: (value: { email: string }) => Promise<unknown>;
  trustClear?: () => Promise<unknown>;
  // Optional (newer Owner applications): e-mail + authenticator key kept on this computer.
  rememberGet?: () => Promise<{ email: string; hasKey: boolean }>;
  rememberSet?: (value: { email: string; secret: string }) => Promise<unknown>;
  rememberClear?: () => Promise<unknown>;
  code?: () => Promise<{ code: string }>;
};

export const ownerBridge = (): OwnerBridge | undefined =>
  (window as unknown as { fastfoodOwner?: OwnerBridge }).fastfoodOwner;

type Options = { method?: string; body?: unknown };
type ReauthPrompt = () => Promise<boolean>;
let reauthPrompt: ReauthPrompt | null = null;
export const setOwnerReauthPrompt = (prompt: ReauthPrompt | null) => {
  reauthPrompt = prompt;
};

/** Calls `/api/control<path>`; asks for step-up once when the server requires it. */
export async function ownerApi<T = unknown>(
  path: string,
  options: Options = {},
): Promise<T> {
  try {
    return await api<T>(`/control${path}`, options);
  } catch (error) {
    if (
      error instanceof ApiError &&
      error.code === 'REAUTH_REQUIRED' &&
      reauthPrompt &&
      (await reauthPrompt())
    )
      return api<T>(`/control${path}`, options);
    throw error;
  }
}

/** Downloads a file from `/api/control<path>` (asks for step-up when required). */
export async function ownerDownload(path: string, filename: string) {
  const fetchOnce = () =>
    fetch(`/api/control${path}`, { credentials: 'same-origin' });
  let response = await fetchOnce();
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as {
      code?: string;
      message?: string;
    } | null;
    if (
      payload?.code === 'REAUTH_REQUIRED' &&
      reauthPrompt &&
      (await reauthPrompt())
    )
      response = await fetchOnce();
    else
      throw new ApiError(
        response.status,
        payload?.code ?? 'UNKNOWN',
        payload?.message ?? '',
      );
  }
  if (!response.ok) throw new ApiError(response.status, 'UNKNOWN', '');
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 5_000);
}

export const ownerPost = <T = unknown>(path: string, body: unknown = {}) =>
  ownerApi<T>(path, { method: 'POST', body });
export const ownerPut = <T = unknown>(path: string, body: unknown) =>
  ownerApi<T>(path, { method: 'PUT', body });
export const ownerPatch = <T = unknown>(path: string, body: unknown) =>
  ownerApi<T>(path, { method: 'PATCH', body });

// ---- types ------------------------------------------------------------------

export type Presence = 'ONLINE' | 'OFFLINE' | 'BLOCKED' | 'NEVER' | 'PENDING';

export type FeatureDef = {
  key: string;
  kind: 'panel' | 'module' | 'action' | 'button' | 'report_field' | 'financial';
  group: string;
  label: string;
  hint?: string;
  permission?: string;
  menuPath?: string;
  offlineCapable: boolean;
  defaultOffline: boolean;
  defaultMode?: 'ON' | 'OFF';
  sensitive?: boolean;
  params?: ParamDef[];
};

export type ParamValue = number | string | boolean;

export type ParamDef =
  | {
      key: string;
      label: string;
      hint?: string;
      type: 'int';
      min: number;
      max: number;
      unit?: string;
      default: number;
      ownerCap?: boolean;
    }
  | {
      key: string;
      label: string;
      hint?: string;
      type: 'bool';
      default: boolean;
    }
  | {
      key: string;
      label: string;
      hint?: string;
      type: 'enum';
      options: { value: string; label: string }[];
      default: string;
    };

export type FeatureOverride = {
  mode?: 'ON' | 'OFF' | 'ADMIN';
  online?: boolean;
  offline?: boolean;
  params?: Record<string, ParamValue>;
  roles?: Record<
    string,
    { enabled?: boolean; params?: Record<string, ParamValue> }
  >;
};

export type PolicyDoc = {
  version: number;
  features: Record<string, FeatureOverride>;
  offlineEnabled: boolean;
  maxOfflineMinutes: number;
  minAppVersion: string | null;
  minVersionFrom: string | null;
  network?: {
    override: {
      expiresAt: string;
      grantedAt: string;
      roles: string[];
      reason: string;
    } | null;
  };
};

export type LicenseRow = {
  id: string;
  keyHint: string;
  status: 'ACTIVE' | 'SUSPENDED' | 'REVOKED';
  startsAt: string;
  expiresAt: string;
  daysLeft: number;
  expired: boolean;
  maxInstalls: number;
  maxDevices: number | null;
  maxBranches: number | null;
  maxUsers: number | null;
  features: string[];
  note: string | null;
  renewedAt: string | null;
};

export type TerminalRow = {
  id: string;
  // The restaurant install's own device id (used for the Owner's approval).
  localId: string;
  name: string;
  branchName: string | null;
  panel: string;
  status: string;
  appVersion: string | null;
  model: string | null;
  os: string | null;
  lastSeenAt: string | null;
  lastIp: string | null;
  currentUser: string | null;
  presence: Presence;
  // Switched off on the restaurant server: inactive_7_days, owner or admin.
  blockedReason?: string | null;
  activeHours?: number;
  idleDays?: number | null;
};

export type DeviceRow = {
  id: string;
  customerId: string;
  customerName: string | null;
  deviceName: string;
  // Owner's own name; the Windows name as reported by the computer.
  displayName?: string | null;
  ownerNote?: string | null;
  remoteAllowed?: boolean;
  remoteCode?: string | null;
  hostname?: string | null;
  // FastFood application Device ID (device key fingerprint).
  deviceId?: string;
  installId?: string;
  capabilities?: string[];
  platform?: string;
  hostRename?: {
    id: string;
    name: string;
    status: 'REQUESTED' | 'REJECTED' | 'DONE' | 'FAILED';
    message?: string | null;
  } | null;
  replacedAt?: string | null;
  archivedAt?: string | null;
  model: string | null;
  os: string | null;
  appVersion: string | null;
  branchName: string | null;
  status: 'ACTIVE' | 'BLOCKED' | 'REPLACED' | 'REVOKED' | 'PENDING';
  presence: Presence;
  activatedAt: string;
  lastHeartbeatAt: string | null;
  activeHours?: number;
  idleDays?: number | null;
  lastIp: string | null;
  currentUser: string | null;
  stats: Record<string, number | string | boolean | null> | null;
  blockedReason: string | null;
  terminals: TerminalRow[];
};

// Why a restaurant is blocked: the customer stopped, a licence suspended, a computer blocked.
export type BlockReason = 'CUSTOMER' | 'LICENSE' | 'DEVICE';

export type BillingState = 'OFF' | 'OK' | 'LOW' | 'GRACE' | 'BLOCKED';
export type BillingInfo = {
  balance: number;
  tariffMonthly: number | null;
  graceDays: number;
  nextChargeAt: string | null;
  daysToCharge: number | null;
  state: BillingState;
  blockedAt: string | null;
  monthsCovered: number | null;
};
export type LedgerEntry = {
  id: string;
  kind: 'TOPUP' | 'CHARGE' | 'ADJUST';
  amount: number;
  balanceAfter: number;
  txId: string;
  method: string | null;
  reference: string | null;
  note: string | null;
  periodFrom: string | null;
  periodTo: string | null;
  createdAt: string;
};

export type CustomerSummary = {
  id: string;
  name: string;
  contactName: string | null;
  phone: string | null;
  status: 'ACTIVE' | 'SUSPENDED' | 'CLOSED';
  blocked?: boolean;
  blockReasons?: BlockReason[];
  license: LicenseRow | null;
  devices: Record<Presence, number>;
  branchCount: number;
  billing?: BillingInfo;
  createdAt: string;
};

export type CustomerDetail = {
  id: string;
  name: string;
  contactName: string | null;
  phone: string | null;
  note: string | null;
  status: CustomerSummary['status'];
  blockReasons?: BlockReason[];
  hosted?: boolean;
  createdAt: string;
  licenses: LicenseRow[];
  devices: DeviceRow[];
  branches: {
    id: string;
    code: string;
    name: string;
    isActive: boolean;
    lastReportedAt: string;
  }[];
  payments: {
    id: string;
    amount: number;
    currency: string;
    method: string;
    periodMonths: number;
    reference: string | null;
    paidAt: string;
  }[];
  billing?: BillingInfo;
  ledger?: LedgerEntry[];
  policy: PolicyDoc;
};
