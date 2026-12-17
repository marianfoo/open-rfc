import assert from "node:assert/strict";
import test from "node:test";

import {
  captureClassicRfcInvocation,
  decodeClassicRfcInvocationResult,
  type ClassicRfcInvocationOptions,
} from "../src/client/classic-invocation.js";
import type { RfcFunctionInterface } from "../src/metadata/rfc-function-interface.js";
import type { RfcStructureDefinition } from "../src/metadata/rfc-structure-definition.js";
import { CpicTag, type CpicField } from "../src/protocol/cpic.js";

function parameter(
  parameterClass: string,
  parameterName: string,
  exid: string,
  internalLength: number,
  extra: { readonly tableName?: string; readonly decimals?: number; readonly optional?: boolean } = {},
) {
  return {
    parameterClass, parameterName, exid, internalLength,
    tableName: "", fieldName: "", position: 1, offset: 0, decimals: 0,
    defaultValue: "", parameterText: "", optional: true, ...extra,
  };
}

const metadata: RfcFunctionInterface = {
  name: "Z_IMPORTS",
  remoteBasxmlSupported: false,
  remoteCall: "R",
  updateTask: false,
  parameters: [
    parameter("E", "RESULT", "I", 4),
    parameter("I", "TEXT", "C", 10),
    parameter("I", "DIGITS", "N", 5),
    parameter("I", "AMOUNT", "P", 5, { decimals: 2 }),
    parameter("I", "RAW", "X", 3),
    parameter("I", "BYTES", "y", 8),
    parameter("I", "LONG", "g", 8),
    parameter("I", "BIG", "8", 8),
    parameter("I", "ROW", "u", 12, { tableName: "Z_ROW", optional: false }),
    parameter("I", "DEEP", "u", 12, { tableName: "Z_DEEP" }),
    parameter("I", "OTHER", "u", 12, { tableName: "Z_OTHER" }),
    parameter("I", "LIST", "h", 8, { tableName: "Z_LIST" }),
  ],
  exceptions: [],
  resumableExceptionRowCount: 0,
};

function field(tableName: string, fieldName: string, exid: string, offset: number, internalLength: number) {
  return { tableName, fieldName, position: offset === 0 ? 1 : 2, offset, internalLength, decimals: 0, exid };
}

const structures = new Map<string, RfcStructureDefinition>([
  ["Z_ROW", {
    name: "Z_ROW",
    byteLength: 12,
    fields: [field("Z_ROW", "NUMBER", "I", 0, 4), field("Z_ROW", "CODE", "C", 4, 8)],
  }],
  ["Z_DEEP", {
    name: "Z_DEEP",
    byteLength: 16,
    fields: [field("Z_DEEP", "NUMBER", "I", 0, 4), field("Z_DEEP", "NOTE", "g", 8, 8)],
  }],
]);

const REPLY: readonly CpicField[] = [
  { tag: CpicTag.ParameterName, value: Buffer.from("RESULT", "utf16le") },
  { tag: CpicTag.ParameterValue, value: Buffer.from([7, 0, 0, 0]) },
  { tag: CpicTag.End, value: Buffer.alloc(0) },
];

function result(
  input: Record<string, unknown>,
  options: ClassicRfcInvocationOptions,
): Record<string, unknown> {
  const captured = captureClassicRfcInvocation(metadata, input, options);
  return decodeClassicRfcInvocationResult(
    metadata, REPLY, structures, captured.options,
  ) as Record<string, unknown>;
}

test("imports are not returned unless asked for", () => {
  assert.deepEqual(result({ TEXT: "a" }, {}), { RESULT: 7 });
});

test("omitted imports are returned with their initial value", () => {
  assert.deepEqual(result({}, { returnImports: true, int8Mode: "number" }), {
    RESULT: 7,
    TEXT: "",
    DIGITS: "00000",
    AMOUNT: "0.00",
    RAW: Buffer.alloc(3),
    BYTES: Buffer.alloc(0),
    LONG: "",
    BIG: 0,
    ROW: { NUMBER: 0, CODE: "" },
    DEEP: {},
    OTHER: {},
    LIST: [],
  });
});

test("supplied imports are returned in their ABAP form", () => {
  const bytes = Buffer.from([1, 2, 3]);
  const output = result({
    TEXT: "ab  ",
    DIGITS: "12",
    AMOUNT: "1.5",
    RAW: Buffer.from([9]),
    BYTES: bytes,
    LONG: "long ",
    BIG: 12,
    ROW: { CODE: "x" },
    DEEP: { NOTE: "note" },
  }, { returnImports: true, int8Mode: "number", bcd: "number" });
  assert.deepEqual(output, {
    RESULT: 7,
    TEXT: "ab",
    DIGITS: "00012",
    AMOUNT: 1.5,
    RAW: Buffer.from([9, 0, 0]),
    BYTES: bytes,
    LONG: "long ",
    BIG: 12,
    ROW: { NUMBER: 0, CODE: "x" },
    DEEP: { NUMBER: 0, NOTE: "note" },
    OTHER: {},
    LIST: [],
  });
  assert.notEqual(output.BYTES, bytes);
});
