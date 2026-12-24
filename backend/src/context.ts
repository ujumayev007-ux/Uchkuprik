import type { Logger } from 'pino';
import type { Db } from './db.js';
import type { SecretBox } from './lib/crypto.js';
import type { EventBus } from './realtime/bus.js';
import type { TelegramTransport } from './modules/notifications/notify.js';
import type { WebhookSender } from './modules/developer/webhooks.js';
import type { ControlRuntime } from './modules/control/runtime.js';
import type { ControlViewProvider } from './modules/control/view.js';
import type { BackupStore } from './lib/backup-store.js';

export type Services = {
  db: Db;
  secrets: SecretBox;
  logger: Logger;
  // Secure cookies with the __Host- prefix require HTTPS (production).
  secureCookies: boolean;
  now?: () => Date;
  // Real-time notifications; optional so tests and tools can run without sockets.
  events?: EventBus;
  // Post-commit hook for order changes (kitchen ticket printing).
  afterOrderChange?: (orderId: string) => Promise<void>;
  // Telegram Bot API client; tests inject a fake, production uses the real API.
  telegram?: TelegramTransport;
  // Outgoing webhook HTTP client; tests inject a recorder.
  webhookSender?: WebhookSender;
  // Desktop/self-hosted install: no SaaS subscriptions or billing.
  selfHosted?: boolean;
  // Password sign-in from a computer or phone the restaurant Owner has not approved
  // waits for the Owner (on in every server; tests switch it on where they test it).
  loginApproval?: boolean;
  // Identity of this desktop install (licences are bound to it) and first install time.
  installId?: string;
  installedAt?: Date;
  // The desktop app can rename this Windows computer (Owner request + Admin consent).
  hostRenameAgent?: boolean;
  // Vendor status document for remote licence renewals and blocking.
  licenseStatusUrl?: string;
  // SUPER_OWNER control channel (central server and/or customer install).
  control?: {
    // This process is the central server and may sign grants.
    plane: boolean;
    signingKeyPem?: string;
    // Public keys whose signatures installs accept.
    trustedKeys: string[];
    // Central server address an install reports to.
    url?: string;
    // Central server only: tell installs to move to this address (server migration).
    relocateTo?: string;
    // Device private key (PEM) from the launcher's OS secure storage.
    deviceKeyPem?: string;
  };
  // Public address of this server (links in Telegram receipts).
  appOrigin?: string;
  // Connection string, used only by backup tooling.
  databaseUrl?: string;
  // Backups of the restaurant computer (desktop app only).
  backups?: BackupStore;
  // Off-device copies of the newest backup (folder / central server).
  offsite?: import('./lib/backup-offsite.js').OffsiteBackups;
  // Called after an answer is sent when the server must restart (database swap).
  requestRestart?: () => void;
  // Version of the running build (compared with the policy's minimum version).
  appVersion?: string;
  // Control state per tenant (feature switches, offline mode, financial visibility).
  controlView?: ControlViewProvider;
  // Customer-side agent (self-hosted installs only).
  controlRuntime?: ControlRuntime;
  // Central server only: sockets of restaurant servers open for remote access.
  relayHub?: import('./modules/relay/hub.js').RelayHub;
  // Requests per minute. Defaults suit production; tests raise them.
  limits?: {
    credentialsPerMinute?: number;
    apiPerMinute?: number;
    // Per hour; 0 disables self-service registration.
    signupsPerHour?: number;
  };
};
