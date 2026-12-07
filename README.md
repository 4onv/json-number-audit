# JSON Number Audit

Find the fields whose numbers change when JavaScript reads and writes a JSON file. The CLI reports each location as a JSON Pointer, along with the original number, the serialized result, and the reason. Use it on fixtures, API snapshots, and exports before putting them through a JavaScript pipeline.

## Quick start

Download `json-number-audit.mjs` from [the release](https://github.com/4onv/json-number-audit/releases/tag/v0.1.0) or clone this repository. Run it with Node.js 22 or later. It works offline with zero dependencies.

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

| Exit | Meaning |
| --- | --- |
| 0 | Audit found no changes, or the demo ran successfully. |
| 1 | Audit found one or more changed numeric values. |
| 2 | Input, file, runtime, or command error. |

## Scope

The audit compares decimal values on the two sides of a native `JSON.parse` → `JSON.stringify` round trip. Equivalent spellings such as `1.000e+3` and `1000` pass, and an ordinary `0.1` passes when the serialized value stays `0.1`. The tool leaves input files untouched. String values, arithmetic after parsing, and behavior in other languages are outside its scope. Duplicate object keys follow JavaScript’s last-value rule.

Input is a regular UTF-8 JSON file up to 4 MiB. In deeply nested input, the runtime’s JSON reviver can reach its call-stack limit. The report counts every finding and shows the first 100. A truncation flag marks a clipped source token or pointer.

Run the tests with `node --test`. Read the [December 6 research notes](docs/research-2026-12-06.md) for the motivating example and alternatives.

MIT licensed.
