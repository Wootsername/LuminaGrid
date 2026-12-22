'use strict';

// In-memory models only. No media paths, production signing keys or server startup.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, sign } = require('node:crypto');
const { createApprovalSource, digest } = require('../../ingestion-phase12/src/approval.cjs');
const { AUDIENCE } = require('../../ingestion-phase7/src/protocol.cjs');

const now = Date.parse('2026-11-18T00:00:00.000Z');
const device = { deviceId: 'test-node1', keyId: 'test-key1', version: '1', reference: 'offline-node1' };
const config = { hostname: 'receipt.phase15.test', audience: AUDIENCE, keyReferences: [device] };

function fixture() {
  const signer = generateKeyPairSync('ed25519');
  const files = new Map([['trust/signer.pem', signer.publicKey.export({ type: 'spki', format: 'pem' })]]);
  function release(generation, snapshot = 'fixture-snapshot', expiresAt = now + 60000) {
    const bytes = Buffer.from(JSON.stringify({
      schema: 1, generation, hostname: config.hostname, audience: config.audience,
      snapshotSha256: digest(snapshot), issuedAt: now - 2000, expiresAt,
      devices: [{ ...device, logicalNode: 'node001', sid: '1', active: false, keySha256: null }],
    }));
    return {
      bytes, signature: sign(null, bytes, signer.privateKey),
      head: { schema: 1, generation, approvalSha256: digest(bytes) },
    };
  }
  function present(packageCopy, head = packageCopy.head) {
    files.set('snapshot/approval.json', packageCopy.bytes);
    files.set('snapshot/approval.sig', packageCopy.signature);
    files.set('authority/current.json', Buffer.from(JSON.stringify(head)));
  }
  function source() {
    return createApprovalSource({
      config, clock: () => now, packageDirectory: 'snapshot',
      headPath: 'authority/current.json', signerPath: 'trust/signer.pem',
      async readFile(path, maximum, signal) {
        signal?.throwIfAborted();
        const file = files.get(path.replaceAll('\\', '/'));
        if (!file || Buffer.byteLength(file) > maximum) throw Error('file_unavailable');
        return Buffer.from(file);
      },
    });
  }
  return { files, release, present, source };
}

// Model the independent check proposed for recovery media. The witnessed latest
// generation/digest comes from custody separate from the candidate media copy.
function witnessedRelease(candidate, witness) {
  return Boolean(witness && candidate.head.generation === witness.generation &&
    candidate.head.approvalSha256 === witness.approvalSha256);
}

test('existing Phase 12 guard validates signed exact bytes and its current pointer', async () => {
  const f = fixture();
  const current = f.release(3);
  f.present(current);
  assert.equal((await f.source().load()).approval.generation, 3);
  assert.equal(witnessedRelease(current, current.head), true);
});

test('media corruption and substituted detached signatures fail closed', async () => {
  const f = fixture();
  const current = f.release(3);
  const extra = Buffer.concat([current.bytes, Buffer.from(' ')]);
  const alteredHead = { ...current.head, approvalSha256: digest(extra) };
  f.present({ ...current, bytes: extra }, alteredHead);
  await assert.rejects(f.source().load(), /approval_rejected/);
  f.present({ ...current, signature: f.release(4).signature });
  await assert.rejects(f.source().load(), /approval_rejected/);
});

test('older signed package fails against the independently advanced head', async () => {
  const f = fixture();
  const old = f.release(3);
  const current = f.release(4);
  f.present(old, current.head);
  await assert.rejects(f.source().load(), /approval_rejected/);
  assert.equal(witnessedRelease(old, current.head), false);
});

test('a fully rolled back coherent copy still needs a separate witness after restart', async () => {
  const f = fixture();
  const old = f.release(3);
  const current = f.release(4);
  f.present(current);
  await f.source().load();
  // A valid old package/head pair is cryptographically coherent. The newer
  // witness is required to establish it is no longer the current release.
  f.present(old);
  assert.equal((await f.source().load()).approval.generation, 3);
  assert.equal(witnessedRelease(old, current.head), false);
  assert.equal(witnessedRelease(old, null), false);
});

test('a different signed package at the same generation cannot replace the witnessed digest', async () => {
  const f = fixture();
  const current = f.release(4);
  const conflicting = f.release(4, 'different-disposable-snapshot');
  assert.equal(witnessedRelease(conflicting, current.head), false);
  f.present(conflicting, current.head);
  await assert.rejects(f.source().load(), /approval_rejected/);
});

test('head removal and expiry refuse approval without using a cached copy', async () => {
  const f = fixture();
  f.present(f.release(4));
  const active = await f.source().load();
  f.files.delete('authority/current.json');
  await assert.rejects(active.assertCurrent(), /approval_not_current/);
  await assert.rejects(f.source().load(), /approval_rejected/);
  f.present(f.release(5, 'expired-disposable-snapshot', now - 1));
  await assert.rejects(f.source().load(), /approval_rejected/);
});
