'use strict';

const ALLOWED_ORIGINS = new Set([
  'https://luminagrid-cf8c4.web.app',
  'https://luminagrid-cf8c4.firebaseapp.com',
  'https://luminagridph.com',
  'https://www.luminagridph.com',
]);

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return true;
  if (process.env.LUMINAGRID_CORS_ORIGIN && origin === process.env.LUMINAGRID_CORS_ORIGIN) return true;
  return false;
}

function applyCors(req, res) {
  const origin = req.headers.origin;
  if (origin && isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
  }
}

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function createAuthMiddleware({ auth, db }) {
  async function authenticate(req) {
    const header = String(req.headers.authorization || '');
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!match) {
      throw new HttpError(401, 'unauthenticated', 'Missing Bearer Firebase ID token.');
    }
    let decoded;
    try {
      decoded = await auth.verifyIdToken(match[1].trim(), true);
    } catch (err) {
      throw new HttpError(401, 'invalid_token', 'Invalid, expired, or revoked Firebase ID token.');
    }
    const uid = decoded && decoded.uid;
    if (!uid) {
      throw new HttpError(401, 'invalid_token', 'Token missing uid claim.');
    }
    const authzSnap = await db.ref(`authz/${uid}`).once('value');
    if (!authzSnap.exists()) {
      throw new HttpError(403, 'not_provisioned', 'Account is not provisioned in LuminaGrid authorization registry.');
    }
    const authz = authzSnap.val() || {};
    if (authz.status !== 'Active') {
      throw new HttpError(403, 'account_deactivated', 'Account is deactivated.');
    }
    if (!['super', 'admin', 'electrician', 'finance'].includes(authz.role)) {
      throw new HttpError(403, 'invalid_role', 'Account has an unsupported role.');
    }
    let verifiedName = decoded.name || null;
    if (authz.user_id) {
      try {
        const userSnap = await db.ref(`user/${authz.user_id}`).once('value');
        if (userSnap.exists()) {
          const u = userSnap.val() || {};
          if (u.status && u.status !== 'Active') {
            throw new HttpError(403, 'account_deactivated', 'Account profile is deactivated.');
          }
          if (u.role && u.role !== authz.role) {
            throw new HttpError(403, 'role_mismatch', 'Account role mismatch between authz and user profile.');
          }
          const fullName = [u.first_name, u.last_name].filter(Boolean).join(' ').trim();
          if (fullName) verifiedName = fullName;
        }
      } catch (err) {
        if (err instanceof HttpError) throw err;
      }
    }
    return {
      uid,
      email: decoded.email || null,
      user_id: String(authz.user_id || ''),
      name: verifiedName || String(authz.user_id || decoded.email || 'Authorized User'),
      role: authz.role,
      status: authz.status,
    };
  }

  function requireRoles(actor, allowedRoles) {
    if (!actor || !allowedRoles.includes(actor.role)) {
      throw new HttpError(403, 'forbidden', `Role '${actor?.role || 'unknown'}' is not authorized for this action.`);
    }
  }

  return { authenticate, requireRoles };
}

function readJsonBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new HttpError(413, 'payload_too_large', 'Request body exceeds allowed size.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new HttpError(400, 'invalid_json', 'JSON object body is required.'));
        }
        resolve(parsed);
      } catch (_) {
        reject(new HttpError(400, 'invalid_json', 'Malformed JSON request body.'));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

function sendJson(res, status, payload) {
  const buf = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(buf);
}

module.exports = {
  HttpError,
  isAllowedOrigin,
  applyCors,
  createAuthMiddleware,
  readJsonBody,
  sendJson,
};
