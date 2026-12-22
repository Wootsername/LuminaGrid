'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const { createAtomicWriter, trustedReader, UID } = require('./qualification-firebase.cjs');
const { prepareNodeUpdate } = require('../multi-node-write-guard.cjs');
const { createNodeRegistry } = require('../multi-node-registry.cjs');
const protocol = require('../../../../backend/ingestion-phase7/src/protocol.cjs');
const { QualificationStore } = require('./qualification-store.cjs');
const { createSession } = require('./pilot-runtime-60.cjs');

const load = createRequire(path.resolve(__dirname, '../../../../backend/ingestion-phase7/package.json'));
const project = 'demo-phase60-stage7';
const loopback = '127.0.0.1';

test('deployed RTDB rules snapshot on an isolated emulator enforces SID 2 atomic writes and denial boundaries',
  { timeout: 45_000 }, async () => {
    const rulesFile = process.env.LUMINAGRID_STAGE7_RULES_SNAPSHOT;
    assert.ok(rulesFile, 'A deployed rules snapshot file is required');
    const rules = fs.readFileSync(rulesFile, 'utf8');
    assert.equal(JSON.parse(rules).rules['.write'], false);
    const java = process.env.LUMINAGRID_TEST_JAVA || 'C:/Program Files/Android/openjdk/jdk-21.0.8/bin/java.exe';
    const jar = process.env.LUMINAGRID_TEST_RTDB_JAR || path.join(os.homedir(), '.cache/firebase/emulators/firebase-database-emulator-v4.11.2.jar');
    assert.ok(fs.existsSync(java) && fs.existsSync(jar), 'Local Java and Firebase RTDB emulator are required');
    const probe = net.createServer().listen(0, loopback);
    await once(probe, 'listening');
    const { port } = probe.address();
    await new Promise(resolve => probe.close(resolve));
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-stage7-rules-'));
    const child = spawn(java, ['-jar', jar, '--host', loopback, '--port', String(port), '--single_project_mode', 'Error'], {
      cwd: scratch, env: { SystemRoot: process.env.SystemRoot, TEMP: scratch, TMP: scratch }, windowsHide: true, stdio: 'ignore',
    });
    const exited = once(child, 'exit');
    let environment;
    const address = `http://${loopback}:${port}`;
    const baseUrl = new URL(`/.json?ns=${project}`, address);
    try {
      let listening = false;
      for (let i = 0; i < 100 && !listening; i++) {
        if (child.exitCode !== null) break;
        try { listening = (await fetch(baseUrl, { signal: AbortSignal.timeout(150), redirect: 'error' })).ok; } catch {}
        if (!listening) await delay(80);
      }
      assert.ok(listening, 'Isolated emulator did not become ready');
      const { initializeTestEnvironment } = load('@firebase/rules-unit-testing');
      environment = await initializeTestEnvironment({ projectId: project, database: { host: loopback, port, rules } });
      const timestamp = '2026-11-27T15:19:00.000Z';
      await environment.withSecurityRulesDisabled(async context => {
        await context.database().ref('/').set({
          device_authz: { [UID]: { status: 'Active', node_id: 'node002', streetlight_key: '2' } },
          streetlight: Object.fromEntries([1, 2, 3, 4, 5].map(sid => [sid, { streetlight_id: sid, pole_number: `P-00${sid}`,
            barangay: 'Fixture', latitude: 10, longitude: 123, status: 'Offline', installation_date: '2026-11-01',
            last_seen: '2026-11-27T15:18:00.000Z' }])),
        });
      });
      const { createMockUserToken } = load('@firebase/util');
      const token = createMockUserToken({ sub: UID, user_id: UID }, project);
      async function patch(token, changes, signal) {
        const url = new URL(baseUrl);
        url.searchParams.set('auth', token);
        url.searchParams.set('print', 'silent');
        const res = await fetch(url, { method: 'PATCH', redirect: 'error', signal: signal ?? AbortSignal.timeout(5000),
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(changes) });
        await res.body?.cancel();
        return res.status;
      }
      const sample = sid => ({ streetlight_id: sid, reading_id: 'r_1_abcd', timestamp, voltage: 11.65, current: 1.5,
        power_consumption: 17.48, ambient_light: 1, light_status: 'ON' });
      const denied = status => assert.ok([401, 403].includes(status), `Expected rules denial, received ${status}`);
      const legitimate = prepareNodeUpdate('2', sample(2), null);
      const atomic = createAtomicWriter({ getIdentity: async () => ({ uid: UID, token }),
        update: async (auth, changes, signal) => assert.equal(await patch(auth, changes, signal), 204) });
      for (const sid of [1, 3, 4, 5]) {
        const reading = { [`sensor_reading/${sid}/r_1_abcd`]: sample(sid) };
        const heartbeat = { [`streetlight/${sid}/last_seen`]: timestamp };
        denied(await patch(token, reading));
        denied(await patch(token, heartbeat));
        denied(await patch(token, { ...legitimate, ...heartbeat }));
      }
      for (const field of ['fault_report/f1', 'energy_monthly/2026-11', 'streetlight/2/status', 'backend_state/energy/2']) {
        denied(await patch(token, { [field]: 'forbidden' }));
      }
      denied(await patch(createMockUserToken({ sub: 'unused-fixture-user' }, project), legitimate));
      await environment.withSecurityRulesDisabled(async context => {
        assert.equal((await context.database().ref('sensor_reading/2').get()).val(), null);
        assert.equal((await context.database().ref('streetlight/2/last_seen').get()).val(), '2026-11-27T15:18:00.000Z');
      });
      await atomic.dispatch('2', legitimate, () => {});
      denied(await patch(token, legitimate));
      await environment.withSecurityRulesDisabled(async context => {
        assert.deepEqual((await context.database().ref('sensor_reading/2/r_1_abcd').get()).val(), sample(2));
        assert.equal((await context.database().ref('streetlight/2/last_seen').get()).val(), timestamp);
      });

      await environment.withSecurityRulesDisabled(async context => {
        const db = context.database();
        const history = '2026-10-23T09:18:43.000Z';
        await db.ref().update({
          'fault_report/f569': { fault_id: 'f569', streetlight_id: 2, fault_type: 'Bulb Fault', status: 'Pending', detected_at: history },
          'fault_report/f570': { fault_id: 'f570', streetlight_id: 2, fault_type: 'Node Offline', status: 'Pending', detected_at: history },
          'user/u001': { status: 'Active' }, 'counter/fault': 582, 'counter/notification': 429,
          'system_config': { heartbeat_timeout_minutes: 10, energy_rate_per_kwh: 13.6 },
          'backend_state/energy/2': { last_timestamp: history, last_reading_id: 'r_3_abcd', last_power_w: 0 },
          'backend_state/fault/nodes/2': { phase: 'applied', sequence: 4 },
          'energy_monthly/2026-11': { month: '2026-11', total_kwh: 0.006287, cost: 0.085503,
            nodes: { 1: { streetlight_id: 1, total_kwh: 0.006287, cost: 0.085503 } } },
        });
        let now = Date.parse(timestamp) + 5_000;
        const registry = createNodeRegistry([{ sid: '2', hmacKey: Buffer.alloc(32, 23) }]);
        const node = registry.bySid('2');
        const store = new QualificationStore(path.join(scratch, 'real-sdk-receipts.sqlite'));
        const audit = [];
        try {
          store.provisionNodes(registry);
          const run = store.begin('emulator-sdk', now);
          const session = createSession({ store, registry, run, db, reader: trustedReader(db), writer: atomic,
            clock: () => now, healthyOnly: true, report: event => audit.push(event),
            checkpoint: async (name, value) => { if (name === 'worker-error') audit.push(value.stack); } });
          for (const n of [2, 3]) {
            const row = { ...sample(2), reading_id: `r_${n}_abcd`, timestamp: new Date(now).toISOString() };
            const body = Buffer.from(protocol.canonicalPayload(row));
            const meta = { method: 'POST', path: protocol.PATH, audience: protocol.AUDIENCE, deviceId: node.deviceId,
              version: node.version, keyId: node.keyId, timestamp: row.timestamp, requestId: String(n).repeat(32), nonce: String(n + 2).repeat(32) };
            meta.signature = protocol.mac(node.hmacKey, meta, protocol.sha(body));
            assert.equal((await session.handle(meta, body)).status, 200, JSON.stringify(audit));
            await session.pump();
            if (n === 2) now += 45_000;
          }
          const result = await session.finalize();
          assert.deepEqual([result.qualified, result.unresolved, result.telemetryOperations, result.workerOperations], [2, 0, 2, 7], JSON.stringify(audit));
          assert.deepEqual(result.results[0].fault_proof.resolved, ['f569', 'f570']);
          assert.deepEqual(result.results[1].energy_proof.months['2026-11'], { sid2Kwh: 0.000219, totalKwh: 0.006506 });
          assert.equal((await db.ref('energy_monthly/2026-11/nodes/1/total_kwh').get()).val(), 0.006287);
        } finally { store.close(); registry.zeroSecrets(); }
      });
    } finally {
      await environment?.cleanup();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
      assert.equal(path.dirname(fs.realpathSync(scratch)), fs.realpathSync(os.tmpdir()));
      assert.match(path.basename(scratch), /^lg-stage7-rules-[a-z0-9]+$/i);
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
