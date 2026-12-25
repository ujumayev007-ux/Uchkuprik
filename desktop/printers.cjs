'use strict';
// Receipt, kitchen and additional (bar) printers of this computer (Windows printers).
// Shared by the Kassa application (admin-desktop) and the server edition (desktop): each
// main.cjs registers them once with its own window, server address and settings file.
//
// Every print goes through one persistent queue (print-queue.json in the data folder):
// a job has a unique id and a status, survives a restart of the application or of the
// computer, is retried with a growing pause, and is never printed twice — kitchen and bar
// tickets print only the items the printer has not printed yet (kitchen-printed.json).
const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { BrowserWindow, ipcMain } = require('electron');

const read = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return {};
  }
};
function writeAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value));
  fs.renameSync(temp, file);
}

// Printer roles of this computer. One Windows printer may serve several roles.
const ROLES = {
  receipt: { key: 'receiptPrinter', label: 'Kassa printeri' },
  kitchen: { key: 'kitchenPrinter', label: 'Oshxona printeri' },
  extra: { key: 'extraPrinter', label: 'Qo‘shimcha printer' },
};

const MISSING = (label, name) =>
  name
    ? `${label} («${name}») topilmadi. Printer kompyuterga ulanganini va yoqilganini tekshiring, so‘ng «Qayta urinish»ni bosing.`
    : `${label} tanlanmagan va Windows’da asosiy printer yo‘q. «Printerlar» oynasida printerni tanlang.`;
const OFFLINE = (label, name) =>
  `${label} («${name}») javob bermayapti (offline). Printerni yoqing, kabel, Wi-Fi yoki IP manzilini tekshiring va qayta urinib ko‘ring.`;
const FAILED = (label, reason) =>
  `${label} chop etmadi${reason ? ` (${reason})` : ''}. Printer yoqilgani, qog‘oz borligi va ulanganini tekshiring, so‘ng qayta urinib ko‘ring.`;

/** Windows' own view of its printers (null when it can not be asked). */
function windowsPrinters() {
  return new Promise((resolve) =>
    execFile(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Get-CimInstance Win32_Printer | Select-Object Name,Default,WorkOffline,PrinterStatus,PortName,Network,Local,ShareName | ConvertTo-Json -Compress',
      ],
      { windowsHide: true, timeout: 8000 },
      (error, stdout) => {
        if (error) return resolve(null);
        try {
          const value = JSON.parse(stdout);
          resolve(Array.isArray(value) ? value : [value]);
        } catch {
          resolve(null);
        }
      },
    ),
  );
}

/** How Windows reaches the printer: USB, network (IP) or a shared printer. */
function connectionOf(printer) {
  const port = String(printer?.PortName ?? '');
  const ip = port.match(/(\d{1,3}(?:\.\d{1,3}){3})/);
  if (ip) return { type: 'NETWORK', address: ip[1], port };
  if (/^USB/i.test(port)) return { type: 'USB', address: null, port };
  if (printer?.Network === true || port.startsWith('\\\\'))
    return { type: 'SHARED', address: null, port };
  if (/^(LPT|COM)/i.test(port)) return { type: 'SERIAL', address: null, port };
  return { type: 'OTHER', address: null, port };
}

/**
 * Windows keeps accepting jobs for a printer that is unplugged or switched off (they wait
 * in the queue): ask Windows first, so the cashier gets a clear message instead.
 */
async function ensurePrinterReady(config, label) {
  if (process.platform !== 'win32') return;
  const printers = await windowsPrinters();
  if (!printers) return;
  const target = config.deviceName
    ? printers.find((p) => p.Name === config.deviceName)
    : printers.find((p) => p.Default === true);
  if (!target) throw new Error(MISSING(label, config.deviceName));
  // PrinterStatus 7 = offline.
  if (target.WorkOffline === true || target.PrinterStatus === 7)
    throw new Error(OFFLINE(label, target.Name));
}

const DEFAULT_CONFIG = {
  deviceName: '',
  widthMm: 80,
  copies: 1,
  auto: false,
  // Orders placed before automatic printing was switched on are not printed.
  enabledAt: '',
};

function cleanConfig(value, before) {
  const auto = value?.auto === true;
  return {
    deviceName: String(value?.deviceName ?? '').slice(0, 200),
    widthMm: value?.widthMm === 58 ? 58 : 80,
    copies: Math.min(5, Math.max(1, Math.trunc(Number(value?.copies) || 1))),
    auto,
    enabledAt:
      auto && !(before.auto && before.enabledAt)
        ? new Date().toISOString()
        : auto
          ? before.enabledAt
          : '',
  };
}

/**
 * @param {{ enabled: () => boolean, getWin: () => Electron.BrowserWindow | null,
 *   getUrl: () => string, dataDir: string, settingsFile: string,
 *   saveSettings: (change: object) => void, log: (message: string) => void }} options
 */
module.exports = function registerPrinters({
  enabled,
  getWin,
  getUrl,
  dataDir,
  settingsFile,
  saveSettings,
  log,
}) {
  // Only the Kassa application, and only pages of its own restaurant server, may use it.
  // The choices live in this computer's own settings file (per terminal): other terminals
  // and the restaurant's network printers are never touched.
  const fromServerPage = (event) =>
    enabled() &&
    !!getWin() &&
    event.sender === getWin().webContents &&
    !!getUrl() &&
    String(event.senderFrame?.url || '').startsWith(`${getUrl()}/`);
  const guard = (event) => {
    if (!fromServerPage(event)) throw new Error('Ruxsat yo‘q');
  };
  // Read from the file every time: the choice survives restarts, reconnects and new
  // orders, and nothing in memory can overwrite it with an older value.
  const configOf = (role) => ({
    ...DEFAULT_CONFIG,
    ...(read(settingsFile)[ROLES[role].key] ?? {}),
  });
  const setConfig = (role, value) => {
    const next = cleanConfig(value, configOf(role));
    saveSettings({ [ROLES[role].key]: next });
    const saved = configOf(role);
    if (saved.deviceName !== next.deviceName || saved.auto !== next.auto)
      throw new Error(
        'Printer sozlamasi saqlanmadi: sozlamalar fayliga yozib bo‘lmadi. Kompyuterni qayta ishga tushirib ko‘ring.',
      );
    log(
      `${role} printer: ${next.deviceName || '(Windows default)'} ${next.widthMm}mm x${next.copies} auto=${next.auto}`,
    );
    return next;
  };

  /**
   * Opens a print page of this server in a hidden window, waits until `selector` is drawn
   * (anything else — sign-in page, error — is never printed), lets `decide` read the page,
   * and prints it silently on the chosen Windows printer when `decide` says so.
   * `fitHeight`: the paper is cut right after the content (no metres of blank roll).
   */
  async function printServerPage(
    role,
    config,
    pageUrl,
    selector,
    decide,
    fitHeight,
  ) {
    const label = ROLES[role].label;
    await ensurePrinterReady(config, label);
    const printWin = new BrowserWindow({
      show: false,
      // A hidden window is throttled by Chromium (slow timers): print without delay.
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    try {
      await printWin.loadURL(pageUrl);
      const drawn = await printWin.webContents.executeJavaScript(
        `new Promise((resolve) => { const start = Date.now(); (function wait() { if (document.querySelector(${JSON.stringify(selector)})) resolve(true); else if (Date.now() - start > 12000) resolve(false); else setTimeout(wait, 100); })(); })`,
      );
      if (!drawn)
        throw new Error(
          `${label}: chek sahifasi serverdan ochilmadi. Server ishlayotganini va tarmoqni tekshiring.`,
        );
      const info = decide
        ? await printWin.webContents.executeJavaScript(decide)
        : { print: true };
      if (!info.print) return info;
      // 96 CSS px per inch; 6 mm of paper after the last line before the cut.
      const heightMm = fitHeight
        ? Math.min(
            2000,
            Math.max(
              40,
              Math.ceil(
                ((await printWin.webContents.executeJavaScript(
                  `Math.ceil(document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect().bottom)`,
                )) *
                  25.4) /
                  96,
              ) + 6,
            ),
          )
        : 297;
      await new Promise((resolve, reject) =>
        printWin.webContents.print(
          {
            silent: true,
            printBackground: true,
            ...(config.deviceName ? { deviceName: config.deviceName } : {}),
            copies: config.copies,
            margins: { marginType: 'none' },
            pageSize: { width: config.widthMm * 1000, height: heightMm * 1000 },
          },
          (ok, reason) =>
            ok ? resolve() : reject(new Error(FAILED(label, reason))),
        ),
      );
      return info;
    } finally {
      if (!printWin.isDestroyed()) printWin.destroy();
    }
  }

  // ------------------------------------------------------------ persistent print queue
  const QUEUE_FILE = path.join(dataDir, 'print-queue.json');
  const KEEP_JOBS_MS = 3 * 86_400_000;
  const MAX_JOBS = 300;
  // Pause before the next automatic attempt: 10 s, 20 s, 40 s ... at most 5 minutes.
  const MAX_ATTEMPTS = 25;
  const backoff = (attempt) => Math.min(300_000, 10_000 * 2 ** (attempt - 1));
  const readQueue = () => {
    const value = read(QUEUE_FILE);
    return Array.isArray(value.jobs) ? value : { jobs: [] };
  };
  const saveQueue = (queue) => {
    const now = Date.now();
    queue.jobs = queue.jobs
      .filter(
        (job) =>
          job.status === 'PENDING' ||
          job.status === 'PRINTING' ||
          now - Date.parse(job.updatedAt) < KEEP_JOBS_MS,
      )
      .slice(-MAX_JOBS);
    writeAtomic(QUEUE_FILE, queue);
  };
  const updateJob = (id, change) => {
    const queue = readQueue();
    const job = queue.jobs.find((entry) => entry.id === id);
    if (!job) return null;
    Object.assign(job, change, { updatedAt: new Date().toISOString() });
    saveQueue(queue);
    return job;
  };
  const publicJob = (job) => ({
    id: job.id,
    role: job.role,
    roleLabel: ROLES[job.role]?.label ?? job.role,
    orderId: job.orderId ?? null,
    number: job.number ?? null,
    kind: job.kind,
    status: job.status,
    attempts: job.attempts,
    lastError: job.lastError ?? null,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  });

  /**
   * Adds a job, or wakes the waiting job with the same key (a kitchen or bar ticket of one
   * order is one job: the ticket prints whatever is new at the time it runs).
   */
  function enqueue(role, kind, { orderId = null, pagePath = null, key }) {
    const queue = readQueue();
    const now = new Date().toISOString();
    const waiting = queue.jobs.find(
      (job) =>
        job.key === key &&
        (job.status === 'PENDING' || job.status === 'FAILED'),
    );
    if (waiting) {
      Object.assign(waiting, {
        status: 'PENDING',
        nextTryAt: 0,
        updatedAt: now,
      });
      saveQueue(queue);
      return waiting.id;
    }
    const job = {
      id: crypto.randomUUID(),
      key,
      role,
      kind,
      orderId,
      pagePath,
      status: 'PENDING',
      attempts: 0,
      lastError: null,
      nextTryAt: 0,
      createdAt: now,
      updatedAt: now,
    };
    queue.jobs.push(job);
    saveQueue(queue);
    return job.id;
  }

  // ------------------------------------------- kitchen and bar tickets of THIS terminal
  // New orders and added items are printed once; items removed after printing come out
  // as «BEKOR QILINDI». What was printed is remembered (kitchen-printed.json), so a
  // restart, a reconnect or a repeated event never reprints the same items.
  const PRINTED_FILE = path.join(dataDir, 'kitchen-printed.json');
  const KEEP_PRINTED_MS = 3 * 86_400_000;
  const readPrinted = () => {
    const state = read(PRINTED_FILE);
    return state && typeof state.orders === 'object' && state.orders
      ? state
      : { orders: {} };
  };
  function savePrinted(state) {
    const now = Date.now();
    for (const [id, entry] of Object.entries(state.orders))
      if (!entry || now - Number(entry.at || 0) > KEEP_PRINTED_MS)
        delete state.orders[id];
    writeAtomic(PRINTED_FILE, state);
  }
  // The kitchen keeps its old key (no reprint after the update); the bar has its own.
  const printedKey = (role, orderId) =>
    role === 'extra' ? `x:${orderId}` : orderId;

  /** One order on one printer: prints what it has not printed yet (or nothing). */
  async function printTicket(role, orderId) {
    const config = configOf(role);
    if (!config.auto || !getUrl()) return { print: false, skipped: true };
    const key = printedKey(role, orderId);
    const entry = readPrinted().orders[key];
    const extraOn = configOf('extra').auto;
    const query = new URLSearchParams({
      silent: '1',
      width: String(config.widthMm),
      printed: (entry?.p ?? []).join(','),
      cancelled: (entry?.c ?? []).join(','),
      ...(entry ? { known: '1' } : {}),
      since: config.enabledAt,
      // The kitchen leaves bar items to the additional printer when that one is on.
      dept: role === 'extra' ? 'extra' : extraOn ? 'kitchen-split' : 'kitchen',
    });
    const info = await printServerPage(
      role,
      config,
      `${getUrl()}/oshxona-chek/${orderId}?${query}`,
      '.kitchen-ticket',
      `(() => { const el = document.querySelector('.kitchen-ticket'); return { print: el.dataset.print === '1', fresh: (el.dataset.fresh || '').split(',').filter(Boolean), gone: (el.dataset.gone || '').split(',').filter(Boolean), number: el.dataset.number || '' }; })()`,
      true,
    );
    const latest = readPrinted();
    const current = latest.orders[key] ?? { p: [], c: [] };
    latest.orders[key] = {
      p: [...new Set([...current.p, ...info.fresh])],
      c: [...new Set([...current.c, ...info.gone])],
      at: Date.now(),
    };
    savePrinted(latest);
    if (info.print)
      log(
        `${role} ticket ${info.number}: ${info.fresh.length} new, ${info.gone.length} removed`,
      );
    return info;
  }

  async function runJob(job) {
    if (job.kind === 'ticket') return printTicket(job.role, job.orderId);
    // Receipt pages (bills, paid receipts, reprints, test pages).
    const config = configOf('receipt');
    await printServerPage(
      'receipt',
      config,
      `${getUrl()}${job.pagePath}${job.pagePath.includes('?') ? '&' : '?'}silent=1&width=${config.widthMm}`,
      '.receipt',
      null,
      true,
    );
    return { print: true };
  }

  // Jobs run one after another: two events for one order never print at the same time.
  let chain = Promise.resolve();
  const waiters = new Map();
  let timer = null;
  function schedule(delay = 0) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void drain();
    }, delay);
  }
  function drain() {
    chain = chain.then(async () => {
      for (;;) {
        const now = Date.now();
        const queue = readQueue();
        const job = queue.jobs.find(
          (entry) => entry.status === 'PENDING' && entry.nextTryAt <= now,
        );
        if (!job) break;
        updateJob(job.id, { status: 'PRINTING', attempts: job.attempts + 1 });
        try {
          const info = await runJob(job);
          updateJob(job.id, {
            status: info?.skipped || info?.print === false ? 'SKIPPED' : 'DONE',
            number: info?.number || job.number || null,
            lastError: null,
          });
          for (const waiter of waiters.get(job.id) ?? []) waiter.resolve(info);
        } catch (error) {
          const message = String(error?.message ?? error);
          const attempt = job.attempts + 1;
          // Receipts are printed while the cashier waits: one failure is reported at
          // once and the job stays in the queue for «Qayta urinish».
          const giveUp = job.kind !== 'ticket' || attempt >= MAX_ATTEMPTS;
          updateJob(job.id, {
            status: giveUp ? 'FAILED' : 'PENDING',
            lastError: message,
            nextTryAt: giveUp ? 0 : Date.now() + backoff(attempt),
          });
          log(`${job.role} print failed (${attempt}): ${message}`);
          for (const waiter of waiters.get(job.id) ?? [])
            waiter.reject(new Error(message));
        }
        waiters.delete(job.id);
      }
      const pending = readQueue().jobs.filter(
        (entry) => entry.status === 'PENDING',
      );
      if (pending.length > 0)
        schedule(
          Math.max(
            1000,
            Math.min(...pending.map((entry) => entry.nextTryAt)) - Date.now(),
          ),
        );
    });
    chain = chain.catch((error) =>
      log(`print queue: ${error?.message ?? error}`),
    );
    return chain;
  }
  function waitFor(jobId) {
    return new Promise((resolve, reject) => {
      waiters.set(jobId, [...(waiters.get(jobId) ?? []), { resolve, reject }]);
      schedule(0);
    });
  }

  // After a restart: jobs that were printing when the application stopped are tried again
  // (the printed-items record decides what still has to come out), receipts are not.
  {
    const queue = readQueue();
    let changed = false;
    for (const job of queue.jobs)
      if (job.status === 'PRINTING') {
        job.status = job.kind === 'ticket' ? 'PENDING' : 'FAILED';
        job.lastError =
          job.kind === 'ticket'
            ? null
            : 'Ilova chop etish vaqtida yopilgan. Chek chiqqanini tekshiring, kerak bo‘lsa «Qayta urinish»ni bosing.';
        changed = true;
      }
    if (changed) saveQueue(queue);
    // Give the restaurant server a moment to start.
    if (queue.jobs.some((job) => job.status === 'PENDING')) schedule(20_000);
  }

  // ------------------------------------------------------------------- IPC handlers
  ipcMain.handle('printer:list', async (event) => {
    guard(event);
    const printers = await getWin().webContents.getPrintersAsync();
    return printers.map((p) => ({
      name: p.name,
      label: p.displayName || p.name,
      isDefault: p.isDefault === true,
    }));
  });

  ipcMain.handle('printer:get', (event) => {
    guard(event);
    return configOf('receipt');
  });
  ipcMain.handle('printer:set', (event, value) => {
    guard(event);
    return setConfig('receipt', value);
  });
  ipcMain.handle('printer:kitchen-get', (event) => {
    guard(event);
    return configOf('kitchen');
  });
  ipcMain.handle('printer:kitchen-set', (event, value) => {
    guard(event);
    return setConfig('kitchen', value);
  });
  ipcMain.handle('printer:extra-get', (event) => {
    guard(event);
    return configOf('extra');
  });
  ipcMain.handle('printer:extra-set', (event, value) => {
    guard(event);
    return setConfig('extra', value);
  });

  /** Prints a receipt page of this server silently on the receipt printer. */
  ipcMain.handle('printer:print', async (event, target) => {
    guard(event);
    const pagePath = String(target || '');
    if (
      !/^\/(chek\/[0-9a-f-]{36}|chek-sinov|z-hisobot\/[0-9a-f-]{36})$/.test(
        pagePath,
      )
    )
      throw new Error('Noto‘g‘ri sahifa');
    // A second press while the same receipt is still printing is not a second receipt.
    const busy = readQueue().jobs.find(
      (job) =>
        job.kind === 'receipt' &&
        job.pagePath === pagePath &&
        (job.status === 'PENDING' || job.status === 'PRINTING'),
    );
    if (busy) return { ok: true, duplicate: true };
    const orderId = pagePath.startsWith('/chek/') ? pagePath.slice(6) : null;
    const id = enqueue('receipt', 'receipt', {
      orderId,
      pagePath,
      key: `receipt:${crypto.randomUUID()}`,
    });
    await waitFor(id);
    return { ok: true, jobId: id };
  });

  const testTicket = (role) => async (event) => {
    guard(event);
    const config = configOf(role);
    await printServerPage(
      role,
      config,
      `${getUrl()}/oshxona-chek-sinov?silent=1&width=${config.widthMm}`,
      '.kitchen-ticket',
      null,
      true,
    );
    return { ok: true };
  };
  ipcMain.handle('printer:kitchen-test', testTicket('kitchen'));
  ipcMain.handle('printer:extra-test', testTicket('extra'));

  /** An order changed: the kitchen and bar printers print what is new (when on). */
  ipcMain.handle('printer:kitchen-order', async (event, orderId) => {
    guard(event);
    const id = String(orderId || '');
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('Noto‘g‘ri buyurtma');
    const jobs = [];
    for (const role of ['kitchen', 'extra'])
      if (configOf(role).auto)
        jobs.push(
          enqueue(role, 'ticket', { orderId: id, key: `${role}:${id}` }),
        );
    if (jobs.length === 0) return { printed: false };
    const results = await Promise.allSettled(jobs.map(waitFor));
    const failed = results.find((result) => result.status === 'rejected');
    // A failed ticket stays in the queue and is tried again by itself.
    if (failed) throw failed.reason;
    const done = results.map((result) => result.value);
    return {
      printed: done.some((info) => info?.print),
      number: done.find((info) => info?.number)?.number,
    };
  });

  /** Recent jobs of this computer's printers (newest first). */
  ipcMain.handle('printer:queue', (event) => {
    guard(event);
    return readQueue().jobs.slice().reverse().slice(0, 100).map(publicJob);
  });

  /** «Qayta urinish»: a failed or waiting job is tried again now. */
  ipcMain.handle('printer:retry', async (event, jobId) => {
    guard(event);
    const job = readQueue().jobs.find((entry) => entry.id === String(jobId));
    if (!job) throw new Error('Chop etish vazifasi topilmadi.');
    if (job.status === 'DONE' || job.status === 'SKIPPED')
      throw new Error(
        'Bu chek allaqachon chop etilgan. Yana kerak bo‘lsa, buyurtmadan «Qayta chop etish»ni bosing.',
      );
    updateJob(job.id, {
      status: 'PENDING',
      nextTryAt: 0,
      attempts: job.kind === 'ticket' ? 0 : job.attempts,
    });
    await waitFor(job.id);
    return { ok: true };
  });

  /** Each role's printer as Windows sees it now: found, offline, connection. */
  ipcMain.handle('printer:status', async (event) => {
    guard(event);
    const printers =
      process.platform === 'win32' ? await windowsPrinters() : null;
    const queue = readQueue().jobs;
    return Object.keys(ROLES).map((role) => {
      const config = configOf(role);
      const target = printers
        ? config.deviceName
          ? printers.find((p) => p.Name === config.deviceName)
          : printers.find((p) => p.Default === true)
        : null;
      const connection = target ? connectionOf(target) : null;
      return {
        role,
        label: ROLES[role].label,
        deviceName: config.deviceName,
        resolvedName: target?.Name ?? null,
        widthMm: config.widthMm,
        copies: config.copies,
        auto: config.auto,
        state: !printers
          ? 'UNKNOWN'
          : !target
            ? 'MISSING'
            : target.WorkOffline === true || target.PrinterStatus === 7
              ? 'OFFLINE'
              : 'READY',
        connectionType: connection?.type ?? null,
        address: connection?.address ?? null,
        port: connection?.port ?? null,
        pending: queue.filter(
          (job) =>
            job.role === role &&
            (job.status === 'PENDING' || job.status === 'PRINTING'),
        ).length,
        failed: queue.filter(
          (job) => job.role === role && job.status === 'FAILED',
        ).length,
      };
    });
  });
};
