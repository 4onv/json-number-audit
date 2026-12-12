# JSON Number Audit

Find the fields whose numbers change when JavaScript reads and writes JSON. The CLI reports each location as a JSON Pointer, along with the original number, the serialized result, and the reason. It also audits line-delimited JSON exports and logs, adding the physical line number to each finding.

## Quick start

Download `json-number-audit.mjs` from [the latest release](https://github.com/4onv/json-number-audit/releases/latest) or clone this repository. Run it with Node.js 22 or later. It works offline with zero dependencies.

```sh
node json-number-audit.mjs demo
node json-number-audit.mjs audit payload.json --json
```

The first command uses synthetic data and prints:

```text
Synthetic demo
4 changed numeric values
"/orders/0/id"  9007199254740993 → 9007199254740992  rounded
"/measurements/large"  1e400 → null  overflow
"/measurements/tiny"  1e-400 → 0  underflow
"/measurements/signed~1zero"  -0 → 0  negative-zero
```

Use `--json` for a report with `synthetic`, `changed`, `omitted`, and `findings`. An empty pointer identifies a root number. The `source` and `serialized` fields are strings so the report itself preserves the numbers it describes.

## Audit JSON Lines

```sh
node json-number-audit.mjs demo --ndjson
node json-number-audit.mjs audit events.jsonl --ndjson --json
```

NDJSON mode reads one UTF-8 JSON value per line. It accepts LF and CRLF, skips blank lines or lines containing only spaces and tabs, and accepts a final record without a newline. A UTF-8 BOM is accepted at the start of the file. The JSON report adds `format: "ndjson"` and a `records` count. Each finding gets a one-based physical `line` and a pointer relative to that record. Malformed records produce a line-specific error and exit code 2. [NDJSON specification](https://github.com/ndjson/ndjson-spec)

| Exit | Meaning |
| --- | --- |
| 0 | Audit found no changes, or the demo ran successfully. |
| 1 | Audit found one or more changed numeric values. |
| 2 | Input, file, runtime, or command error. |

## Scope

The audit compares decimal values on the two sides of a native `JSON.parse` → `JSON.stringify` round trip. Equivalent spellings such as `1.000e+3` and `1000` pass, and an ordinary `0.1` passes when the serialized value stays `0.1`. The tool leaves input files untouched. String values, arithmetic after parsing, and behavior in other languages are outside its scope. Duplicate object keys follow JavaScript’s last-value rule.

Input is a regular UTF-8 file. A single JSON document can be up to 4 MiB. NDJSON can be up to 64 MiB with at most 4 MiB per record, excluding its line ending. The CLI streams NDJSON a record at a time. In deeply nested input, the runtime’s JSON reviver can reach its call-stack limit. The report counts every finding and shows the first 100 across the file. A truncation flag marks a clipped source token or pointer.

Run the tests with `node --test`. Read the [December 6 research notes](docs/research-2026-12-06.md) for the motivating example and alternatives.

MIT licensed.

## Count affected samples without printing readings

Run `node json-number-audit.mjs audit readings.jsonl --ndjson --summary --json` to count affected records and group **all** changes by reason, including those beyond the 100-finding display cap. The summary omits field names, pointers, line locations and values. Several changes in one record count once toward affectedRecords. A single JSON document counts as one record even when its root is an array. Exit codes are unchanged.
