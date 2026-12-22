'use strict';
// Unit check of desktop/upgrade-backup.cjs (no Electron, no PostgreSQL):
//   node scripts/verify/upgrade-backup-unit.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const upgrade = require('../../desktop/upgrade-backup.cjs');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-upgrade-'));
const data = path.join(root, 'FastFood-Data');
const write = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(data, rel)), { recursive: true });
  fs.writeFileSync(path.join(data, rel), text);
};
try {
  write('pgdata/PG_VERSION', '17\n');
  write('pgdata/base/1/1259', 'x'.repeat(70_000));
  write('pgdata/postmaster.pid', 'live lock');
  write('secrets.enc', 'sealed');
  write('applied-migrations.json', '["a"]');
  write('backups/daily-1.ndjson.gz', 'old backup');
  write('logs/desktop.log', 'log');
  fs.mkdirSync(path.join(data, 'pgdata', 'pg_notify'), { recursive: true });

  const files = upgrade
    .walk(data)
    .map((rel) => rel.replace(/\\/g, '/'))
    .sort();
  assert.deepEqual(files, [
    'applied-migrations.json',
    'pgdata/PG_VERSION',
    'pgdata/base/1/1259',
    'secrets.enc',
  ]);

  const target = path.join(root, 'copy', 'upgrade-1.16.2-to-1.18.0-x');
  const copied = upgrade.copyAndVerify(data, target);
  assert.equal(copied.files, 4);
  assert.ok(fs.existsSync(path.join(target, 'secrets.enc')), 'keys copied');
  assert.ok(
    fs.existsSync(path.join(target, 'pgdata', 'pg_notify')),
    'empty PostgreSQL folders copied',
  );
  assert.ok(
    !fs.existsSync(path.join(target, 'backups')),
    'old backups not nested',
  );
  assert.equal(upgrade.writeManifest(target), 4);
  assert.deepEqual(upgrade.checkManifest(target), []);
  fs.appendFileSync(path.join(target, 'secrets.enc'), '!');
  assert.equal(upgrade.checkManifest(target).length, 1, 'damage detected');

  assert.deepEqual(
    upgrade.lostRows(
      { orders: 5, sessions: 3 },
      { orders: 5, sessions: 0, x: 1 },
    ),
    [],
  );
  assert.deepEqual(upgrade.lostRows({ orders: 5 }, { orders: 4 }), [
    { table: 'orders', before: 5, after: 4 },
  ]);
  assert.deepEqual(upgrade.lostRows({ payments: 2 }, {}), [
    { table: 'payments', before: 2, after: 0 },
  ]);

  // No D: drive (or not Windows): the data folder's own backups folder.
  assert.equal(
    upgrade.chooseRoot(data, 10, { platform: 'linux' }),
    path.join(data, 'backups'),
  );
  assert.equal(
    upgrade.chooseRoot(data, 10, {
      platform: 'win32',
      preferred: path.join(root, 'nope', 'b'),
    }),
    process.platform === 'win32'
      ? path.join(root, 'nope', 'b')
      : path.join(data, 'backups'),
  );

  const pruneRoot = path.join(root, 'prune');
  for (let i = 1; i <= 7; i++)
    fs.mkdirSync(path.join(pruneRoot, `upgrade-${i}`), { recursive: true });
  fs.mkdirSync(path.join(pruneRoot, 'other'));
  assert.equal(upgrade.prune(pruneRoot, 5).length, 2);
  assert.ok(
    fs.existsSync(path.join(pruneRoot, 'other')),
    'foreign folders kept',
  );
  assert.match(
    upgrade.recoveryText(target, data, '1.16.2', '1.18.0'),
    /TIKLASH/,
  );
  const logFile = path.join(root, 'desktop.log');
  fs.writeFileSync(
    logFile,
    '2026-12-01T00:00:00Z [1.15.4] boot\n2026-12-20T00:00:00Z [1.16.2] migrate x\n2026-12-22T00:00:00Z [1.18.0] progress\n',
  );
  assert.equal(upgrade.versionFromLog(logFile, '1.18.0'), '1.16.2');
  assert.equal(upgrade.versionFromLog(logFile), '1.18.0');
  assert.equal(upgrade.compareVersions('1.16.2', '1.18.0'), -1);
  assert.equal(upgrade.compareVersions('1.18.0', '1.18.0'), 0);
  assert.equal(upgrade.compareVersions('1.18.10', '1.18.9'), 1);
  assert.equal(upgrade.compareVersions('oldingi', '1.18.0'), -1);
  assert.equal(
    upgrade.versionFromLog(path.join(root, 'none.log'), '1.18.0'),
    null,
  );
  console.log('upgrade-backup: OK');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
