'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');

const firmware = path.resolve(__dirname, '../../..', 'phase60f/firmware/LuminaGrid_Phase60F_Node2');
let scratch;
let output;
before(() => {
  const source = fs.readFileSync(path.join(firmware, 'LuminaGrid_Phase60F_Node2.ino'), 'utf8');
  const start = source.indexOf('  lg22::ModemStatus writeAndReadHttp(');
  const end = source.indexOf('\n  void closeSession(', start);
  assert.ok(start > 0 && end > start);
  const method = source.slice(start, end).replace(') override {', ') {');
  assert.equal((method.match(/writeAndReadHttp/g) || []).length, 1);
  const fixture = fs.readFileSync(path.join(__dirname, 'http-adapter-fixture.cpp'), 'utf8');
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'stage10-http-adapter-'));
  const native = path.join(scratch, 'adapter.cpp');
  const exe = path.join(scratch, 'adapter.exe');
  fs.writeFileSync(native, fixture.replace('/* FROZEN_HTTP_METHOD */', method));
  const build = path.join(scratch, 'build.cmd');
  fs.writeFileSync(build, [
    '@echo off',
    'call "C:\\Program Files\\Microsoft Visual Studio\\18\\Community\\VC\\Auxiliary\\Build\\vcvars64.bat" >nul',
    'if errorlevel 1 exit /b 1',
    `cl /nologo /EHsc /std:c++17 /W4 /WX /DLUMINAGRID_NODE_SLOT=2 /I"${firmware}" /Fe:"${exe}" "${native}"`,
  ].join('\r\n'), 'ascii');
  const compile = spawnSync(process.env.COMSPEC || 'cmd.exe', ['/d','/c',build], {
    cwd: scratch, encoding: 'utf8', timeout: 60000, windowsHide: true,
  });
  assert.equal(compile.status, 0, compile.stdout + compile.stderr);
  const result = spawnSync(exe, [], { cwd: scratch, encoding: 'utf8', timeout: 5000, windowsHide: true });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  output = result.stdout;
  console.log('Frozen adapter source SHA256 ' + createHash('sha256').update(source).digest('hex'));
});
after(() => {
  if (scratch) {
    assert.equal(path.dirname(fs.realpathSync(scratch)), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(scratch), /^stage10-http-adapter-[a-zA-Z0-9]+$/);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
for (const name of ['delayed_acceptance_success','zero_response_deadline','delayed_acceptance_consumes_shared_budget',
  'incomplete_response','closure_before_response','closure_during_response','rejected_acceptance','partial_write_rejection']) {
  test(name, () => assert.ok(output.includes('PASS ' + name)));
}
