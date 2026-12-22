'use strict';
// Upgrade safety for the FastFood server (no Electron here, so it can be tested alone).
//
// Before a new version touches an existing database, the WHOLE data folder (database,
// sealed keys, settings; not the old backups and logs) is copied while PostgreSQL is
// stopped, every file is compared byte for byte (SHA-256), and the copy is opened by a
// temporary PostgreSQL to prove it can be restored. Only then are migrations applied.
// After migrating, the row counts of every table are compared with the copy's.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Never copied: earlier backups (would nest), logs, transient files.
const SKIP = new Set(['backups', 'logs']);
const skipFile = (name) =>
  name === 'postmaster.pid' || name.endsWith('.tmp') || name === '.pw';

function walk(root, rel = '', out = [], dirs = null) {
  for (const entry of fs.readdirSync(path.join(root, rel), {
    withFileTypes: true,
  })) {
    const child = rel ? path.join(rel, entry.name) : entry.name;
    if (!rel && SKIP.has(entry.name)) continue;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      dirs?.push(child);
      walk(root, child, out, dirs);
    } else if (entry.isFile() && !skipFile(entry.name)) out.push(child);
  }
  return out;
}

/** Every folder (empty ones too: PostgreSQL needs pg_notify, pg_tblspc and others). */
function walkDirs(root) {
  const dirs = [];
  walk(root, '', [], dirs);
  return dirs;
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.allocUnsafe(1 << 20);
  try {
    let read;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0)
      hash.update(buffer.subarray(0, read));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function folderSize(root) {
  return walk(root).reduce(
    (sum, rel) => sum + fs.statSync(path.join(root, rel)).size,
    0,
  );
}

function freeBytes(dir) {
  try {
    const stat = fs.statfsSync(dir);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return 0;
  }
}

/**
 * Where upgrade backups go: D:\FastFood\backups when this computer has a D: drive with
 * room for two copies, otherwise the data folder's own backups folder.
 */
function chooseRoot(dataDir, neededBytes, options = {}) {
  const preferred = options.preferred ?? 'D:\\FastFood\\backups';
  const drive = path.parse(preferred).root;
  const margin = 512 * 1024 * 1024;
  if (
    (options.platform ?? process.platform) === 'win32' &&
    fs.existsSync(drive) &&
    freeBytes(drive) > neededBytes * 2 + margin
  )
    return preferred;
  return path.join(dataDir, 'backups');
}

/** Copies the data folder into `target` and proves every file arrived unchanged. */
function copyAndVerify(dataDir, target) {
  const files = walk(dataDir);
  fs.mkdirSync(target, { recursive: true });
  const dirs = walkDirs(dataDir);
  for (const rel of dirs)
    fs.mkdirSync(path.join(target, rel), { recursive: true });
  const missing = dirs.filter((rel) => !fs.existsSync(path.join(target, rel)));
  if (missing.length)
    throw new Error(`Zaxira nusxada papka yo‘q: ${missing[0]}`);
  let bytes = 0;
  const manifest = [];
  for (const rel of files) {
    const from = path.join(dataDir, rel);
    const to = path.join(target, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    const before = sha256File(from);
    const after = sha256File(to);
    if (before !== after) throw new Error(`Zaxira nusxa mos kelmadi: ${rel}`);
    const size = fs.statSync(to).size;
    bytes += size;
    manifest.push(`${after}  ${rel.replace(/\\/g, '/')}  ${size}`);
  }
  return { files: files.length, bytes, manifest };
}

/** Rewrites SHA256SUMS.txt from the folder as it is now (after the restore test). */
function writeManifest(target) {
  const lines = [];
  for (const rel of walk(target)) {
    if (
      rel === 'SHA256SUMS.txt' ||
      rel === 'TIKLASH.txt' ||
      rel === 'verify.json'
    )
      continue;
    const file = path.join(target, rel);
    lines.push(
      `${sha256File(file)}  ${rel.replace(/\\/g, '/')}  ${fs.statSync(file).size}`,
    );
  }
  fs.writeFileSync(
    path.join(target, 'SHA256SUMS.txt'),
    `${lines.join('\n')}\n`,
  );
  return lines.length;
}

/** Checks a folder against its SHA256SUMS.txt; returns the problems (empty = good). */
function checkManifest(target) {
  const problems = [];
  const text = fs.readFileSync(path.join(target, 'SHA256SUMS.txt'), 'utf8');
  for (const line of text.split('\n').filter(Boolean)) {
    const [hash, rel] = line.split('  ');
    const file = path.join(target, rel);
    if (!fs.existsSync(file)) problems.push(`yo‘q: ${rel}`);
    else if (sha256File(file) !== hash) problems.push(`o‘zgargan: ${rel}`);
  }
  return problems;
}

/** Row counts of every table (public schema) of an open pg client. */
async function tableCounts(client) {
  const tables = (
    await client.query(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1",
    )
  ).rows.map((row) => row.name);
  const counts = {};
  for (const name of tables) {
    const result = await client.query(
      `SELECT count(*)::bigint AS n FROM "${name.replace(/"/g, '""')}"`,
    );
    counts[name] = Number(result.rows[0].n);
  }
  return counts;
}

/**
 * Tables whose rows went missing after migrating (a migration must only add).
 * Sessions may end by themselves, so they are not compared.
 */
function lostRows(before, after) {
  const ignore = new Set(['sessions', '_prisma_migrations']);
  const lost = [];
  for (const [table, count] of Object.entries(before)) {
    if (ignore.has(table)) continue;
    const now = after[table];
    if (now === undefined || now < count)
      lost.push({ table, before: count, after: now ?? 0 });
  }
  return lost;
}

/** Keeps the newest `keep` upgrade copies in `root` (only folders this module made). */
function prune(root, keep = 5) {
  if (!fs.existsSync(root)) return [];
  const all = fs
    .readdirSync(root)
    .filter((name) => name.startsWith('upgrade-'))
    .sort();
  const removed = all.slice(0, Math.max(0, all.length - keep));
  for (const old of removed)
    fs.rmSync(path.join(root, old), { recursive: true, force: true });
  return removed;
}

const recoveryText = (target, dataDir, from, to) =>
  [
    'FASTFOOD — YANGILASHDAN OLDINGI ZAXIRA NUSXA',
    '',
    `Yaratilgan: ${new Date().toISOString()}`,
    `Avvalgi versiya: ${from}`,
    `Yangi versiya: ${to}`,
    `Ma’lumotlar papkasi: ${dataDir}`,
    `Shu nusxa: ${target}`,
    '',
    'Bu nusxa yangilashdan oldin, server to‘xtatilgan holatda olingan va har bir fayli',
    'SHA-256 bilan tekshirilgan (SHA256SUMS.txt). verify.json — jadvallardagi yozuvlar soni.',
    '',
    'YANGILASH MUVAFFAQIYATSIZ BO‘LSA (TIKLASH):',
    '1. FastFood Server’ni to‘liq yoping (tray → «Chiqish»).',
    '2. Shu papkadagi skriptni PowerShell’da bajaring:',
    `   powershell -ExecutionPolicy Bypass -File "${path.join(target, 'tiklash-yangilashdan-oldin.ps1')}" -Backup "${target}"`,
    '   (skript nusxani tekshiradi, joriy papkani .failed-<vaqt> nomi bilan saqlab qo‘yadi,',
    '   hech narsani o‘chirmaydi).',
    `3. Avvalgi versiya (${from}) o‘rnatuvchisini ishga tushiring`,
    '   (masalan FastFood-Server-Setup-1.16.2.exe) va FastFood Server’ni oching.',
    '',
  ].join('\r\n');

/** -1, 0 or 1 for dotted versions ("1.16.2" < "1.18.0"); anything else counts as 0.0.0. */
function compareVersions(a, b) {
  const parts = (v) =>
    /^\d+(\.\d+)*$/.test(String(v)) ? String(v).split('.').map(Number) : [0];
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * The version that last ran on this data folder. Versions before 1.18.0 wrote no
 * last-version.json, but every line of logs/desktop.log carries "[x.y.z]". With
 * `current`, the last version other than it; without, simply the last one.
 */
function versionFromLog(logFile, current) {
  try {
    const size = fs.statSync(logFile).size;
    const length = Math.min(size, 512 * 1024);
    const buffer = Buffer.alloc(length);
    const fd = fs.openSync(logFile, 'r');
    try {
      fs.readSync(fd, buffer, 0, length, size - length);
    } finally {
      fs.closeSync(fd);
    }
    const found = [...buffer.toString('utf8').matchAll(/\[(\d+\.\d+\.\d+)\]/g)]
      .map((match) => match[1])
      .filter((version) => version !== current);
    return found.length ? found[found.length - 1] : null;
  } catch {
    return null;
  }
}

module.exports = {
  walk,
  walkDirs,
  sha256File,
  folderSize,
  freeBytes,
  chooseRoot,
  copyAndVerify,
  writeManifest,
  checkManifest,
  tableCounts,
  lostRows,
  prune,
  recoveryText,
  versionFromLog,
  compareVersions,
};
