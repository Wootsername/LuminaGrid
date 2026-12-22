'use strict';

// ============================================================
// LuminaGrid — Exhibit Launchers & Read-Only Inspector Tests
// ============================================================

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { inspectSqlite } = require('../scripts/inspect-exhibit-state.cjs');

const REPO_ROOT = path.resolve(__dirname, '../..');

test('1. inspectSqlite accurately summarizes clean disposable Stage 10 ledger read-only', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-exh-test-'));
  const dbPath = path.join(dir, 'test.sqlite');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE phase60_receipts (seq INTEGER PRIMARY KEY, run_id TEXT, device_id TEXT, sid TEXT, request_id TEXT, outcome TEXT, worker TEXT);
      CREATE TABLE stage10_halts (run_id TEXT, sid TEXT, reason TEXT);
      CREATE TABLE stage10_runs (id TEXT PRIMARY KEY, started INTEGER, stopped INTEGER, emergency INTEGER);
      INSERT INTO stage10_runs VALUES ('run-1', 1000, 2000, 0);
      INSERT INTO phase60_receipts VALUES (1, 'run-1', 'lg22-node001', '1', 'req-1', 'CONFIRMED', 'DONE');
      INSERT INTO phase60_receipts VALUES (2, 'run-1', 'lg22-node002', '2', 'req-2', 'CONFIRMED', 'DONE');
    `);
    db.close();

    const res = inspectSqlite(dbPath, 'run-1');
    assert.equal(res.present, true);
    assert.equal(res.quickCheck, 'ok');
    assert.equal(res.totalReceipts, 2);
    assert.equal(res.confirmedDone, 2);
    assert.equal(res.unresolved, 0);
    assert.equal(res.halts, 0);
    assert.equal(res.openRunsCount, 0);
    assert.equal(res.runReceipts, 2);
    assert.equal(res.perSid['1'].request_id, 'req-1');
    assert.equal(res.perSid['2'].request_id, 'req-2');
    assert.equal(res.perSid['3'], null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('2. inspectSqlite flags unresolved receipts, open runs, and halts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-exh-test-'));
  const dbPath = path.join(dir, 'test-dirty.sqlite');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE phase60_receipts (seq INTEGER PRIMARY KEY, run_id TEXT, device_id TEXT, sid TEXT, request_id TEXT, outcome TEXT, worker TEXT);
      CREATE TABLE stage10_halts (run_id TEXT, sid TEXT, reason TEXT);
      CREATE TABLE stage10_runs (id TEXT PRIMARY KEY, started INTEGER, stopped INTEGER, emergency INTEGER);
      INSERT INTO stage10_runs VALUES ('run-open', 1000, NULL, 1);
      INSERT INTO phase60_receipts VALUES (1, 'run-open', 'lg22-node001', '1', 'req-open', 'CONFIRMED', 'PENDING');
      INSERT INTO stage10_halts VALUES ('run-open', '1', 'worker_unverified');
    `);
    db.close();

    const res = inspectSqlite(dbPath);
    assert.equal(res.unresolved, 1);
    assert.equal(res.openRunsCount, 1);
    assert.equal(res.halts, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3. Exhibit launchers exist and default to full 4-node scope (1,2,3,4) with security gates intact', () => {
  for (const f of ['CHECK_EXHIBIT.cmd', 'START_EXHIBIT.cmd', 'STOP_EXHIBIT.cmd']) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, f)), `Missing ${f}`);
  }
  const startPs1 = fs.readFileSync(path.join(REPO_ROOT, 'docs/deployment/phase60/four-node-runtime/exhibit-start.ps1'), 'utf8');
  assert.match(startPs1, /\[string\]\$Sids\s*=\s*'1,2,3,4'/);
  assert.match(startPs1, /verify-device/);
  assert.match(startPs1, /matchesFrozen/);
  assert.match(startPs1, /smsAuthorized\s*=\s*\$true/);
  assert.doesNotMatch(startPs1, /LuminaGrid-OfflineWatcher/);
});
