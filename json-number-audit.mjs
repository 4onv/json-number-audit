#!/usr/bin/env node

import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_FINDINGS = 100;

const demo = '{"orders":[{"id":9007199254740993,"total":0.1}],' +
  '"measurements":{"large":1e400,"tiny":1e-400,"signed/zero":-0},"equivalent":1.000e+3}';

class ChangedNumber {
  constructor(reason, source, serialized) {
    this.reason = reason;
    this.serialized = serialized;
    Object.assign(this, preview('source', source, 120));
  }
}

function preview(field, value, maxLength) {
  if (value.length <= maxLength) return { [field]: value };
  const text = value.slice(0, maxLength).replace(/[\uD800-\uDBFF]$/, '');
  return { [field]: text, [field + 'Truncated']: true };
}

function decimalParts(token) {
  const [, sign, integer, fraction = '', exponent = '0'] =
    /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(token);
  const digits = (integer + fraction).replace(/^0+/, '');
  return { sign, digits, fractionLength: fraction.length, exponent };
}

function decimalKey({ sign, digits, fractionLength, exponent }) {
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  const significantDigits = digits.slice(0, end);
  // For a finite nonzero result, the exponent fits comfortably in a Number
  // with the input limit, even if spelled with many leading zeros.
  const power = Number(exponent) - fractionLength + digits.length - significantDigits.length;
  return sign + significantDigits + 'e' + power;
}

function preserveChangedNumbers(_key, value, context) {
  if (typeof value !== 'number') return value;
  const source = context.source;
  const serialized = JSON.stringify(value);
  if (source === serialized) return value;
  if (!Number.isFinite(value)) return new ChangedNumber('overflow', source, serialized);

  const original = decimalParts(source);
  if (value === 0) {
    if (original.digits) return new ChangedNumber('underflow', source, serialized);
    if (Object.is(value, -0)) return new ChangedNumber('negative-zero', source, serialized);
    return value;
  }
  if (decimalKey(original) !== decimalKey(decimalParts(serialized))) {
    return new ChangedNumber('rounded', source, serialized);
  }
  return value;
}

function* entries(value) {
  for (const key of Object.keys(value)) yield [key, value[key]];
}

function audit(text, synthetic) {
  const root = JSON.parse(text, preserveChangedNumbers);
  const findings = [];
  let changed = 0;
  const path = [];
  const stack = [[[null, root]][Symbol.iterator]()];
  while (stack.length) {
    const { value: entry, done } = stack.at(-1).next();
    if (done) {
      stack.pop();
      if (path.length) path.pop();
      continue;
    }
    const [key, value] = entry;
    if (key !== null) path.push(key);
    if (value instanceof ChangedNumber) {
      changed++;
      if (findings.length < MAX_FINDINGS) {
        const pointer = path.map(part => '/' + part.replaceAll('~', '~0').replaceAll('/', '~1')).join('');
        findings.push({ ...preview('pointer', pointer, 512), ...value });
      }
    } else if (value !== null && typeof value === 'object') {
      stack.push(entries(value));
      continue;
    }
    if (key !== null) path.pop();
  }
  return { synthetic, changed, omitted: changed - findings.length, findings };
}

function readJson(file) {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('Input must be a regular file.');
    if (stat.size > MAX_BYTES) throw new Error('Input exceeds 4 MiB.');
    const bytes = Buffer.allocUnsafe(MAX_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(fd, bytes, length, bytes.length - length);
      if (read === 0) break;
      length += read;
    }
    if (length > MAX_BYTES) throw new Error('Input exceeds 4 MiB.');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
  } finally {
    closeSync(fd);
  }
}

const usage = 'Usage: node json-number-audit.mjs audit FILE [--json]\n' +
  '       node json-number-audit.mjs demo [--json]';

function run(args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log(usage);
    return 0;
  }
  const asJson = args.at(-1) === '--json';
  const [command, file, ...extras] = asJson ? args.slice(0, -1) : args;
  const synthetic = command === 'demo';
  if (!(synthetic && file === undefined) && !(command === 'audit' && file && !extras.length)) {
    console.error(usage);
    return 2;
  }
  const report = audit(synthetic ? demo : readJson(file), synthetic);
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    if (synthetic) console.log('Synthetic demo');
    console.log(report.changed + ' changed numeric values');
    for (const finding of report.findings) {
      const pointer = finding.pointer === '' ? '(root)' : JSON.stringify(finding.pointer);
      console.log(pointer + (finding.pointerTruncated ? '…' : '') + '  ' + finding.source +
        (finding.sourceTruncated ? '…' : '') + ' → ' + finding.serialized + '  ' + finding.reason);
    }
    if (report.omitted) console.log(report.omitted + ' further findings omitted.');
  }
  return !synthetic && report.changed ? 1 : 0;
}

try {
  process.exitCode = run(process.argv.slice(2));
} catch (error) {
  // Parse errors can echo fragments of the input file.
  const message = error instanceof SyntaxError ? 'Input is not valid JSON.' : error.message;
  console.error('json-number-audit: ' + message.replace(/[\x00-\x1F\x7F-\x9F]/g, ' '));
  process.exitCode = 2;
}
