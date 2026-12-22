'use strict';
const path = require('node:path');
const cp = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { performance } = require('node:perf_hooks');
const worker = path.resolve(__dirname, '../../ingestion-phase7/test/accept-worker.cjs');
const marker = 'PHASE13_ADMISSION ';
const elapsed = start => Math.round((performance.now() - start) * 1000) / 1000;
const safeCode = error => ['ERR_SQLITE_ERROR', 'ERR_SQLITE_BUSY', 'ENOENT', 'EACCES',
  'EPERM', 'EMFILE', 'ENOMEM', 'EAGAIN'].includes(error.code) ? error.code : 'other';
const emit = (output, event) => output.write(marker + JSON.stringify(event) + '\n');

if (process.argv[1] && path.resolve(process.argv[1]) === worker) {
  // Time observable SQLite operations without changing arguments, return
  // values, busy timeout or exception behavior in the real child.
  const original = DatabaseSync.prototype.exec;
  let pragmas = 0;
  DatabaseSync.prototype.exec = function tracedExec(sql) {
    let stage;
    if (sql.startsWith('PRAGMA journal_mode=WAL;')) {
      stage = ++pragmas === 1 ? 'ledger_startup_pragmas' : 'storage_model_startup_pragmas';
      // Separate diagnostic lane only. Same existing 5000 ms busy handler,
      // installed before the first startup PRAGMA. No retry or changed timeout.
      if (process.env.PHASE13_BUSY_FIRST === '1') original.call(this, 'PRAGMA busy_timeout=5000');
    } else if (sql.startsWith('CREATE TABLE IF NOT EXISTS devices')) stage = 'ledger_schema';
    else if (sql === 'BEGIN IMMEDIATE') stage = 'begin_immediate';
    if (!stage) return original.apply(this, arguments);
    const started = performance.now();
    try {
      const result = original.apply(this, arguments);
      emit(process.stderr, { type: 'sql', stage, ms: elapsed(started), ok: true });
      return result;
    } catch (error) {
      emit(process.stderr, { type: 'sql', stage, ms: elapsed(started), ok: false, code: safeCode(error),
        sqliteCode: Number.isInteger(error.errcode) ? error.errcode : null });
      throw error;
    }
  };
  process.on('uncaughtExceptionMonitor', error => {
    const stack = String(error.stack || '');
    const frame = stack.match(/(ledger|helpers|accept-worker)\.cjs:(\d+):\d+/);
    emit(process.stderr, { type: 'uncaught', code: safeCode(error),
      sqliteCode: Number.isInteger(error.errcode) ? error.errcode : null,
      frame: frame ? frame[1] + ':' + frame[2] : 'other' });
  });
} else {
  const original = cp.spawn;
  let sequence = 0;
  cp.spawn = function tracedSpawn(executable, args, options) {
    if (!Array.isArray(args) || !args[0] || path.resolve(args[0]) !== worker) {
      return original.apply(this, arguments);
    }
    const ordinal = ++sequence;
    const started = performance.now();
    const child = original.call(this, executable, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { if (stdout.length < 64) stdout += chunk.toString().slice(0, 64); });
    child.stderr.on('data', chunk => { if (stderr.length < 8192) stderr += chunk.toString().slice(0, 8192); });
    child.once('error', error => emit(process.stdout, { type: 'spawn_error', ordinal, code: safeCode(error) }));
    child.once('exit', (code, signal) => emit(process.stdout, { type: 'exit', ordinal, code, signal,
      ms: elapsed(started), stdoutStatus: /^\d{3}$/.test(stdout) ? Number(stdout) : null }));
    child.once('close', (code, signal) => {
      const events = stderr.split(/\r?\n/).filter(line => line.startsWith(marker))
        .map(line => JSON.parse(line.slice(marker.length)));
      emit(process.stdout, { type: 'close', ordinal, code, signal, ms: elapsed(started),
        stdoutStatus: /^\d{3}$/.test(stdout) ? Number(stdout) : null, events });
    });
    return child;
  };
}
