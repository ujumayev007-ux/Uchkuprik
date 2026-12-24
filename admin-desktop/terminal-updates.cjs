'use strict';
// FastFood Terminal in-app updates (1.19.0). The restaurant server tells which Terminal
// release the central server published for it (never newer than the server itself, so
// the server is always updated first). Before anything runs, the release must carry
// the central server's signature (public key baked into this build) and the downloaded
// installer must match its SHA-256. Nothing is installed while the user has not
// confirmed; the installer keeps this computer's settings and printer configuration
// (they live in the user profile, not in the program folder).
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}

function verifyRelease(update, publicKeyB64) {
  try {
    const key = crypto.createPublicKey({
      key: Buffer.from(publicKeyB64, 'base64url'),
      format: 'der',
      type: 'spki',
    });
    const [body, signature] = String(update.signature).split('.');
    if (
      !crypto.verify(
        null,
        Buffer.from(body, 'base64url'),
        key,
        Buffer.from(signature, 'base64url'),
      )
    )
      return false;
    const signed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return (
      signed.t === 'release' &&
      signed.platform === 'TERMINAL' &&
      signed.version === update.version &&
      signed.url === update.url &&
      signed.sha256 === update.sha256
    );
  } catch {
    return false;
  }
}

/**
 * @param {{ serverUrl: () => string, publicKey: string | null,
 *           log: (m: string) => void, send: (channel: string, data: unknown) => void }} options
 */
function registerTerminalUpdates({ serverUrl, publicKey, log, send }) {
  // Loaded here so the signature check above can be tested without Electron.
  const { app, ipcMain } = require('electron');
  let downloading = false;

  async function available() {
    const base = serverUrl();
    if (!base) return { update: null, reason: 'Server manzili yo‘q.' };
    const response = await fetch(`${base}/api/app/terminal-update`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok)
      return {
        update: null,
        reason: `Server yangilanish ma’lumotini bermadi (HTTP ${response.status}).`,
      };
    const data = await response.json();
    const update = data.update;
    if (!update) return { update: null, serverVersion: data.serverVersion };
    if (compareVersions(update.version, app.getVersion()) <= 0)
      return { update: null, serverVersion: data.serverVersion };
    if (compareVersions(update.version, data.serverVersion) > 0)
      return {
        update: null,
        serverVersion: data.serverVersion,
        reason: 'Avval Kassa kompyuteridagi serverni yangilang.',
      };
    if (
      !publicKey ||
      !String(update.url).startsWith('https://') ||
      !/^[0-9a-f]{64}$/.test(update.sha256) ||
      !verifyRelease(update, publicKey)
    )
      return {
        update: null,
        serverVersion: data.serverVersion,
        reason: 'Yangilanish imzosi tasdiqlanmadi — o‘rnatilmaydi.',
      };
    return { update, serverVersion: data.serverVersion };
  }

  ipcMain.handle('terminal-updates:check', async () => {
    try {
      const result = await available();
      return {
        current: app.getVersion(),
        serverVersion: result.serverVersion ?? null,
        reason: result.reason ?? null,
        update: result.update
          ? {
              version: result.update.version,
              notes: result.update.notes ?? '',
              size: result.update.size ?? null,
              publishedAt: result.update.publishedAt ?? null,
            }
          : null,
      };
    } catch (error) {
      log(`terminal update check failed: ${error.message}`);
      return {
        current: app.getVersion(),
        update: null,
        reason: 'Server bilan bog‘lanib bo‘lmadi. Tarmoqni tekshiring.',
      };
    }
  });

  ipcMain.handle('terminal-updates:install', async () => {
    if (downloading) throw new Error('Yangilanish allaqachon yuklanmoqda');
    downloading = true;
    try {
      const { update, reason } = await available();
      if (!update) throw new Error(reason || 'Yangi versiya topilmadi');
      log(`downloading terminal update ${update.version}`);
      const response = await fetch(update.url, {
        signal: AbortSignal.timeout(30 * 60_000),
      });
      if (!response.ok || !response.body)
        throw new Error(`Yuklab bo‘lmadi (HTTP ${response.status})`);
      const total =
        Number(response.headers.get('content-length')) || update.size || 0;
      const chunks = [];
      let received = 0;
      for await (const chunk of response.body) {
        chunks.push(Buffer.from(chunk));
        received += chunk.length;
        if (total)
          send(
            'terminal-updates:progress',
            Math.round((received / total) * 100),
          );
      }
      const data = Buffer.concat(chunks);
      const hash = crypto.createHash('sha256').update(data).digest('hex');
      if (hash !== update.sha256)
        throw new Error(
          'Yuklangan fayl buzilgan (SHA-256 mos emas) — o‘rnatilmadi. Qayta urinib ko‘ring.',
        );
      const dir = path.join(app.getPath('userData'), 'updates');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(
        dir,
        `FastFood-Terminal-Setup-${update.version}.exe`,
      );
      fs.writeFileSync(file, data);
      log(`starting terminal installer ${file}`);
      spawn(file, [], { detached: true, stdio: 'ignore' }).unref();
      setTimeout(() => app.quit(), 1500);
      return { ok: true, version: update.version };
    } finally {
      downloading = false;
    }
  });
}

module.exports = { registerTerminalUpdates, compareVersions, verifyRelease };
