import assert from "node:assert/strict";
import test from "node:test";

import {
  ClassicBcdConversionError,
  nodeRfcBcdMode,
  projectClassicBcdOutput,
  projectClassicPackedOutput,
  snapshotClassicBcdMode,
} from "../src/values/classic-bcd.js";
import { decodeClassicStructure } from "../src/values/classic-structure.js";
import { encodeDecimalFloat16 } from "../src/values/decimal-float.js";

test("snapshots the archived node-rfc BCD output modes exactly", () => {
  const converter = (value: string) => ({ decimal: value });

  assert.equal(snapshotClassicBcdMode(undefined), "string");
  assert.equal(snapshotClassicBcdMode("string"), "string");
  assert.equal(snapshotClassicBcdMode("number"), "number");
  assert.equal(snapshotClassicBcdMode(converter), converter);

  for (const invalid of [null, true, "decimal", 1, {}]) {
    assert.throws(
      () => snapshotClassicBcdMode(invalid, "clientOptions.bcd"),
      /clientOptions\.bcd must be "string", "number", or a function/u,
    );
  }
});

test("projects exact BCD text as string, number, or one ordinary function call", () => {
  assert.equal(projectClassicBcdOutput("123.4500", "string", "AMOUNT"), "123.4500");
  assert.equal(projectClassicBcdOutput("123.4500", "number", "AMOUNT"), 123.45);
  assert.equal(
    projectClassicBcdOutput("1E+6144", "number", "AMOUNT"),
    Number.POSITIVE_INFINITY,
  );

  const calls: Array<{ readonly receiver: unknown; readonly value: string }> = [];
  function Decimal(this: unknown, value: string): Readonly<Record<string, string>> {
    calls.push({ receiver: this, value });
    return Object.freeze({ decimal: value });
  }
  assert.deepEqual(
    projectClassicBcdOutput("-0.001", Decimal, "AMOUNT"),
    { decimal: "-0.001" },
  );
  assert.deepEqual(calls, [{ receiver: undefined, value: "-0.001" }]);
});

test("wraps converter exceptions without copying the decimal value into diagnostics", () => {
  const original = new Error("converter rejected input");
  const secretValue = "9876543210.123456789";
  let caught: unknown;
  try {
    projectClassicBcdOutput(
      secretValue,
      () => {
        throw original;
      },
      "RESULT.NESTED_AMOUNT",
    );
  } catch (error) {
    caught = error;
  }

  assert.equal(caught instanceof ClassicBcdConversionError, true);
  assert.equal((caught as ClassicBcdConversionError).cause, original);
  assert.equal((caught as ClassicBcdConversionError).path, "RESULT.NESTED_AMOUNT");
  assert.equal((caught as Error).message.includes(secretValue), false);
});

test("returns a packed zero without decimals as node-rfc does, only on request", () => {
  const converter = (value: string) => `<${value}>`;
  const text = nodeRfcBcdMode("string");
  const converted = nodeRfcBcdMode(converter);

  assert.equal(projectClassicPackedOutput("0", text), "");
  assert.equal(projectClassicPackedOutput("0", converted), "<>");
  assert.equal(projectClassicPackedOutput("0", nodeRfcBcdMode("number")), 0);
  for (const value of ["0.00", "10", "-1"]) {
    assert.equal(projectClassicPackedOutput(value, text), value);
    assert.equal(projectClassicPackedOutput(value, converted), `<${value}>`);
  }
  // DECF16 and DECF34 keep their zero, and so do callers without this mode.
  assert.equal(projectClassicBcdOutput("0", text), "0");
  assert.equal(projectClassicPackedOutput("0", "string"), "0");
  assert.equal(projectClassicPackedOutput("0", converter), "<0>");
});

test("decodes packed and DECF zeros of one structure in their own form", () => {
  const field = { tableName: "Z_NUM", decimals: 0 };
  const definition = {
    name: "Z_NUM",
    byteLength: 16,
    fields: [
      { ...field, fieldName: "P0", position: 1, offset: 0, internalLength: 2, exid: "P" },
      { ...field, fieldName: "P2", position: 2, offset: 2, internalLength: 3, decimals: 2, exid: "P" },
      { ...field, fieldName: "D16", position: 3, offset: 8, internalLength: 8, exid: "a" },
    ],
  };
  const bytes = Buffer.alloc(16);
  bytes.set(Buffer.from("000c00000c", "hex"));
  bytes.set(encodeDecimalFloat16("0"), 8);
  assert.deepEqual(
    decodeClassicStructure(definition, bytes, { bcd: nodeRfcBcdMode("string") }),
    { P0: "", P2: "0.00", D16: "0" },
  );
  assert.deepEqual(
    decodeClassicStructure(definition, bytes),
    { P0: "0", P2: "0.00", D16: "0" },
  );
});
