'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const {
  parseNamedArgs,
  safeSqliteBackup,
} = require('../scripts/safe-sqlite-backup.cjs');

const CLI_PATH = path.resolve(__dirname, '..', 'scripts', 'safe-sqlite-backup.cjs');

function sha256(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex').toUpperCase();
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lg-safe-backup-test-'));
}

function createSampleWalDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE devices (device_id TEXT PRIMARY KEY, sid TEXT NOT NULL);
    CREATE TABLE receipts (seq INTEGER PRIMARY KEY, device_id TEXT NOT NULL REFERENCES devices(device_id), value TEXT NOT NULL);
    INSERT INTO devices VALUES ('lg22-node001', '1'), ('lg22-node002', '2');
    INSERT INTO receipts VALUES (1, 'lg22-node001', 'ok-1'), (2, 'lg22-node002', 'ok-2');
  `);
  return db;
}

test('WAL-safe online backup captures active WAL writes and writes verified manifest', async () => {
  const dir = makeTempDir();
  const srcPath = path.join(dir, 'sample.sqlite');
  const dstPath = path.join(dir, 'sample.backup.sqlite');
  const writerDb = createSampleWalDb(srcPath);
  try {
    // Keep writer open so recent commit lives in WAL
    writerDb.exec("INSERT INTO receipts VALUES (3, 'lg22-node002', 'wal-committed-3')");
    const { manifest, manifestPath } = await safeSqliteBackup({
      source: srcPath,
      dest: dstPath,
      requireTables: ['devices', 'receipts'],
    });
    assert.equal(manifest.integrityOk, true);
    assert.equal(manifest.quickOk, true);
    assert.equal(manifest.foreignKeyViolations, 0);
    assert.equal(manifest.verifiedLogicalParity, true);
    assert.deepEqual(manifest.tableCounts, { devices: 2, receipts: 3 });
    assert.equal(manifest.destinationSha256, sha256(dstPath));
    assert.equal(fs.existsSync(manifestPath), true);

    const check = new DatabaseSync(dstPath, { readOnly: true });
    try {
      const rows = check.prepare('SELECT seq, value FROM receipts ORDER BY seq').all();
      assert.equal(rows.length, 3);
      assert.equal(rows[2].value, 'wal-committed-3');
    } finally {
      check.close();
    }
  } finally {
    writerDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Reproduces original positional "-" stdin mistake and rejects it without altering any DB or creating "-" file', () => {
  const dir = makeTempDir();
  const srcPath = path.join(dir, 'ledger.sqlite');
  const dstPath = path.join(dir, 'out.sqlite');
  const db = createSampleWalDb(srcPath);
  db.close();
  const beforeHash = sha256(srcPath);
  try {
    const res = spawnSync(process.execPath, [CLI_PATH, '-', srcPath, dstPath], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.notEqual(res.status, 0, 'CLI must fail closed on positional "-" argument');
    assert.match(res.stderr, /Positional or malformed argument rejected/i);
    assert.equal(sha256(srcPath), beforeHash, 'Source ledger must remain byte-for-byte unchanged');
    assert.equal(fs.existsSync(path.join(dir, '-')), false, 'Must never create a "-" file');
    assert.equal(fs.existsSync(dstPath), false, 'Must never create destination on rejected call');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Rejects missing, duplicate, unknown, and swapped arguments', () => {
  assert.throws(() => parseNamedArgs([]), /Missing required named arguments/);
  assert.throws(() => parseNamedArgs(['--source', 'a.sqlite']), /strictly required/);
  assert.throws(() => parseNamedArgs(['--source', 'a.sqlite', '--source', 'b.sqlite', '--dest', 'c.sqlite']), /Duplicate/);
  assert.throws(() => parseNamedArgs(['--source', '-', '--dest', 'c.sqlite']), /Invalid value/);
  assert.throws(() => parseNamedArgs(['--source', 'a.sqlite', '--dest', 'c.sqlite', '--unknown', '1']), /Unsupported/);
});

test('Rejects identical source and destination paths', async () => {
  const dir = makeTempDir();
  const srcPath = path.join(dir, 'same.sqlite');
  const db = createSampleWalDb(srcPath);
  db.close();
  const beforeHash = sha256(srcPath);
  try {
    await assert.rejects(
      () => safeSqliteBackup({ source: srcPath, dest: srcPath }),
      /same path/i
    );
    assert.equal(sha256(srcPath), beforeHash);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Rejects destinations resolving to protected production paths or sidecars', async () => {
  const dir = makeTempDir();
  const srcPath = path.join(dir, 'src.sqlite');
  const fakeProd = path.join(dir, 'protected-prod.sqlite');
  const db = createSampleWalDb(srcPath);
  db.close();
  try {
    await assert.rejects(
      () => safeSqliteBackup({ source: srcPath, dest: fakeProd, extraProtectedPaths: [fakeProd] }),
      /protected production SQLite path/i
    );
    await assert.rejects(
      () => safeSqliteBackup({ source: srcPath, dest: `${fakeProd}-wal`, extraProtectedPaths: [fakeProd] }),
      /protected production SQLite path/i
    );
    assert.equal(fs.existsSync(fakeProd), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Rejects pre-existing destination file without overwriting it', async () => {
  const dir = makeTempDir();
  const srcPath = path.join(dir, 'src.sqlite');
  const dstPath = path.join(dir, 'existing.sqlite');
  const db = createSampleWalDb(srcPath);
  db.close();
  fs.writeFileSync(dstPath, 'existing-content-must-not-change');
  const beforeDst = sha256(dstPath);
  try {
    await assert.rejects(
      () => safeSqliteBackup({ source: srcPath, dest: dstPath }),
      /already exists/i
    );
    assert.equal(sha256(dstPath), beforeDst);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Rejects empty 0-table source database and missing required tables', async () => {
  const dir = makeTempDir();
  const emptyPath = path.join(dir, 'empty.sqlite');
  const validPath = path.join(dir, 'valid.sqlite');
  const dst1 = path.join(dir, 'out1.sqlite');
  const dst2 = path.join(dir, 'out2.sqlite');
  const emptyDb = new DatabaseSync(emptyPath);
  emptyDb.close();
  const validDb = createSampleWalDb(validPath);
  validDb.close();
  try {
    await assert.rejects(
      () => safeSqliteBackup({ source: emptyPath, dest: dst1 }),
      /zero application tables/i
    );
    await assert.rejects(
      () => safeSqliteBackup({ source: validPath, dest: dst2, requireTables: ['devices', 'missing_table'] }),
      /missing required table/i
    );
    assert.equal(fs.existsSync(dst1), false);
    assert.equal(fs.existsSync(dst2), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Rejects path aliases (.. traversal, mixed case), directory junctions to protected dirs, and pre-existing hard links', async () => {
  const dir = makeTempDir();
  const sub = path.join(dir, 'sub');
  const protectedDir = path.join(dir, 'protected-dir');
  fs.mkdirSync(sub);
  fs.mkdirSync(protectedDir);
  const srcPath = path.join(dir, 'src.sqlite');
  const db = createSampleWalDb(srcPath);
  db.close();
  const beforeHash = sha256(srcPath);

  const junctionPath = path.join(dir, 'junction-to-protected');
  const protectedTarget = path.join(protectedDir, 'four-node.sqlite');
  const hardLinkDest = path.join(dir, 'hardlink-dest.sqlite');

  try {
    // 1. Relative traversal & mixed-case alias to same source file
    const aliasToSrc = path.join(sub, '..', 'SRC.SQLITE');
    await assert.rejects(
      () => safeSqliteBackup({ source: srcPath, dest: aliasToSrc }),
      /same path/i
    );

    // 2. Directory junction pointing to protected directory
    fs.symlinkSync(protectedDir, junctionPath, 'junction');
    const destViaJunction = path.join(junctionPath, 'four-node.sqlite');
    await assert.rejects(
      () => safeSqliteBackup({ source: srcPath, dest: destViaJunction, extraProtectedPaths: [protectedTarget] }),
      /protected production SQLite path/i
    );

    // 3. Pre-existing hard link to source as destination must be rejected without modifying source
    fs.linkSync(srcPath, hardLinkDest);
    await assert.rejects(
      () => safeSqliteBackup({ source: srcPath, dest: hardLinkDest }),
      /already exists/i
    );

    assert.equal(sha256(srcPath), beforeHash, 'Source database must remain untouched after all alias rejections');
    assert.equal(fs.existsSync(protectedTarget), false, 'Protected target must not be created via junction');
  } finally {
    try { fs.unlinkSync(junctionPath); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

