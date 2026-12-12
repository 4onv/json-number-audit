import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../json-number-audit.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

function audit(input, ...flags) {
  const directory = mkdtempSync(join(tmpdir(), 'number-audit-'));
  try {
    const file = join(directory, 'input file.json');
    writeFileSync(file, input);
    return run('audit', file, ...flags, '--json');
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

test('NDJSON uses physical line numbers and resets pointers for each record', () => {
  const result = audit('\uFEFF \t\r\n{"left/":9007199254740993}\r\n\n-0', '--ndjson');
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.format, 'ndjson');
  assert.equal(report.records, 2);
  assert.equal(report.synthetic, false);
  assert.deepEqual(report.findings.map(({ line, pointer, reason }) => [line, pointer, reason]), [
    [2, '/left~1', 'rounded'], [4, '', 'negative-zero'],
  ]);
  const empty = audit('\n \t\r\n', '--ndjson');
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(JSON.parse(empty.stdout).records, 0);
});

test('NDJSON caps findings across the entire capture', () => {
  const result = audit('{"id":9007199254740993}\n'.repeat(105), '--ndjson');
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.records, 105);
  assert.equal(report.changed, 105);
  assert.equal(report.omitted, 5);
  assert.equal(report.findings.length, 100);
  assert.equal(report.findings.at(-1).line, 100);
});

test('NDJSON streams files above the JSON size limit and handles split UTF-8', () => {
  // The first byte of the two-byte character sits at the end of a read chunk.
  const prefix = '{"label":"';
  const first = prefix + 'a'.repeat(65536 - prefix.length - 1) + 'é","id":9007199254740993}\n';
  const large = '"' + 'a'.repeat(2_200_000) + '"\n';
  const result = audit(first + large + large, '--ndjson');
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.records, 3);
  assert.equal(report.findings[0].line, 1);
  assert.equal(report.findings[0].pointer, '/id');
});

test('NDJSON gives a sanitized line error and omits partial reports', () => {
  const result = audit('-0\n\n{"private details": }\n', '--ndjson');
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /NDJSON line 3 is not valid JSON/);
  assert.doesNotMatch(result.stderr, /private details/);
});

test('NDJSON bounds each record and rejects bare CR, invalid UTF-8 and later BOMs', () => {
  const max = 4 * 1024 * 1024;
  const valid = audit('"' + 'a'.repeat(max - 2) + '"\r\n', '--ndjson');
  assert.equal(valid.status, 0, valid.stderr);
  for (const [input, message] of [
    ['null\n"' + 'a'.repeat(max) + '"\n', /line 2 exceeds 4 MiB/],
    ['1\r  \n', /line 1 contains a bare carriage return/],
    [Buffer.from([0x31, 0x0a, 0xff]), /line 2 contains invalid UTF-8/],
    ['null\n\uFEFFnull\n', /line 2 is not valid JSON/],
  ]) {
    const result = audit(input, '--ndjson');
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, message);
  }
});

test('NDJSON demo is labeled and renders line numbers in text and JSON', () => {
  const result = run('demo', '--json', '--ndjson');
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.synthetic, true);
  assert.equal(report.records, 2);
  assert.deepEqual(report.findings.map(({ line }) => line), [1, 2]);
  assert.match(run('demo', '--ndjson').stdout, /Line 2 "\/latency"/);
  assert.equal(run('demo', '--ndjson', '--ndjson').status, 2);
});

test('summary counts all changes beyond the detail cap without disclosing fields', () => {
  const result = audit('{"private":1e400,"x":1e-400}\n'.repeat(105) + '\n42', '--ndjson', '--summary');
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout), {format:'ndjson', synthetic:false, changed:210, records:106, affectedRecords:105,
    byReason:{rounded:0, overflow:105, underflow:105, 'negative-zero':0}});
});

test('summary handles one document and clean data', () => {
  assert.equal(JSON.parse(audit('[-0,1e400]', '--summary').stdout).affectedRecords, 1);
  assert.equal(JSON.parse(audit('[]', '--summary').stdout).affectedRecords, 0);
  assert.equal(audit('bad', '--summary').status, 2);
});
