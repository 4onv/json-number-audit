#!/usr/bin/env node

import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_NDJSON_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const MAX_FINDINGS = 100;

const demo = '{"orders":[{"id":9007199254740993,"total":0.1}],' +
  '"measurements":{"large":1e400,"tiny":1e-400,"signed/zero":-0},"equivalent":1.000e+3}';
const ndjsonDemo = Buffer.from('{"id":9007199254740993,"total":0.1}\n{"id":7,"latency":1e-400}\n');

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

function collectFindings(text, report, line) {
  const root = JSON.parse(text, preserveChangedNumbers);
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
      report.changed++;
      if (report.byReason) {
        report.byReason[value.reason]++;
      } else if (report.findings.length < MAX_FINDINGS) {
        const pointer = path.map(part => '/' + part.replaceAll('~', '~0').replaceAll('/', '~1')).join('');
        const finding = { ...preview('pointer', pointer, 512), ...value };
        if (line !== undefined) finding.line = line;
        report.findings.push(finding);
      }
    } else if (value !== null && typeof value === 'object') {
      stack.push(entries(value));
      continue;
    }
    if (key !== null) path.pop();
  }
}

function* readChunks(file, maxBytes) {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('Input must be a regular file.');
    const tooLarge = 'Input exceeds ' + maxBytes / (1024 * 1024) + ' MiB.';
    if (stat.size > maxBytes) throw new Error(tooLarge);
    let total = 0;
    while (true) {
      const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
      const read = readSync(fd, chunk, 0, chunk.length);
      if (read === 0) return;
      total += read;
      if (total > maxBytes) throw new Error(tooLarge);
      yield chunk.subarray(0, read);
    }
  } finally {
    closeSync(fd);
  }
}

function scanNdjson(chunks, report) {
  report.format = 'ndjson';
  report.records = 0;
  // One extra byte allows a CR before the newline at the exact record limit.
  const record = Buffer.allocUnsafe(MAX_BYTES + 1);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let length = 0;
  let line = 1;
  const tooLong = () => new Error('NDJSON line ' + line + ' exceeds 4 MiB.');

  function finishLine(terminated) {
    const size = terminated && record[length - 1] === 13 ? length - 1 : length;
    if (size > MAX_BYTES) throw tooLong();
    let text;
    try {
      text = decoder.decode(record.subarray(0, size));
    } catch {
      throw new Error('NDJSON line ' + line + ' contains invalid UTF-8.');
    }
    if (line === 1) text = text.replace(/^\uFEFF/u, '');
    if (text.includes('\r')) throw new Error('NDJSON line ' + line + ' contains a bare carriage return.');
    if (!/^[ \t]*$/.test(text)) {
      try {
        const before = report.changed;
        collectFindings(text, report, line);
        if (report.byReason && report.changed > before) report.affectedRecords++;
      } catch (error) {
        if (error instanceof SyntaxError) throw new Error('NDJSON line ' + line + ' is not valid JSON.');
        if (error instanceof RangeError) throw new Error('NDJSON line ' + line + ' exceeds the parser depth limit.');
        throw error;
      }
      report.records++;
    }
    length = 0;
    line++;
  }

  for (const chunk of chunks) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      if (length + end - start > record.length) throw tooLong();
      length += chunk.copy(record, length, start, end);
      if (newline !== -1) finishLine(true);
      start = end + 1;
    }
  }
  if (length) finishLine(false);
}

const usage = 'Usage: node json-number-audit.mjs audit FILE [--ndjson] [--summary] [--json]\n' +
  '       node json-number-audit.mjs demo [--ndjson] [--summary] [--json]';

function run(args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log(usage);
    return 0;
  }
  const [command] = args;
  const synthetic = command === 'demo';
  const file = synthetic ? undefined : args[1];
  const flags = args.slice(synthetic ? 1 : 2);
  if ((!synthetic && (command !== 'audit' || !file || ['--json', '--ndjson', '--summary'].includes(file))) ||
      flags.some(flag => flag !== '--json' && flag !== '--ndjson' && flag !== '--summary') || new Set(flags).size !== flags.length) {
    console.error(usage);
    return 2;
  }
  const report = { synthetic, changed: 0, omitted: 0, findings: [] };
  const summary = flags.includes('--summary');
  if (summary) {
    report.byReason = { rounded: 0, overflow: 0, underflow: 0, 'negative-zero': 0 };
    report.affectedRecords = 0;
  }
  if (flags.includes('--ndjson')) {
    scanNdjson(synthetic ? [ndjsonDemo] : readChunks(file, MAX_NDJSON_BYTES), report);
  } else {
    const text = synthetic ? demo :
      new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat([...readChunks(file, MAX_BYTES)]));
    collectFindings(text, report);
    if (summary) {
      report.records = 1;
      report.affectedRecords = Number(report.changed > 0);
    }
  }
  if (summary) {
    delete report.findings;
    delete report.omitted;
  } else report.omitted = report.changed - report.findings.length;
  if (flags.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    if (synthetic) console.log('Synthetic demo');
    console.log(report.changed + ' changed numeric values');
    if (summary) {
      console.log(report.affectedRecords + ' of ' + report.records + ' records affected');
      for (const [reason, count] of Object.entries(report.byReason)) console.log(reason + ': ' + count);
    }
    for (const finding of report.findings ?? []) {
      const pointer = finding.pointer === '' ? '(root)' : JSON.stringify(finding.pointer);
      const location = finding.line === undefined ? pointer : 'Line ' + finding.line + ' ' + pointer;
      console.log(location + (finding.pointerTruncated ? '…' : '') + '  ' + finding.source +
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
