import assert from "node:assert/strict";
import test from "node:test";

import {
  buildClassicRfcInvocationRequest,
  captureClassicRfcInvocation,
  decodeClassicRfcInvocationResult,
} from "../src/client/classic-invocation.js";
import { mergeInOutParameter } from "../src/metadata/in-out-parameter.js";
import {
  RecursiveMetadataError,
  normalizeRecursiveMetadataGraph,
} from "../src/metadata/recursive-metadata.js";
import {
  decodeRfcFunctionInterfaceResult,
  type RfcFunctionInterface,
} from "../src/metadata/rfc-function-interface.js";
import { normalizeRfcMetadataGetFunction } from "../src/metadata/rfc-metadata-get.js";
import { CpicTag, decodeCpicFieldChainPrefix, type CpicField } from "../src/protocol/cpic.js";
import { encodeAbapChar } from "../src/protocol/classic-rfc.js";

const NAME = "Z_IN_OUT";
const utf16 = (value: string): Buffer => Buffer.from(value, "utf16le");

interface Row {
  readonly cls: string;
  readonly name: string;
  readonly table?: string;
  readonly exid?: string;
  readonly length?: number;
  readonly optional?: boolean;
  readonly defaultValue?: string;
}

const PAIR: readonly Row[] = [
  { cls: "E", name: "DIR" },
  { cls: "E", name: "COUNT", exid: "I", length: 4 },
  { cls: "I", name: "DIR" },
  { cls: "I", name: "MASK", optional: true },
];

/** The same rows as RFC_GET_FUNCTION_INTERFACE reports them. */
function interfaceFields(rows: readonly Row[]): CpicField[] {
  const encoded = rows.map((row) => {
    const numbers = Buffer.alloc(16);
    numbers.writeInt32LE(row.length ?? 4, 8);
    return Buffer.concat([
      encodeAbapChar(row.cls, 1),
      encodeAbapChar(row.name, 30),
      encodeAbapChar(row.table ?? "", 30),
      encodeAbapChar("", 30),
      encodeAbapChar(row.exid ?? "C", 1),
      numbers,
      encodeAbapChar(row.defaultValue ?? "", 21),
      encodeAbapChar("", 79),
      encodeAbapChar(row.optional === true ? "X" : "", 1),
    ]);
  });
  const header = (width: number, count: number): Buffer => {
    const value = Buffer.alloc(8);
    value.writeUInt32BE(width, 0);
    value.writeUInt32BE(count, 4);
    return value;
  };
  return [
    ...["REMOTE_BASXML_SUPPORTED", "REMOTE_CALL", "UPDATE_TASK"].flatMap((name) => [
      { tag: CpicTag.ParameterName, value: utf16(name) },
      { tag: CpicTag.ParameterValue, value: encodeAbapChar("", 1) },
    ]),
    { tag: CpicTag.TableName, value: utf16("PARAMS") },
    { tag: CpicTag.TableHeader, value: header(402, rows.length) },
    ...encoded.map((value) => ({ tag: CpicTag.TableCompr, value })),
    { tag: CpicTag.TableName, value: utf16("RESUMABLE_EXCEPTIONS") },
    { tag: CpicTag.TableHeader, value: header(60, 0) },
    { tag: CpicTag.End, value: Buffer.alloc(0) },
  ];
}

/** The same rows as RFC_METADATA_GET reports them. */
function metadataGet(rows: readonly Row[]): Record<string, unknown> {
  return {
    FUNCTIONNAMES: [{
      FUNCTIONNAME: NAME,
      BASXML_SUPPORTED: "",
      UDAT: "20260716",
      UTIME: "010203",
    }],
    DATATYPESCONT: [],
    INDIRECTTYPES: [],
    FUNC_ERRORS: [],
    PARAMETERS: rows.map((row) => ({
      FUNCNAME: NAME,
      PARAMCLASS: row.cls,
      PARAMETER: row.name,
      TABNAME: row.table ?? "",
      FIELDNAME: "",
      EXID: row.exid ?? "C",
      POSITION: 1,
      OFFSET: 0,
      INTLENGTH: (row.exid ?? "C") === "C" ? (row.length ?? 4) * 2 : row.length ?? 4,
      DECIMALS: 0,
      DEFAULT: row.defaultValue ?? "",
      PARAMTEXT: "",
      OPTIONAL: row.optional === true ? "X" : "",
    })),
  };
}

/** RFC_METADATA_GET output without the error table the graph does not take. */
function graphInput(rows: readonly Row[]): Record<string, unknown> {
  const { FUNC_ERRORS: _errors, ...value } = metadataGet(rows);
  return value;
}

function shape(metadata: RfcFunctionInterface): unknown[] {
  return metadata.parameters.map((parameter) => [
    parameter.parameterClass,
    parameter.parameterName,
    parameter.optional,
    parameter.alwaysRequested,
  ]);
}

function requestNames(
  metadata: RfcFunctionInterface,
  input: Record<string, unknown>,
  options: { readonly notRequested?: ReadonlySet<string> } = {},
): { readonly requested: string[]; readonly supplied: string[] } {
  const captured = captureClassicRfcInvocation(metadata, input, options);
  const request = buildClassicRfcInvocationRequest(
    metadata,
    captured.input,
    new Map(),
    captured.options,
  );
  const { fields } = decodeCpicFieldChainPrefix(
    request.subarray(4),
    CpicTag.ContextEnd,
    CpicTag.End,
  );
  const names = (tag: CpicTag): string[] => fields
    .filter((field) => field.tag === tag)
    .map((field) => Buffer.from(field.value).toString("utf16le"));
  return {
    requested: names(CpicTag.RequestedOutput),
    supplied: names(CpicTag.ParameterName),
  };
}

function reply(values: Readonly<Record<string, Buffer>>): CpicField[] {
  return [
    ...Object.entries(values).flatMap(([name, value]) => [
      { tag: CpicTag.ParameterName, value: utf16(name) },
      { tag: CpicTag.ParameterValue, value },
    ]),
    { tag: CpicTag.End, value: Buffer.alloc(0) },
  ];
}

const REPLY = { DIR: encodeAbapChar("out", 4), COUNT: Buffer.from([2, 0, 0, 0]) };

for (const [label, rows] of [
  ["export first", PAIR],
  ["import first", [...PAIR].reverse()],
] as const) {
  test(`both metadata sources merge a same-named import and export (${label})`, () => {
    const classic = decodeRfcFunctionInterfaceResult(NAME, interfaceFields(rows));
    const optimized = normalizeRfcMetadataGetFunction(NAME, metadataGet(rows));
    for (const metadata of [classic, optimized]) {
      assert.equal(metadata.parameters.length, 3);
      assert.deepEqual(
        shape(metadata).filter((entry) => (entry as unknown[])[1] === "DIR"),
        [["C", "DIR", false, true]],
      );
      assert.deepEqual(requestNames(metadata, { DIR: "in" }).supplied, ["DIR"]);
      assert.deepEqual(
        requestNames(metadata, { DIR: "in" }).requested.sort(),
        ["COUNT", "DIR"],
      );
      assert.deepEqual(
        decodeClassicRfcInvocationResult(metadata, reply(REPLY)),
        { DIR: "out", COUNT: 2 },
      );
    }
  });
}

test("an omitted optional import keeps its backend default and still returns the export", () => {
  const metadata = decodeRfcFunctionInterfaceResult(NAME, interfaceFields([
    { cls: "E", name: "COUNT", exid: "I", length: 4 },
    { cls: "I", name: "COUNT", exid: "I", length: 4, optional: true, defaultValue: "1" },
  ]));
  assert.equal(metadata.parameters[0]!.defaultValue, "1");
  assert.deepEqual(requestNames(metadata, {}), { requested: ["COUNT"], supplied: [] });
  assert.deepEqual(
    decodeClassicRfcInvocationResult(metadata, reply({ COUNT: REPLY.COUNT })),
    { COUNT: 2 },
  );
});

test("notRequested suppresses an in/out parameter only when no input is supplied", () => {
  const metadata = decodeRfcFunctionInterfaceResult(NAME, interfaceFields([
    { cls: "E", name: "DIR" },
    { cls: "I", name: "DIR", optional: true },
  ]));
  const notRequested = new Set(["DIR"]);
  assert.deepEqual(
    requestNames(metadata, {}, { notRequested }),
    { requested: [], supplied: [] },
  );
  assert.deepEqual(
    requestNames(metadata, { DIR: "in" }, { notRequested }),
    { requested: ["DIR"], supplied: ["DIR"] },
  );
});

test("a structure pair becomes one changing parameter in the recursive graph", () => {
  const value = graphInput([
    { cls: "E", name: "ATTR", table: "Z_ATTR", exid: "u", length: 8 },
    { cls: "I", name: "ATTR", table: "Z_ATTR", exid: "u", length: 8, optional: true },
    { cls: "I", name: "LAST" },
    { cls: "E", name: "LAST" },
  ]);
  value.DATATYPESCONT = [{
    TYPENAME: "Z_ATTR", FIELDNAME: "A", COMPTYPE: "E", FIELDTYPE: "CHAR4",
    DATATYPE: "CHAR", TABLENGTH: "000004", TABLENGTH_UC: "000008",
    DESCRIPTION: "", DECIMALS: "000000", INTTYPE: "C", OFFSET: "000000",
    OFFSET_UC: "000000", INTLEN: "000004", INTLEN_UC: "000008",
    TIMESTAMP: "20260716010203",
  }];
  const graph = normalizeRecursiveMetadataGraph(value);
  assert.deepEqual(
    graph.parameters.map(({ name, parameterClass, optional }) =>
      [name, parameterClass, optional]),
    [["ATTR", "C", true], ["LAST", "C", false]],
  );
});

test("any other repeated parameter is still refused", () => {
  const refused: readonly (readonly Row[])[] = [
    [{ cls: "I", name: "A" }, { cls: "I", name: "A" }],
    [{ cls: "I", name: "A" }, { cls: "T", name: "A" }],
    [{ cls: "I", name: "A" }, { cls: "E", name: "A", length: 5 }],
    [{ cls: "I", name: "A" }, { cls: "E", name: "A" }, { cls: "E", name: "A" }],
    [{ cls: "I", name: "A" }, { cls: "E", name: "A" }, { cls: "I", name: "A" }],
  ];
  for (const rows of refused) {
    assert.throws(
      () => normalizeRfcMetadataGetFunction(NAME, metadataGet(rows)),
      /duplicate parameter A/u,
    );
    assert.throws(
      () => normalizeRecursiveMetadataGraph(graphInput(rows)),
      (error: unknown) => error instanceof RecursiveMetadataError &&
        error.code === "DUPLICATE_PARAMETER",
    );
  }
  const base = { optional: false, defaultValue: "", exid: "C" };
  assert.equal(
    mergeInOutParameter(
      { ...base, parameterClass: "I" },
      { ...base, parameterClass: "E", exid: "N" },
      ["exid"],
    ),
    undefined,
  );
});
