import assert from "node:assert/strict";
import test from "node:test";

import { snapshotRfcClientOptions } from "../src/compat/node-rfc-client.js";
import { decodeClassicRfcInvocationResult } from "../src/client/classic-invocation.js";
import type { RfcFunctionInterface } from "../src/metadata/rfc-function-interface.js";
import { CpicTag, type CpicField } from "../src/protocol/cpic.js";
import {
  decodePackedDecimal,
  encodePackedDecimal,
  rawInvalidPacked,
} from "../src/values/packed-decimal.js";

test("packed decimal: a field of all zero bytes decodes as zero", () => {
  for (let length = 1; length <= 16; length += 1) {
    for (let decimals = 0; decimals <= Math.min(14, 2 * length - 1); decimals += 1) {
      const zero = decodePackedDecimal(Buffer.alloc(length), decimals, "P");
      assert.equal(zero, decimals === 0 ? "0" : `0.${"0".repeat(decimals)}`);
      const canonical = encodePackedDecimal(zero, length, decimals);
      assert.equal(canonical.at(-1), 0x0c, "encoding retains its positive sign");
      assert.equal(decodePackedDecimal(canonical, decimals), zero);
    }
  }
});

test("packed decimal: malformed digits and other invalid signs remain rejected", () => {
  for (const hex of ["00a0", "00f0"]) {
    assert.throws(() => decodePackedDecimal(Buffer.from(hex, "hex"), 0), /non-decimal digit nibble/u);
  }
  for (let sign = 1; sign <= 9; sign += 1) {
    assert.throws(() => decodePackedDecimal(Buffer.of(0, sign), 0), /invalid sign nibble/u);
  }
});

test("packed decimal: a zero sign nibble after a digit is still refused", () => {
  assert.throws(
    () => decodePackedDecimal(Buffer.from("0010", "hex"), 0, "P"),
    /invalid sign nibble 0/u,
  );
});

test("packed decimal: raw text is returned exactly for the bytes decoding refuses", () => {
  for (let value = 0; value <= 0xffff; value += 1) {
    const bytes = Buffer.alloc(2);
    bytes.writeUInt16BE(value);
    let refused = false;
    try {
      decodePackedDecimal(bytes, 0);
    } catch {
      refused = true;
    }
    assert.equal(
      rawInvalidPacked(bytes),
      refused ? `hex:${bytes.toString("hex").toUpperCase()}` : undefined,
    );
  }
});

test("invalidPacked returns invalid packed fields as text in exports, structures, and rows", () => {
  const parameter = {
    fieldName: "", offset: 0, decimals: 0, defaultValue: "",
    parameterText: "", optional: false,
  };
  const metadata: RfcFunctionInterface = {
    name: "Z_PACKED",
    remoteBasxmlSupported: false,
    remoteCall: "R",
    updateTask: false,
    parameters: [
      { ...parameter, parameterClass: "E", parameterName: "VALUE", tableName: "", exid: "P", position: 1, internalLength: 3 },
      { ...parameter, parameterClass: "E", parameterName: "LINE", tableName: "Z_LINE", exid: "u", position: 2, internalLength: 4 },
      { ...parameter, parameterClass: "T", parameterName: "ROWS", tableName: "Z_LINE", exid: "u", position: 3, internalLength: 4 },
    ],
    exceptions: [],
    resumableExceptionRowCount: 0,
  };
  const field = { tableName: "Z_LINE", decimals: 0, exid: "P", internalLength: 2 };
  const structures = new Map([["Z_LINE", {
    name: "Z_LINE",
    byteLength: 4,
    fields: [
      { ...field, fieldName: "BAD", position: 1, offset: 0 },
      { ...field, fieldName: "GOOD", position: 2, offset: 2 },
    ],
  }]]);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(4, 0);
  header.writeUInt32BE(1, 4);
  const line = Buffer.from("0f7a012c", "hex");
  const fields: readonly CpicField[] = [
    { tag: CpicTag.ParameterName, value: Buffer.from("VALUE", "utf16le") },
    { tag: CpicTag.ParameterValue, value: Buffer.from("000120", "hex") },
    { tag: CpicTag.ParameterName, value: Buffer.from("LINE", "utf16le") },
    { tag: CpicTag.ParameterValue, value: line },
    { tag: CpicTag.TableName, value: Buffer.from("ROWS", "utf16le") },
    { tag: CpicTag.TableHeader, value: header },
    { tag: CpicTag.TableContent, value: line },
    { tag: CpicTag.End, value: Buffer.alloc(0) },
  ];
  const decode = (options: object) =>
    decodeClassicRfcInvocationResult(metadata, fields, structures, options);

  // The caller's BCD projection applies to real numbers only.
  assert.deepEqual(decode({ invalidPacked: "raw", bcd: "number" }), {
    VALUE: "hex:000120",
    LINE: { BAD: "hex:0F7A", GOOD: 12 },
    ROWS: [{ BAD: "hex:0F7A", GOOD: 12 }],
  });
  for (const options of [{}, { invalidPacked: "error" }]) {
    assert.throws(() => decode(options), /invalid sign nibble|non-decimal digit nibble/u);
  }
});

test("raw packed decoding still rejects impossible packed lengths", () => {
  assert.throws(() => rawInvalidPacked(Buffer.alloc(17, 0xff)), /packed length/u);
  assert.throws(() => rawInvalidPacked(Buffer.alloc(0)), /packed length/u);
  assert.throws(() => rawInvalidPacked(Buffer.of(0xff), 2), /decimals/u);
});

test("Client accepts invalidPacked only as error or raw", () => {
  assert.equal(snapshotRfcClientOptions({ invalidPacked: "raw" })?.invalidPacked, "raw");
  assert.equal(snapshotRfcClientOptions({})?.invalidPacked, undefined);
  for (const invalidPacked of ["RAW", true, null]) {
    assert.throws(
      () => snapshotRfcClientOptions({ invalidPacked } as never),
      /clientOptions\.invalidPacked must be "error" or "raw"/u,
    );
  }
});
