'use strict';

// ============================================================
// LuminaGrid — Authenticated Backend Management REST API Server
// ------------------------------------------------------------
// Zero-external-framework Node.js HTTP server using Firebase Admin SDK
// to enforce server-side Firebase ID token verification, RTDB authz
// RBAC, Firebase Auth account lifecycle (create/disable/revoke),
// validated node/maintenance/config operations, authorized server-side
// CSV/PDF/DOCX exports, health/ledger status, and tamper-proof audit logs.
// ============================================================

const http = require('node:http');
const { URL } = require('node:url');
const {
  HttpError,
  applyCors,
  createAuthMiddleware,
  readJsonBody,
  sendJson,
} = require('./services/auth-middleware');
const { createAuditHealthService } = require('./services/audit-health-service');
const { createUserService } = require('./services/user-service');
const { createStreetlightService } = require('./services/streetlight-service');
const { createMaintenanceService } = require('./services/maintenance-service');
const { createAnalyticsService } = require('./services/analytics-service');
const { createConfigService } = require('./services/config-service');

function createApiServer({ auth, db, logDir, dataDir } = {}) {
  const audit = createAuditHealthService({ db, logDir, dataDir });
  const { authenticate, requireRoles } = createAuthMiddleware({ auth, db });
  const users = createUserService({ auth, db, audit });
  const streetlights = createStreetlightService({ db, audit });
  const maintenance = createMaintenanceService({ db, audit });
  const analytics = createAnalyticsService({ db, audit });
  const config = createConfigService({ db, audit });

  const startedAt = Date.now();

  const server = http.createServer(async (req, res) => {
    applyCors(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname.replace(/\/+$/, '') || '/';
    const method = (req.method || 'GET').toUpperCase();

    try {
      // 1. Public liveness probe (no secrets, no DB data)
      if (method === 'GET' && pathname === '/api/v1/health') {
        return sendJson(res, 200, {
          ok: true,
          service: 'luminagrid-backend-api',
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
          timestamp: new Date().toISOString(),
        });
      }

      // All other /api/v1/* endpoints require verified Firebase ID token + active authz entry
      if (!pathname.startsWith('/api/v1/')) {
        throw new HttpError(404, 'not_found', 'Endpoint not found.');
      }

      const actor = await authenticate(req);

      // 2. System status, audit logs, SMS events, config
      if (method === 'GET' && pathname === '/api/v1/system/status') {
        requireRoles(actor, ['super', 'admin']);
        return sendJson(res, 200, await audit.getSystemStatus());
      }
      if (method === 'GET' && pathname === '/api/v1/audit-logs') {
        requireRoles(actor, ['super', 'admin']);
        const limit = reqUrl.searchParams.get('limit');
        return sendJson(res, 200, { items: await audit.listAuditLogs({ limit }) });
      }
      if (method === 'GET' && pathname === '/api/v1/sms-events') {
        requireRoles(actor, ['super', 'admin']);
        const limit = reqUrl.searchParams.get('limit');
        return sendJson(res, 200, { items: await audit.listSmsEvents({ limit }) });
      }
      if (method === 'POST' && pathname === '/api/v1/sms-events') {
        requireRoles(actor, ['super', 'admin']);
        const body = await readJsonBody(req);
        const saved = await audit.recordSmsEvent(body);
        return sendJson(res, 201, { event: saved });
      }
      if (method === 'GET' && pathname === '/api/v1/system/config') {
        return sendJson(res, 200, { config: await config.getConfig() });
      }
      if (method === 'PATCH' && pathname === '/api/v1/system/config') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { config: await config.updateConfig(actor, body) });
      }

      // 3. Users & Firebase Auth Account Lifecycle
      if (method === 'GET' && pathname === '/api/v1/users') {
        return sendJson(res, 200, { users: await users.listUsers(actor) });
      }
      if (method === 'POST' && pathname === '/api/v1/users') {
        const body = await readJsonBody(req);
        return sendJson(res, 201, { user: await users.createUser(actor, body) });
      }
      let m;
      if (method === 'POST' && (m = /^\/api\/v1\/users\/([^/]+)\/deactivate$/.exec(pathname))) {
        return sendJson(res, 200, { user: await users.deactivateUser(actor, decodeURIComponent(m[1])) });
      }
      if (method === 'POST' && (m = /^\/api\/v1\/users\/([^/]+)\/reactivate$/.exec(pathname))) {
        return sendJson(res, 200, { user: await users.reactivateUser(actor, decodeURIComponent(m[1])) });
      }
      if (method === 'PATCH' && (m = /^\/api\/v1\/users\/([^/]+)$/.exec(pathname))) {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { user: await users.updateUserProfile(actor, decodeURIComponent(m[1]), body) });
      }

      // 4. Streetlights Registration, Metadata & Safe Deletion
      if (method === 'GET' && pathname === '/api/v1/streetlights') {
        return sendJson(res, 200, { streetlights: await streetlights.listStreetlights() });
      }
      if (method === 'POST' && pathname === '/api/v1/streetlights') {
        const body = await readJsonBody(req);
        return sendJson(res, 201, { streetlight: await streetlights.registerStreetlight(actor, body) });
      }
      if (method === 'PATCH' && (m = /^\/api\/v1\/streetlights\/([^/]+)$/.exec(pathname))) {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { streetlight: await streetlights.updateStreetlightMetadata(actor, decodeURIComponent(m[1]), body) });
      }
      if (method === 'DELETE' && (m = /^\/api\/v1\/streetlights\/([^/]+)$/.exec(pathname))) {
        return sendJson(res, 200, await streetlights.deleteStreetlight(actor, decodeURIComponent(m[1])));
      }

      // 5. Maintenance & Manual Fault Resolution
      if (method === 'GET' && pathname === '/api/v1/maintenance') {
        return sendJson(res, 200, { records: await maintenance.listMaintenance(actor) });
      }
      if (method === 'POST' && pathname === '/api/v1/maintenance/acknowledge') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await maintenance.acknowledgeFault(actor, body));
      }
      if (method === 'POST' && pathname === '/api/v1/maintenance') {
        const body = await readJsonBody(req);
        return sendJson(res, 201, { record: await maintenance.createMaintenanceRecord(actor, body) });
      }
      if (method === 'PATCH' && (m = /^\/api\/v1\/maintenance\/([^/]+)$/.exec(pathname))) {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { record: await maintenance.updateMaintenanceRecord(actor, decodeURIComponent(m[1]), body) });
      }
      if (method === 'POST' && (m = /^\/api\/v1\/faults\/([^/]+)\/resolve$/.exec(pathname))) {
        return sendJson(res, 200, { fault: await maintenance.resolveManualFault(actor, decodeURIComponent(m[1])) });
      }

      // 6. Energy Analytics & Authorized Server-Side Exports (CSV/PDF/DOCX)
      if (method === 'GET' && pathname === '/api/v1/reports/energy') {
        const report = await analytics.generateReportData(actor, {
          reportType: reqUrl.searchParams.get('reportType') || 'energy_summary',
          timeframe: reqUrl.searchParams.get('timeframe') || 'monthly',
          startDate: reqUrl.searchParams.get('startDate') || reqUrl.searchParams.get('from') || '',
          endDate: reqUrl.searchParams.get('endDate') || reqUrl.searchParams.get('to') || '',
        });
        return sendJson(res, 200, { report });
      }
      if (method === 'GET' && pathname === '/api/v1/reports/export') {
        const exported = await analytics.exportReport(actor, {
          format: reqUrl.searchParams.get('format') || 'csv',
          reportType: reqUrl.searchParams.get('reportType') || 'energy_summary',
          timeframe: reqUrl.searchParams.get('timeframe') || 'monthly',
          startDate: reqUrl.searchParams.get('startDate') || reqUrl.searchParams.get('from') || '',
          endDate: reqUrl.searchParams.get('endDate') || reqUrl.searchParams.get('to') || '',
        });
        res.writeHead(200, {
          'Content-Type': exported.contentType,
          'Content-Disposition': `attachment; filename="${exported.filename}"`,
          'Content-Length': exported.bytes.length,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(exported.bytes);
        return;
      }

      throw new HttpError(404, 'not_found', 'Endpoint not found.');
    } catch (err) {
      if (err instanceof HttpError) {
        audit.appendJsonl('backend-api-access.jsonl', {
          method,
          path: pathname,
          status: err.status,
          code: err.code,
        });
        return sendJson(res, err.status, { error: { code: err.code, message: err.message } });
      }
      audit.appendJsonl('backend-errors.jsonl', {
        method,
        path: pathname,
        error: err && err.message ? err.message : String(err),
      });
      return sendJson(res, 500, { error: { code: 'internal_error', message: 'Internal server error.' } });
    }
  });

  return { server, audit };
}

if (require.main === module) {
  const host = process.env.LUMINAGRID_API_HOST || '127.0.0.1';
  const port = Number(process.env.LUMINAGRID_API_PORT || 8787);
  const { admin, db } = require('./firebase-admin');
  const { server, audit } = createApiServer({ auth: admin.auth(), db });

  server.listen(port, host, () => {
    console.log(JSON.stringify({
      ts: new Date().toISOString(),
      service: 'luminagrid-backend-api',
      listening: `http://${host}:${port}`,
    }));
    audit.publishHeartbeat('api_server', { host, port }).catch(() => {});
  });

  const hb = setInterval(() => {
    audit.publishHeartbeat('api_server', { host, port }).catch(() => {});
  }, 60_000);
  hb.unref();
}

module.exports = { createApiServer };
