import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../json-number-audit.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

function audit(input) {
  const directory = mkdtempSync(join(tmpdir(), 'number-audit-'));
  try {
    const file = join(directory, 'input file.json');
    writeFileSync(file, input);
    return run('audit', file, '--json');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('reports exact decimal changes and JSON Pointer escaping in nested arrays', () => {
  const result = audit('{"before":[{"a~/":9007199254740993}],"next":{"x":0.10000000000000001},"after":1e400}');
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    synthetic: false, changed: 3, omitted: 0,
    findings: [
      { pointer: '/before/0/a~0~1', reason: 'rounded', source: '9007199254740993', serialized: '9007199254740992' },
      { pointer: '/next/x', reason: 'rounded', source: '0.10000000000000001', serialized: '0.1' },
      { pointer: '/after', reason: 'overflow', source: '1e400', serialized: 'null' },
    ],
  });
});

test('accepts equivalent decimals, representable wide integers, and unrelated strings', () => {
  const result = audit('[1.000e+3,0.1,9007199254740992,0.000e+5000,0.0000001,1e+000001,5e-324,"1e400",null]');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { synthetic: false, changed: 0, omitted: 0, findings: [] });
});

test('distinguishes underflow from pre-existing negative zero', () => {
  const result = audit('[-1e-400,1e-99999,-0.00E+9,-2e-324,0]');
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).findings.map(({reason, serialized}) => [reason, serialized]), [
    ['underflow', '0'], ['underflow', '0'], ['negative-zero', '0'], ['underflow', '0'],
  ]);
});

test('handles scalar root, an empty key, and ordinary own __proto__ properties', () => {
  const scalar = audit('-0');
  assert.equal(scalar.status, 1);
  assert.equal(JSON.parse(scalar.stdout).findings[0].pointer, '');
  const object = audit('{"":{"__proto__":9007199254740993}}');
  assert.equal(object.status, 1);
  assert.equal(JSON.parse(object.stdout).findings[0].pointer, '//__proto__');
});

test('uses the last occurrence of a duplicate object key', () => {
  assert.equal(audit('{"x":9007199254740993,"x":42}').status, 0);
  assert.equal(audit('{"x":42,"x":9007199254740993}').status, 1);
});

test('bounds previews and findings while retaining the change count', () => {
  const array = Array(101).fill('1e' + '0'.repeat(140) + '400').join(',');
  const key = 'a'.repeat(510) + '😀last';
  const result = audit('{' + JSON.stringify(key) + ':[' + array + ']}');
  assert.equal(result.status, 1, result.stderr);
  const { changed, omitted, findings } = JSON.parse(result.stdout);
  assert.equal(changed, 101);
  assert.equal(omitted, 1);
  assert.equal(findings.length, 100);
  assert.equal(findings[0].pointer, '/' + 'a'.repeat(510));
  assert.equal(findings[0].pointerTruncated, true);
  assert.equal(findings[0].source.length, 120);
  assert.equal(findings[0].sourceTruncated, true);
});

test('rejects invalid JSON, invalid UTF-8, oversized files, and bad arguments', () => {
  const secret = 'private customer note';
  const malformed = audit('{' + secret);
  assert.equal(malformed.status, 2);
  assert.match(malformed.stderr, /not valid JSON/);
  assert.ok(!malformed.stderr.includes(secret));
  assert.equal(audit(Buffer.from([0xff])).status, 2);
  const large = audit(Buffer.alloc(4 * 1024 * 1024 + 1));
  assert.equal(large.status, 2);
  assert.match(large.stderr, /exceeds 4 MiB/);
  assert.equal(run('audit').status, 2);
  assert.equal(run('demo', 'extra').status, 2);
});

test('demo is labeled, succeeds, and shows its four deliberate differences', () => {
  const result = run('demo', '--json');
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.synthetic, true);
  assert.equal(report.changed, 4);
  assert.deepEqual(report.findings.map(({ pointer }) => pointer), [
    '/orders/0/id', '/measurements/large', '/measurements/tiny', '/measurements/signed~1zero',
  ]);
  assert.match(run('demo').stdout, /^Synthetic demo/);
});
