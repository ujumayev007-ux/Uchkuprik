import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import {
  Navigate,
  NavLink,
  Outlet,
  useLocation,
  useNavigate,
} from 'react-router';
import { LiveClock } from './LiveClock';
import { AppUpdateBanner } from './AppUpdateBanner';
import { can, hasFeature, meKey, useMe, type Me } from '../auth/session';
import { t } from '../i18n';
import { api, post } from '../lib/api';
import { formatDateTime, formatMoney } from '../lib/format';
import {
  appVersion,
  applyUpdate,
  promptInstall,
  toggleFullscreen,
  usePwa,
} from '../lib/pwa';
import { useRealtime } from '../lib/realtime';
import { shellAllows, shellKind, type ShellKind } from '../lib/shell';
import { WalkinAlerts } from './WalkinAlerts';
import { ReadyAlerts } from './ReadyAlerts';
import {
  LicenseLock,
  licenseBlocks,
  useLicense,
  type License,
} from '../pages/LicensePage';
import { isVendorComputer } from '../pages/VendorPage';
import { PendingOrders } from './PendingOrders';
import { StaffAnnouncer, VoiceButton } from './StaffAnnouncer';
import { KitchenAutoPrint } from './TerminalPrinter';
import { ConnectionStatus } from './ConnectionStatus';
import { OfflineOrderSender } from './OfflineOrderSender';
import { StockAlerts } from './StockAlerts';
import { useBranding } from '../lib/branding';
import { BrandingHost } from './BrandingHost';
import { ReauthDialog } from './ReauthDialog';
import { CalculatorButton } from './Calculator';
import { StaffShiftButton } from './StaffShiftButton';
import { HostRenameBanner } from './HostRenameBanner';
import { LoginDevicesBanner } from '../pages/LoginDevicesPage';
import { AgreementBanner } from './AgreementDialog';
import { useTheme, useToast } from './ui';

export type Branch = {
  id: string;
  code: string;
  name: string;
  address: string | null;
  phone: string | null;
  timezone: string;
  currency: string;
  isActive: boolean;
  brandId: string | null;
};

type NavItem = {
  to: string;
  label: string;
  icon: string;
  visible: (me: Me) => boolean;
  // Opens in its own window (e.g. the queue TV screen).
  popup?: boolean;
};

/** Bridge exposed by the desktop (EXE) app; absent in browsers and the APK. */
type DesktopBridge = {
  openAnyDesk: () => Promise<{ installed: boolean; id: string | null }>;
};
export const desktop = (
  window as unknown as { fastfoodDesktop?: DesktopBridge }
).fastfoodDesktop;

/** Front-line staff (cashier, waiter, kitchen) get a compact panel without the admin sidebar. */
export const isFrontLine = (me: Me) =>
  me.tenantKind === 'BUSINESS' &&
  !can(me, 'reports.view') &&
  !can(me, 'settings.manage') &&
  !can(me, 'users.view');

// Items appear only when the server-issued permissions allow them. Hiding a link is a
// convenience; every endpoint still enforces authorization on the server.
export const navItems: NavItem[] = [
  {
    to: '/',
    label: t.nav.dashboard,
    icon: '◧',
    visible: (me) => me.tenantKind === 'BUSINESS',
  },
  {
    to: '/kassa',
    label: t.nav.pos,
    icon: '⊞',
    visible: (me) => can(me, 'pos.access'),
  },
  {
    to: '/buyurtmalar',
    label: t.nav.orders,
    icon: '☰',
    visible: (me) => can(me, 'orders.view'),
  },
  {
    to: '/bozorlik',
    label: t.market.title,
    icon: '🛒',
    visible: (me) => can(me, 'pos.access') || can(me, 'purchasing.manage'),
  },
  {
    to: '/tv-ekran',
    label: t.nav.tvScreen,
    icon: '📺',
    visible: (me) =>
      me.ordering?.tv.enabled !== false &&
      (can(me, 'pos.access') || can(me, 'settings.manage')),
  },
  {
    to: '/chiqimlar',
    label: 'Chiqimlar',
    icon: '💸',
    visible: (me) =>
      can(me, 'pos.access') ||
      can(me, 'finance.manage') ||
      can(me, 'finance.view'),
  },
  {
    to: '/oshxona',
    label: t.nav.kitchen,
    icon: '♨',
    visible: (me) => can(me, 'kitchen.access'),
  },
  {
    to: '/navbat',
    label: t.nav.queue,
    icon: '▣',
    visible: (me) => can(me, 'orders.view') || can(me, 'kitchen.access'),
    popup: true,
  },
  {
    to: '/ofitsiant',
    label: t.nav.waiter,
    icon: '▦',
    visible: (me) => can(me, 'orders.create'),
  },
  {
    to: '/smena',
    label: t.nav.shift,
    icon: '◴',
    visible: (me) => can(me, 'shifts.manage'),
  },
  {
    to: '/z-hisobotlar',
    label: t.zreport.nav,
    icon: '🧾',
    visible: (me) => can(me, 'shifts.manage') || can(me, 'reports.view'),
  },
  {
    to: '/hisobotlar',
    label: t.nav.reports,
    icon: '▤',
    visible: (me) => can(me, 'reports.view'),
  },
  {
    to: '/tahlil',
    label: t.nav.insights,
    icon: '↗',
    visible: (me) => can(me, 'reports.view'),
  },
  {
    to: '/ombor',
    label: t.nav.warehouse,
    icon: '▥',
    visible: (me) =>
      hasFeature(me, 'inventory') &&
      (can(me, 'inventory.view') || can(me, 'purchasing.manage')),
  },
  {
    to: '/yetkazish',
    label: t.delivery.title,
    icon: '➤',
    visible: (me) => hasFeature(me, 'delivery') && can(me, 'delivery.manage'),
  },
  {
    to: '/kuryer',
    label: t.delivery.courierTitle,
    icon: '➤',
    visible: (me) =>
      hasFeature(me, 'delivery') &&
      can(me, 'delivery.courier') &&
      !can(me, 'delivery.manage'),
  },
  {
    to: '/mijozlar',
    label: t.crm.title,
    icon: '☺',
    visible: (me) => can(me, 'customers.view'),
  },
  {
    to: '/operatsiyalar',
    label: t.nav.operations,
    icon: '✓',
    visible: (me) =>
      hasFeature(me, 'operations') &&
      (can(me, 'operations.perform') || can(me, 'operations.manage')),
  },
  {
    to: '/uskunalar',
    label: t.nav.assets,
    icon: '⚙',
    visible: (me) =>
      hasFeature(me, 'operations') &&
      (can(me, 'assets.manage') ||
        can(me, 'operations.manage') ||
        can(me, 'operations.perform')),
  },
  {
    to: '/oqitish',
    label: t.nav.training,
    icon: '✎',
    visible: (me) => hasFeature(me, 'operations'),
  },
  {
    to: '/tasdiqlar',
    label: t.nav.approvals,
    icon: '✔',
    visible: (me) =>
      hasFeature(me, 'operations') && can(me, 'approvals.decide'),
  },
  {
    to: '/ish-vaqti',
    label: t.hr.attendanceTitle,
    icon: '◷',
    visible: (me) => me.tenantKind === 'BUSINESS',
  },
  {
    to: '/ish-haqi',
    label: t.hr.payrollTitle,
    icon: '₴',
    visible: (me) =>
      hasFeature(me, 'hr') && (can(me, 'hr.manage') || can(me, 'finance.view')),
  },
  {
    to: '/moliya',
    label: t.finance.title,
    icon: '∑',
    visible: (me) => hasFeature(me, 'finance') && can(me, 'finance.view'),
  },
  {
    to: '/menyu',
    label: t.nav.menu,
    icon: '☷',
    visible: (me) => can(me, 'menu.view'),
  },
  {
    to: '/zallar',
    label: t.nav.floor,
    icon: '▦',
    visible: (me) => can(me, 'tables.manage'),
  },
  {
    to: '/xodimlar',
    label: t.nav.staff,
    icon: '◉',
    visible: (me) => can(me, 'users.view'),
  },
  {
    to: '/rollar',
    label: t.nav.roles,
    icon: '⚿',
    visible: (me) => can(me, 'users.view'),
  },
  {
    to: '/brendlar',
    label: t.nav.brands,
    icon: '❖',
    visible: (me) =>
      hasFeature(me, 'multi_brand') &&
      (can(me, 'brands.manage') || can(me, 'reports.view')),
  },
  {
    to: '/franshiza',
    label: t.nav.franchise,
    icon: '⚑',
    visible: (me) => hasFeature(me, 'franchise') && can(me, 'franchise.manage'),
  },
  {
    to: '/portal',
    label: t.nav.franchisePortal,
    icon: '⚑',
    visible: (me) =>
      hasFeature(me, 'franchise') &&
      can(me, 'franchise.portal') &&
      !can(me, 'franchise.manage'),
  },
  {
    to: '/filiallar',
    label: t.nav.branches,
    icon: '⌂',
    visible: (me) => can(me, 'branches.view') || can(me, 'branches.manage'),
  },
  {
    to: '/kirish-qurilmalari',
    label: t.loginDevices.nav,
    icon: '🔐',
    // The restaurant Owner, and Admins (users.manage) for their staff's requests.
    visible: (me) =>
      me.tenantKind === 'BUSINESS' &&
      (me.roleKeys.includes('owner') ||
        me.permissions.includes('users.manage')),
  },
  {
    to: '/yangilanishlar',
    label: t.appUpdates.nav,
    icon: '⬆',
    visible: (me) =>
      me.tenantKind === 'BUSINESS' &&
      (me.roleKeys.includes('owner') ||
        me.permissions.includes('settings.manage')),
  },
  {
    to: '/qurilmalar',
    label: t.nav.devices,
    icon: '▣',
    visible: (me) => can(me, 'devices.manage'),
  },
  {
    to: '/sozlamalar',
    label: t.nav.settings,
    icon: '⚙',
    visible: (me) => can(me, 'settings.manage'),
  },
  {
    to: '/printerlar',
    label: t.nav.printers,
    icon: '⎙',
    visible: (me) =>
      hasFeature(me, 'kitchen_printing') &&
      (can(me, 'settings.manage') ||
        can(me, 'pos.access') ||
        // Oshxona and Ofitsiant: this device's printer, status and test print.
        can(me, 'kitchen.access') ||
        can(me, 'orders.create')),
  },
  {
    to: '/tolovlar',
    label: t.nav.payments,
    icon: '₪',
    visible: (me) =>
      hasFeature(me, 'online_payments') && can(me, 'settings.manage'),
  },
  {
    to: '/obuna',
    label: t.nav.billing,
    icon: '◇',
    visible: (me) => can(me, 'settings.manage'),
  },
  {
    to: '/bildirishnomalar',
    label: t.nav.notifications,
    icon: '✉',
    visible: (me) => can(me, 'notifications.manage'),
  },
  {
    to: '/integratsiyalar',
    label: t.nav.developer,
    icon: '⌘',
    visible: (me) =>
      hasFeature(me, 'developer_api') && can(me, 'developer.manage'),
  },
  {
    to: '/qr-tolov',
    label: t.nav.qrPay,
    icon: '▩',
    visible: (me) => can(me, 'settings.manage'),
  },
  {
    to: '/chek-dizayni',
    label: t.nav.receiptDesign,
    icon: '🧾',
    visible: (me) => can(me, 'settings.manage'),
  },
  {
    to: '/dizayn',
    label: t.design.nav,
    icon: '🎨',
    visible: (me) => can(me, 'settings.manage'),
  },
  {
    to: '/sotuvchi',
    label: t.nav.vendor,
    icon: '★',
    visible: () => isVendorComputer(),
  },
  {
    to: '/litsenziya',
    label: t.nav.license,
    icon: '🔑',
    visible: (me) => me.tenantKind === 'BUSINESS' && !!desktop,
  },
  {
    to: '/audit',
    label: t.nav.audit,
    icon: '☰',
    visible: (me) => can(me, 'audit.view'),
  },
  {
    to: '/platforma/bizneslar',
    label: t.nav.tenants,
    icon: '◈',
    visible: (me) => me.isPlatformAdmin,
  },
  {
    to: '/platforma/obunalar',
    label: t.nav.platformBilling,
    icon: '◇',
    visible: (me) => me.isPlatformAdmin,
  },
  {
    to: '/platforma/audit',
    label: t.nav.platformAudit,
    icon: '☰',
    visible: (me) => me.isPlatformAdmin,
  },
  {
    to: '/hisob',
    label: t.nav.account,
    icon: '☺',
    visible: (me) => me.authMethod === 'PASSWORD',
  },
];

export function useAdminMenuVisibility(enabled = true) {
  return useQuery({
    queryKey: ['admin-menu-visibility'],
    queryFn: () =>
      api<{ hidden: string[] }>('/admin/menu-visibility').then((d) => d.hidden),
    enabled,
    staleTime: 60_000,
  });
}

export function useBranches(enabled = true) {
  return useQuery({
    queryKey: ['branches'],
    queryFn: () =>
      api<{ branches: Branch[] }>('/branches').then((data) => data.branches),
    enabled,
  });
}

function BranchSwitcher({ me }: { me: Me }) {
  const branches = useBranches(me.tenantKind === 'BUSINESS');
  const client = useQueryClient();
  const toast = useToast();
  const active = branches.data?.filter((branch) => branch.isActive) ?? [];
  if (me.tenantKind !== 'BUSINESS' || active.length === 0) return null;
  if (me.authMethod === 'PIN') {
    const branch = active.find((item) => item.id === me.activeBranchId);
    return <span className="branch-pill">⌂ {branch?.name ?? '—'}</span>;
  }
  return (
    <label className="branch-select">
      <span className="sr-only">{t.nav.branch}</span>
      <select
        value={me.activeBranchId ?? ''}
        onChange={async (event) => {
          try {
            await post('/auth/branch', { branchId: event.target.value });
            await client.invalidateQueries();
          } catch {
            toast(t.common.errorTitle, 'error');
          }
        }}
      >
        {!me.activeBranchId && <option value="">{t.nav.selectBranch}</option>}
        {active.map((branch) => (
          <option key={branch.id} value={branch.id}>
            {branch.name}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Trial and payment reminders for tenant managers. */
function BillingBanner({ me }: { me: Me }) {
  const billing = me.billing;
  if (!billing) return null;
  let text: string | null = null;
  let tone = 'info';
  if (billing.status === 'PAST_DUE' || billing.status === 'SUSPENDED') {
    text = t.billing.pastDueBanner;
    tone = 'danger';
  } else if (billing.openInvoice) {
    text = t.billing.dueBanner
      .replace('{amount}', formatMoney(billing.openInvoice.amount))
      .replace('{date}', formatDateTime(billing.openInvoice.dueDate));
    tone = 'warning';
  } else if (billing.trialDaysLeft !== null && billing.trialDaysLeft <= 7)
    text = t.billing.trialBanner.replace(
      '{days}',
      String(billing.trialDaysLeft),
    );
  if (!text) return null;
  return (
    <div className={`billing-banner ${tone}`} role="status">
      <span>{text}</span>
      <NavLink to="/obuna" className="btn btn-sm btn-secondary">
        {t.billing.openBilling}
      </NavLink>
    </div>
  );
}

/** Reports this terminal's app version and liveness for the device fleet view. */
function useDeviceHeartbeat() {
  useEffect(() => {
    const beat = () =>
      void post('/devices/heartbeat', { version: appVersion }).catch(
        () => undefined,
      );
    beat();
    const timer = setInterval(beat, 5 * 60_000);
    return () => clearInterval(timer);
  }, []);
}

/** Queue/TV screens open in their own window so the main app stays usable. */
function openPopup(path: string) {
  window.open(path, 'fastfood-tv', 'popup,width=1280,height=760');
}

/** Offline / expired / blocked state decided by the central control (server-enforced). */
function ControlBanner({ me }: { me: Me }) {
  const control = me.control;
  if (!control || control.mode === 'ONLINE' || control.mode === 'UNLINKED')
    return null;
  const b = t.control.banner;
  let text: string;
  if (control.mode === 'OFFLINE')
    text = b.OFFLINE.replace(
      '{until}',
      control.offlineUntil
        ? new Date(control.offlineUntil).toLocaleString('uz-UZ')
        : '—',
    );
  else if (control.mode === 'BLOCKED') text = b.BLOCKED;
  else text = control.reason === 'CLOCK' ? b.CLOCK : b.EXPIRED;
  return (
    <div
      className={`billing-banner ${control.mode === 'OFFLINE' ? 'warning' : 'danger'}`}
      role="status"
    >
      <span>{text}</span>
    </div>
  );
}

function LicenseBanner({ license }: { license: License | undefined }) {
  if (!license?.selfHosted) return null;
  if (license.status !== 'EXPIRING' && license.status !== 'TRIAL') return null;
  const text = (
    license.trial
      ? t.license.trialHoursBanner
      : license.status === 'TRIAL'
        ? t.license.trialBanner
        : t.license.banner
  )
    .replace('{days}', String(license.daysLeft ?? 0))
    .replace('{hours}', String(license.hoursLeft ?? 0));
  return (
    <div className="billing-banner warning" role="status">
      <span>{text}</span>
      <NavLink to="/litsenziya" className="btn btn-sm btn-secondary">
        {t.license.title}
      </NavLink>
    </div>
  );
}

function UpdateBanner() {
  const pwa = usePwa();
  if (!pwa.updateReady) return null;
  return (
    <div className="billing-banner info" role="status">
      <span>{t.pwa.updateReady}</span>
      <button className="btn btn-sm btn-primary" onClick={applyUpdate}>
        {t.pwa.update}
      </button>
    </div>
  );
}

export function AppShell() {
  const { data: me } = useMe();
  const theme = useTheme();
  const navigate = useNavigate();
  const client = useQueryClient();
  const [menuOpen, setMenuOpen] = useState(false);
  const pwa = usePwa();
  const location = useLocation();
  const toast = useToast();
  const license = useLicense(me?.tenantKind === 'BUSINESS');
  useDeviceHeartbeat();
  const branding = useBranding(me?.tenantKind === 'BUSINESS');
  const online = useRealtime(
    me?.tenantKind === 'BUSINESS' ? me.activeBranchId : null,
  );
  const adminVisibility = useAdminMenuVisibility(me?.tenantKind === 'BUSINESS');
  if (!me) return null;
  // The FastFood application: staff (not managers) get their own panel's pages only,
  // exactly like the dedicated Kassa / Oshxona / Ofitsiant applications.
  const panelKind: ShellKind =
    shellKind() === 'universal' && isFrontLine(me)
      ? me.roleKeys.includes('waiter') && can(me, 'orders.create')
        ? 'waiter'
        : can(me, 'pos.access')
          ? 'cashier'
          : can(me, 'kitchen.access')
            ? 'kitchen'
            : can(me, 'orders.create')
              ? 'waiter'
              : 'universal'
      : shellKind();
  // Kassa, Oshxona and Ofitsiant open their own page only, even by a typed address.
  if (location.pathname !== '/' && !shellAllows(location.pathname, panelKind))
    return <Navigate to="/" replace />;
  const adminHidden = adminVisibility.data ?? [];

  // Menus the vendor switched off for this install (via the licence).
  const hidden = license.data?.hiddenMenus ?? [];
  // The design page appears only while the Owner delegated design to the Admin.
  const delegated = branding.data?.delegated ?? false;

  const isCashierApp =
    panelKind === 'cashier' ||
    (panelKind !== 'waiter' && isFrontLine(me) && can(me, 'pos.access'));

  // The Kassa menu: these five sections only, in this order. Permissions and the menus
  // the vendor switched off still apply.
  const cashierMenu: [string, string][] = [
    ['/kassa', t.nav.pos],
    ['/buyurtmalar', t.nav.orderHistory],
    ['/printerlar', t.nav.printerSettings],
    ['/tv-ekran', t.nav.tvScreen],
    ['/bozorlik', t.market.title],
  ];

  const items = isCashierApp
    ? cashierMenu.flatMap(([to, label]) => {
        const item = navItems.find((entry) => entry.to === to);
        return item && item.visible(me) && !hidden.includes(to)
          ? [{ ...item, label }]
          : [];
      })
    : navItems
        .filter(
          (item) =>
            item.visible(me) &&
            shellAllows(item.to, panelKind) &&
            !hidden.includes(item.to) &&
            !adminHidden.includes(item.to) &&
            (item.to !== '/dizayn' || delegated),
        )
        .map((item) =>
          item.to === '/printerlar' && isFrontLine(me)
            ? { ...item, label: t.nav.printerSettings }
            : item,
        );
  const menuDisabled = hidden.some(
    (path) =>
      location.pathname === path || location.pathname.startsWith(`${path}/`),
  );
  const compact = isFrontLine(me);

  const logout = async () => {
    await post('/auth/logout').catch(() => undefined);
    // Remote access through the central address: forget the chosen business too.
    await post('/relay/exit').catch(() => undefined);
    client.setQueryData(meKey, null);
    client.clear();
    navigate(me.authMethod === 'PIN' ? '/pin' : '/kirish', { replace: true });
  };

  return (
    <div
      className={`shell ${menuOpen ? 'menu-open' : ''} ${compact ? 'compact' : ''} ${
        location.pathname.startsWith('/kassa') ? 'pos-mode' : ''
      }`}
    >
      <aside className="sidebar" aria-label={t.nav.openMenu}>
        <div className="sidebar-brand">
          <span className="brand-mark" aria-hidden="true">
            F<span>•</span>
          </span>
          <span>
            <strong>FAST FOOD</strong>
            <small>{me.tenant.name}</small>
          </span>
        </div>
        <nav>
          {items.map((item) =>
            item.popup ? (
              <a
                key={item.to}
                href={item.to}
                className="nav-link"
                onClick={(event) => {
                  event.preventDefault();
                  setMenuOpen(false);
                  openPopup(item.to);
                }}
              >
                <span aria-hidden="true">{item.icon}</span>
                {item.label} ↗
              </a>
            ) : (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.to === '/'}
                onClick={() => setMenuOpen(false)}
                className={({ isActive }) =>
                  `nav-link ${isActive ? 'active' : ''}`
                }
              >
                <span aria-hidden="true">{item.icon}</span>
                {item.label}
              </NavLink>
            ),
          )}
        </nav>
        {shellAllows('/holat') && (
          <div className="sidebar-footer">
            <NavLink to="/holat" className="nav-link subtle">
              <span aria-hidden="true">◎</span>
              {t.nav.systemStatus}
            </NavLink>
          </div>
        )}
      </aside>
      <div className="shell-main">
        <header className="shell-topbar">
          <button
            className="icon-button menu-toggle"
            aria-label={t.nav.openMenu}
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((value) => !value)}
          >
            ☰
          </button>
          <BranchSwitcher me={me} />
          <div className="topbar-spacer" />
          {/* Kassa, Ofitsiant and Oshxona staff open and close their own shift. */}
          {compact && <StaffShiftButton cashier={isCashierApp} />}
          {(panelKind === 'waiter' ||
            (compact && me.roleKeys.includes('waiter'))) && (
            <CalculatorButton />
          )}
          <LiveClock />
          {me.tenantKind === 'BUSINESS' && hasFeature(me, 'inventory') && (
            <StockAlerts />
          )}
          {me.tenantKind === 'BUSINESS' && can(me, 'orders.view') && (
            <>
              <VoiceButton />
              <StaffAnnouncer />
              <KitchenAutoPrint />
              <OfflineOrderSender />
            </>
          )}
          {me.tenantKind === 'BUSINESS' && (
            <ConnectionStatus me={me} online={online} />
          )}
          {desktop && (
            <button
              className="icon-button topbar-optional"
              aria-label={t.remote.anydesk}
              title={t.remote.anydesk}
              onClick={async () => {
                const result = await desktop!.openAnyDesk();
                toast(
                  !result.installed
                    ? t.remote.notInstalled
                    : result.id
                      ? t.remote.yourId.replace('{id}', result.id)
                      : t.remote.opened,
                );
              }}
            >
              🖥
            </button>
          )}
          {pwa.installable && (
            <button
              className="btn btn-ghost btn-sm topbar-optional"
              onClick={() => void promptInstall()}
            >
              {t.pwa.install}
            </button>
          )}
          {document.fullscreenEnabled && (
            <button
              className="icon-button topbar-optional"
              onClick={() => void toggleFullscreen()}
              aria-label={t.pwa.fullscreen}
              title={t.pwa.fullscreen}
            >
              ⛶
            </button>
          )}
          <button
            className="icon-button"
            onClick={theme.toggle}
            aria-label={theme.dark ? t.nav.lightTheme : t.nav.darkTheme}
            title={theme.dark ? t.nav.lightTheme : t.nav.darkTheme}
          >
            {theme.dark ? '☀' : '☾'}
          </button>
          <div className="user-chip">
            <span className="avatar" aria-hidden="true">
              {me.displayName.slice(0, 1).toUpperCase()}
            </span>
            <span className="user-name">{me.displayName}</span>
          </div>
          <button className="btn btn-ghost btn-sm" onClick={logout}>
            {t.nav.logout}
          </button>
        </header>
        <main className="shell-content" id="main">
          {can(me, 'orders.approve') && me.activeBranchId && (
            <PendingOrders branchId={me.activeBranchId} />
          )}
          {compact && (
            <nav className="compact-nav" aria-label={t.nav.openMenu}>
              {items.map((item) =>
                item.popup ? (
                  <a
                    key={item.to}
                    href={item.to}
                    className="compact-link"
                    onClick={(event) => {
                      event.preventDefault();
                      openPopup(item.to);
                    }}
                  >
                    {item.icon} {item.label}
                  </a>
                ) : (
                  <NavLink
                    key={item.to}
                    to={item.to}
                    end={item.to === '/'}
                    className={({ isActive }) =>
                      `compact-link ${isActive ? 'active' : ''}`
                    }
                  >
                    {item.icon} {item.label}
                  </NavLink>
                ),
              )}
            </nav>
          )}
          <UpdateBanner />
          <LicenseBanner license={license.data} />
          <AppUpdateBanner />
          <BillingBanner me={me} />
          <ControlBanner me={me} />
          {me.tenantKind === 'BUSINESS' &&
            (me.roleKeys.includes('owner') ||
              me.permissions.includes('users.manage')) && (
              <LoginDevicesBanner
                onOpen={() => navigate('/kirish-qurilmalari')}
              />
            )}
          {me.tenantKind === 'BUSINESS' && me.roleKeys.includes('owner') && (
            <AgreementBanner />
          )}
          {/* The Owner's Windows-name request waits for the Admin here. */}
          {me.tenantKind === 'BUSINESS' && can(me, 'settings.manage') && (
            <HostRenameBanner />
          )}
          <WalkinAlerts />
          <ReadyAlerts />
          {licenseBlocks(license.data) ? (
            <LicenseLock license={license.data!} />
          ) : menuDisabled ? (
            <div className="state">
              <h1>{t.vendor.menuOffTitle}</h1>
              <p>{t.vendor.menuOffText}</p>
            </div>
          ) : (
            <Outlet />
          )}
        </main>
      </div>
      {menuOpen && (
        <button
          className="scrim"
          aria-label={t.common.close}
          onClick={() => setMenuOpen(false)}
        />
      )}
      <ReauthDialog />
      <BrandingHost />
    </div>
  );
}
