import assert from "node:assert/strict";
import test from "node:test";

import {
  buildClassicRfcInvocationRequest,
  captureClassicRfcInvocation,
  classifyClassicInvocationMetadataNeeds,
  decodeClassicRfcInvocationResult,
  type ClassicRfcInvocationOptions,
} from "../src/client/classic-invocation.js";
import type { RfcFunctionInterface } from "../src/metadata/rfc-function-interface.js";
import type { RfcStructureDefinition } from "../src/metadata/rfc-structure-definition.js";
import { CpicTag, decodeCpicFieldChainPrefix, type CpicField } from "../src/protocol/cpic.js";

// The expected requests and results match node-rfc 3.3.1 for STFC_CHANGING.
function metadata(
  counter: {
    readonly optional?: boolean;
    readonly defaultValue?: string;
    readonly exid?: string;
    readonly tableName?: string;
  } = {},
): RfcFunctionInterface {
  const base = {
    tableName: "", fieldName: "", exid: "I", position: 1, offset: 0,
    internalLength: 4, decimals: 0, defaultValue: "", parameterText: "",
    optional: false,
  };
  return {
    name: "STFC_CHANGING",
    remoteBasxmlSupported: false,
    remoteCall: "R",
    updateTask: false,
    parameters: [
      { ...base, parameterClass: "C", parameterName: "COUNTER", ...counter },
      { ...base, parameterClass: "E", parameterName: "RESULT" },
      { ...base, parameterClass: "I", parameterName: "START_VALUE" },
    ],
    exceptions: [],
    resumableExceptionRowCount: 0,
  };
}

function int4(value: number): Buffer {
  const result = Buffer.alloc(4);
  result.writeInt32LE(value);
  return result;
}

function call(
  definition: RfcFunctionInterface,
  input: Record<string, unknown>,
  options: ClassicRfcInvocationOptions,
  reply: Readonly<Record<string, number>>,
): { readonly requested: string[]; readonly sent: Record<string, number>; readonly output: unknown } {
  const captured = captureClassicRfcInvocation(definition, input, options);
  const request = buildClassicRfcInvocationRequest(
    definition, captured.input, new Map(), captured.options,
  );
  const { fields } = decodeCpicFieldChainPrefix(
    request.subarray(4), CpicTag.ContextEnd, CpicTag.End,
  );
  const text = (field: CpicField): string => Buffer.from(field.value).toString("utf16le");
  const sent: Record<string, number> = {};
  fields.forEach((field, index) => {
    if (field.tag === CpicTag.ParameterName) {
      sent[text(field)] = Buffer.from(fields[index + 1]!.value).readInt32LE(0);
    }
  });
  const response: CpicField[] = [
    ...Object.entries(reply).flatMap(([name, value]) => [
      { tag: CpicTag.ParameterName, value: Buffer.from(name, "utf16le") },
      { tag: CpicTag.ParameterValue, value: int4(value) },
    ]),
    { tag: CpicTag.End, value: Buffer.alloc(0) },
  ];
  return {
    requested: fields.filter((field) => field.tag === CpicTag.RequestedOutput).map(text),
    sent,
    output: decodeClassicRfcInvocationResult(
      definition, response, new Map(), captured.options,
    ),
  };
}

for (const optional of [false, true]) {
  test(`omitted CHANGING without a default is sent and requested (optional: ${optional})`, () => {
    assert.deepEqual(
      call(metadata({ optional }), { START_VALUE: 3 }, {}, { COUNTER: 1, RESULT: 3 }),
      {
        requested: ["COUNTER", "RESULT"],
        sent: { COUNTER: 0, START_VALUE: 3 },
        output: { COUNTER: 1, RESULT: 3 },
      },
    );
  });
}

test("omitted CHANGING with a default is left out and returned as initial", () => {
  assert.deepEqual(
    call(
      metadata({ optional: true, defaultValue: "7" }),
      { START_VALUE: 3 }, {}, { RESULT: 3 },
    ),
    { requested: ["RESULT"], sent: { START_VALUE: 3 }, output: { COUNTER: 0, RESULT: 3 } },
  );
});

test("notRequested leaves CHANGING out unless a value is supplied", () => {
  const options = { notRequested: new Set(["COUNTER"]) };
  assert.deepEqual(
    call(metadata(), { START_VALUE: 3 }, options, { RESULT: 3 }),
    { requested: ["RESULT"], sent: { START_VALUE: 3 }, output: { COUNTER: 0, RESULT: 3 } },
  );
  for (const counter of [{}, { optional: true, defaultValue: "7" }]) {
    assert.deepEqual(
      call(metadata(counter), { COUNTER: 5, START_VALUE: 3 }, options, { COUNTER: 6, RESULT: 8 }),
      {
        requested: ["COUNTER", "RESULT"],
        sent: { COUNTER: 5, START_VALUE: 3 },
        output: { COUNTER: 6, RESULT: 8 },
      },
    );
  }
});

test("notRequested does not drop a supplied import", () => {
  const options = { notRequested: new Set(["START_VALUE"]) };
  assert.deepEqual(
    call(metadata(), { START_VALUE: 3 }, options, { COUNTER: 1, RESULT: 3 }).sent,
    { COUNTER: 0, START_VALUE: 3 },
  );
});

test("an inactive CHANGING structure keeps its field shape", () => {
  const definition = metadata({
    exid: "u", tableName: "Z_ROW", optional: true, defaultValue: "SPACE",
  });
  const row: RfcStructureDefinition = {
    name: "Z_ROW",
    byteLength: 4,
    fields: [{
      tableName: "Z_ROW", fieldName: "NUMBER", position: 1, offset: 0,
      internalLength: 4, decimals: 0, exid: "I",
    }],
  };
  const needs = classifyClassicInvocationMetadataNeeds(definition, {}, {});
  assert.equal(needs.containerParameters.has("COUNTER"), true);
  assert.equal(needs.optionalRecursive, false);
  assert.deepEqual(
    decodeClassicRfcInvocationResult(definition, [
      { tag: CpicTag.ParameterName, value: Buffer.from("RESULT", "utf16le") },
      { tag: CpicTag.ParameterValue, value: int4(3) },
      { tag: CpicTag.End, value: Buffer.alloc(0) },
    ], new Map([["Z_ROW", row]])),
    { COUNTER: { NUMBER: 0 }, RESULT: 3 },
  );
});
