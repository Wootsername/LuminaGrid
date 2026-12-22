'use strict';

// ============================================================
// LuminaGrid — Safe WAL-Aware SQLite Backup Utility
// ------------------------------------------------------------
// Enforces explicit named arguments (--source, --dest),
// rejects positional/ambiguous/swapped/existing/protected
// targets, opens source read-only, uses SQLite's online
// backup API (WAL-safe), verifies post-backup integrity and
// per-table logical digests, and emits a SHA-256 manifest.
// ============================================================

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync, backup } = require('node:sqlite');

function normalizePath(p) {
  const resolved = path.resolve(p);
  const parent = path.dirname(resolved);
  let realParent = parent;
  try {
    if (fs.existsSync(parent)) realParent = fs.realpathSync(parent);
  } catch { /* keep resolved */ }
  const finalPath = fs.existsSync(resolved) ? fs.realpathSync(resolved) : path.join(realParent, path.basename(resolved));
  return process.platform === 'win32' ? finalPath.toLowerCase() : finalPath;
}

function defaultProtectedProductionPaths() {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return [];
  const base = path.join(localAppData, 'LuminaGrid');
  return [
    path.join(base, 'phase60-four-node', 'four-node.sqlite'),
    path.join(base, 'phase59', 'node1-ledger.sqlite'),
    path.join(base, 'phase22n', 'runtime', 'node1-ledger.sqlite'),
    path.join(base, 'phase60-stage8', 'node2-qualification.sqlite'),
    path.join(base, 'phase60-stage10', 'stage10.sqlite'),
  ].map(p => normalizePath(p));
}

function parseNamedArgs(argv) {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new Error('Missing required named arguments: --source <path> --dest <path>');
  }
  const allowed = new Set(['source', 'dest', 'manifest', 'require-tables']);
  const parsed = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (typeof token !== 'string' || !token.startsWith('--') || token === '--' || token === '-') {
      throw new Error(`Positional or malformed argument rejected: ${JSON.stringify(token)}`);
    }
    const key = token.slice(2);
    if (!allowed.has(key)) {
      throw new Error(`Unsupported argument rejected: --${key}`);
    }
    if (Object.hasOwn(parsed, key)) {
      throw new Error(`Duplicate argument rejected: --${key}`);
    }
    if (i + 1 >= argv.length) {
      throw new Error(`Missing value for --${key}`);
    }
    const value = argv[++i];
    if (!value || value === '-' || value.startsWith('--')) {
      throw new Error(`Invalid value for --${key}: ${JSON.stringify(value)}`);
    }
    parsed[key] = value;
  }
  if (!parsed.source || !parsed.dest) {
    throw new Error('Both --source <path> and --dest <path> are strictly required.');
  }
  return parsed;
}

function sha256File(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex').toUpperCase();
}

function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function inspectDatabaseLogical(db) {
  const integrityCheck = db.prepare('PRAGMA integrity_check').all();
  const quickCheck = db.prepare('PRAGMA quick_check').all();
  const foreignKeyCheck = db.prepare('PRAGMA foreign_key_check').all();
  const schemaObjects = db
    .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
    .all();
  const tables = schemaObjects.filter(o => o.type === 'table').map(o => o.name);
  const tableCounts = {};
  const tableDigests = {};
  for (const t of tables) {
    const cols = db.prepare(`PRAGMA table_info("${t}")`).all().map(c => c.name);
    const orderBy = cols.map(c => `"${c}" ASC`).join(', ');
    const rows = db.prepare(`SELECT * FROM "${t}" ORDER BY ${orderBy}`).all();
    tableCounts[t] = rows.length;
    tableDigests[t] = sha256Text(JSON.stringify({ columns: cols, rows }));
  }
  return {
    integrityOk: integrityCheck.length === 1 && integrityCheck[0].integrity_check === 'ok',
    quickOk: quickCheck.length === 1 && quickCheck[0].quick_check === 'ok',
    foreignKeyViolations: foreignKeyCheck.length,
    tables,
    schemaDigest: sha256Text(JSON.stringify(schemaObjects)),
    tableCounts,
    tableDigests,
  };
}

async function safeSqliteBackup({
  source,
  dest,
  manifestPath = null,
  requireTables = [],
  extraProtectedPaths = [],
} = {}) {
  if (!source || !dest || source === '-' || dest === '-') {
    throw new Error('Explicit non-empty source and destination file paths are required.');
  }

  const resolvedSource = path.resolve(source);
  const resolvedDest = path.resolve(dest);

  // 1. Validate source exists and is a regular file
  if (!fs.existsSync(resolvedSource) || !fs.lstatSync(resolvedSource).isFile()) {
    throw new Error(`Source SQLite file does not exist or is not a regular file: ${resolvedSource}`);
  }

  const normSource = normalizePath(resolvedSource);
  const normDest = normalizePath(resolvedDest);

  // 2. Reject identical source & destination
  if (normSource === normDest) {
    throw new Error(`Source and destination resolve to the same path: ${resolvedSource}`);
  }

  // 3. Reject destinations resolving to protected production ledgers (or their sidecars)
  const protectedSet = new Set([
    ...defaultProtectedProductionPaths(),
    ...extraProtectedPaths.map(p => normalizePath(p)),
  ]);
  for (const prot of protectedSet) {
    if (
      normDest === prot ||
      normDest === `${prot}-wal` ||
      normDest === `${prot}-shm` ||
      normDest === `${prot}-journal`
    ) {
      throw new Error(`Destination resolves to a protected production SQLite path: ${resolvedDest}`);
    }
  }

  // 4. Reject existing destination or pre-existing sidecars at destination
  for (const candidate of [resolvedDest, `${resolvedDest}-wal`, `${resolvedDest}-shm`, `${resolvedDest}-journal`]) {
    if (fs.existsSync(candidate)) {
      throw new Error(`Destination file or SQLite sidecar already exists (refusing overwrite): ${candidate}`);
    }
  }

  // Ensure destination parent directory exists
  const destDir = path.dirname(resolvedDest);
  if (!fs.existsSync(destDir) || !fs.lstatSync(destDir).isDirectory()) {
    throw new Error(`Destination directory does not exist: ${destDir}`);
  }

  // 5. Open source READ-ONLY, validate schema & capture source logical snapshot
  let srcDb;
  let sourceSummary;
  try {
    srcDb = new DatabaseSync(resolvedSource, { readOnly: true });
    sourceSummary = inspectDatabaseLogical(srcDb);
    if (!sourceSummary.integrityOk || !sourceSummary.quickOk) {
      throw new Error('Source database failed SQLite integrity/quick check.');
    }
    if (sourceSummary.tables.length === 0) {
      throw new Error('Source database has zero application tables (empty or uninitialized schema rejected).');
    }
    for (const reqTable of requireTables) {
      if (!sourceSummary.tables.includes(reqTable)) {
        throw new Error(`Source database missing required table: ${reqTable}`);
      }
    }

    // 6. Execute WAL-safe online backup via SQLite backup API
    await backup(srcDb, resolvedDest);
  } catch (err) {
    for (const cleanup of [resolvedDest, `${resolvedDest}-wal`, `${resolvedDest}-shm`, `${resolvedDest}-journal`]) {
      if (fs.existsSync(cleanup)) {
        try { fs.unlinkSync(cleanup); } catch { /* ignore */ }
      }
    }
    throw err;
  } finally {
    if (srcDb) {
      try { srcDb.close(); } catch { /* ignore */ }
    }
  }

  // 7. Validate destination independently (read-only) and verify full logical equivalence
  let dstDb;
  let destSummary;
  try {
    dstDb = new DatabaseSync(resolvedDest, { readOnly: true });
    destSummary = inspectDatabaseLogical(dstDb);
  } finally {
    if (dstDb) {
      try { dstDb.close(); } catch { /* ignore */ }
    }
  }

  if (!destSummary.integrityOk || !destSummary.quickOk || destSummary.foreignKeyViolations !== 0) {
    throw new Error('Backup destination failed post-backup integrity or foreign-key check.');
  }
  if (destSummary.schemaDigest !== sourceSummary.schemaDigest) {
    throw new Error('Backup destination schema digest does not match source.');
  }
  for (const t of sourceSummary.tables) {
    if (
      destSummary.tableCounts[t] !== sourceSummary.tableCounts[t] ||
      destSummary.tableDigests[t] !== sourceSummary.tableDigests[t]
    ) {
      throw new Error(`Backup destination logical mismatch on table "${t}".`);
    }
  }

  const destSha256 = sha256File(resolvedDest);
  const manifest = {
    createdAtUtc: new Date().toISOString(),
    sourcePath: resolvedSource,
    destinationPath: resolvedDest,
    destinationBytes: fs.statSync(resolvedDest).size,
    destinationSha256: destSha256,
    integrityOk: destSummary.integrityOk,
    quickOk: destSummary.quickOk,
    foreignKeyViolations: destSummary.foreignKeyViolations,
    schemaDigest: destSummary.schemaDigest,
    tableCounts: destSummary.tableCounts,
    tableDigests: destSummary.tableDigests,
    verifiedLogicalParity: true,
  };

  const finalManifestPath = manifestPath ? path.resolve(manifestPath) : `${resolvedDest}.manifest.json`;
  if (fs.existsSync(finalManifestPath)) {
    throw new Error(`Manifest path already exists (refusing overwrite): ${finalManifestPath}`);
  }
  fs.writeFileSync(finalManifestPath, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });

  return { manifest, manifestPath: finalManifestPath };
}

if (require.main === module) {
  (async () => {
    const args = parseNamedArgs(process.argv.slice(2));
    const requireTables = args['require-tables']
      ? args['require-tables'].split(',').map(s => s.trim()).filter(Boolean)
      : [];
    const res = await safeSqliteBackup({
      source: args.source,
      dest: args.dest,
      manifestPath: args.manifest || null,
      requireTables,
    });
    console.log(JSON.stringify(res, null, 2));
  })().catch(err => {
    console.error(`[safe-sqlite-backup] ERROR: ${err && err.message ? err.message : err}`);
    process.exit(1);
  });
}

module.exports = {
  parseNamedArgs,
  safeSqliteBackup,
  defaultProtectedProductionPaths,
};
