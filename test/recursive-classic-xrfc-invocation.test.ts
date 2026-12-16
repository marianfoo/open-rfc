import assert from "node:assert/strict";
import test from "node:test";

import {
  buildClassicRfcInvocationRequest,
  decodeClassicRfcInvocationResult,
} from "../src/client/classic-invocation.js";
import type { RfcStructureDefinition } from
  "../src/metadata/rfc-structure-definition.js";
import type { RfcFunctionInterface } from
  "../src/metadata/rfc-function-interface.js";
import {
  normalizeRecursiveMetadataGraph,
  type RecursiveMetadataGraph,
} from "../src/metadata/recursive-metadata.js";
import {
  CpicTag,
  decodeCpicFieldChainPrefix,
  type CpicField,
} from "../src/protocol/cpic.js";

const FUNCTION_NAME = "Z_NESTED_XRFC";

const METADATA: RfcFunctionInterface = Object.freeze({
  name: FUNCTION_NAME,
  remoteBasxmlSupported: true,
  remoteCall: "R",
  updateTask: false,
  parameters: Object.freeze([
    Object.freeze({
      parameterClass: "I",
      parameterName: "INPUT",
      tableName: "Z_ROOT",
      fieldName: "",
      exid: "v",
      position: 1,
      offset: 0,
      internalLength: 16,
      decimals: 0,
      defaultValue: "",
      parameterText: "",
      optional: false,
    }),
    Object.freeze({
      parameterClass: "E",
      parameterName: "OUTPUT",
      tableName: "Z_ROOT",
      fieldName: "",
      exid: "v",
      position: 2,
      offset: 0,
      internalLength: 16,
      decimals: 0,
      defaultValue: "",
      parameterText: "",
      optional: false,
    }),
  ]),
  exceptions: Object.freeze([]),
  resumableExceptionRowCount: 0,
});

function typeRow(options: {
  readonly typeName: string;
  readonly fieldName: string;
  readonly fieldType: string;
  readonly internalType: string;
  readonly componentType?: string;
  readonly dataType?: string;
  readonly total?: number;
  readonly offset?: number;
  readonly length?: number;
}): Record<string, unknown> {
  return {
    TYPENAME: options.typeName,
    FIELDNAME: options.fieldName,
    COMPTYPE: options.componentType ?? "E",
    FIELDTYPE: options.fieldType,
    DATATYPE: options.dataType ?? "CHAR",
    TABLENGTH: options.total ?? 8,
    TABLENGTH_UC: options.total ?? 8,
    DESCRIPTION: "",
    DECIMALS: 0,
    INTTYPE: options.internalType,
    OFFSET: options.offset ?? 0,
    OFFSET_UC: options.offset ?? 0,
    INTLEN: options.length ?? 8,
    INTLEN_UC: options.length ?? 8,
    TIMESTAMP: "20260716123456",
  };
}

function graph(
  functionName = FUNCTION_NAME,
  includeTablesParameter = false,
): RecursiveMetadataGraph {
  const parameter = (
    name: string,
    parameterClass: "I" | "E" | "T",
    position: number,
    tableName = "Z_ROOT",
    internalType = "v",
  ) => ({
    FUNCNAME: functionName,
    PARAMCLASS: parameterClass,
    PARAMETER: name,
    TABNAME: tableName,
    FIELDNAME: "",
    EXID: internalType,
    POSITION: position,
    OFFSET: 0,
    INTLENGTH: 16,
    DECIMALS: 0,
    DEFAULT: "",
    PARAMTEXT: "",
    OPTIONAL: "",
  });
  return normalizeRecursiveMetadataGraph({
    FUNCTIONNAMES: [{
      FUNCTIONNAME: functionName,
      BASXML_SUPPORTED: "X",
      UDAT: "20260716",
      UTIME: "123456",
    }],
    DATATYPESCONT: [
      typeRow({
        typeName: "Z_ROOT",
        fieldName: "HEAD",
        fieldType: "Z_HEAD",
        internalType: "u",
        componentType: "S",
        dataType: "STRU",
        total: 16,
        length: 8,
      }),
      typeRow({
        typeName: "Z_ROOT",
        fieldName: "ROWS",
        fieldType: "Z_ROWS",
        internalType: "h",
        componentType: "T",
        dataType: "TTYP",
        total: 16,
        offset: 8,
        length: 8,
      }),
      typeRow({
        typeName: "Z_HEAD",
        fieldName: "TEXT",
        fieldType: "STRING",
        internalType: "g",
        dataType: "STRG",
      }),
      typeRow({
        typeName: "Z_ROWS",
        fieldName: "",
        fieldType: "Z_ROW",
        internalType: "v",
        componentType: "S",
        dataType: "STRU",
        total: 12,
        length: 12,
      }),
      typeRow({
        typeName: "Z_ROW",
        fieldName: "NUMBER",
        fieldType: "INT4",
        internalType: "I",
        dataType: "INT4",
        total: 12,
        length: 4,
      }),
      typeRow({
        typeName: "Z_ROW",
        fieldName: "RAW",
        fieldType: "XSTRING",
        internalType: "y",
        dataType: "RSTR",
        total: 12,
        offset: 4,
        length: 8,
      }),
    ],
    INDIRECTTYPES: [],
    PARAMETERS: [
      parameter("INPUT", "I", 1),
      parameter("OUTPUT", "E", 2),
      ...(includeTablesParameter
        ? [parameter("TABLE", "T", 3, "Z_ROWS", "h")]
        : []),
    ],
  });
}

const INPUT = Object.freeze({
  HEAD: Object.freeze({ TEXT: "nested" }),
  ROWS: Object.freeze([
    Object.freeze({ NUMBER: 3, RAW: Buffer.from("cafe", "hex") }),
  ]),
});

function requestXrfcData(recursive: RecursiveMetadataGraph): string {
  const request = buildClassicRfcInvocationRequest(
    METADATA,
    { INPUT },
    new Map(),
    {},
    recursive,
  );
  const fields = decodeCpicFieldChainPrefix(
    request.subarray(4),
    CpicTag.ContextEnd,
    CpicTag.End,
  ).fields;
  assert.deepEqual(
    fields
      .filter(({ tag }) => tag === CpicTag.RequestedOutput)
      .map(({ value }) => Buffer.from(value).toString("utf16le")),
    ["OUTPUT"],
  );
  return Buffer.concat(
    fields
      .filter(({ tag }) => tag === CpicTag.XRfcData)
      .map(({ value }) => Buffer.from(value)),
  ).toString("utf8");
}

test("integrates a recursive structure into the classic invocation xRFC envelope", () => {
  assert.equal(
    requestXrfcData(graph()),
    "<INPUT><HEAD><TEXT>nested</TEXT></HEAD><ROWS><item><NUMBER>3</NUMBER>" +
      "<RAW>yv4=</RAW></item></ROWS></INPUT>",
  );
});

test("indexes recursive parameter names once per invocation dispatch", () => {
  const source = graph();
  let parameterNameReads = 0;
  const countedParameters = source.parameters.map((parameter) => {
    const { name, ...properties } = parameter;
    const counted = { ...properties } as Record<string, unknown>;
    Object.defineProperty(counted, "name", {
      enumerable: true,
      configurable: false,
      get() {
        parameterNameReads += 1;
        return name;
      },
    });
    return Object.freeze(counted);
  });
  const countedGraph = Object.freeze({
    ...source,
    parameters: Object.freeze(countedParameters),
  }) as unknown as RecursiveMetadataGraph;

  assert.equal(
    requestXrfcData(countedGraph),
    "<INPUT><HEAD><TEXT>nested</TEXT></HEAD><ROWS><item><NUMBER>3</NUMBER>" +
      "<RAW>yv4=</RAW></item></ROWS></INPUT>",
  );
  assert.equal(parameterNameReads, source.parameters.length);
});

test("rejects duplicate recursive names before dispatch, including inactive extras", () => {
  const source = graph();
  const unrelated = Object.freeze({
    ...source.parameters[0]!,
    name: "UNRELATED",
  });
  const duplicateGraph = Object.freeze({
    ...source,
    parameters: Object.freeze([
      ...source.parameters,
      unrelated,
      Object.freeze({ ...unrelated }),
    ]),
  }) as RecursiveMetadataGraph;

  assert.throws(
    () => requestXrfcData(duplicateGraph),
    /UNRELATED has duplicate recursive metadata/u,
  );
});

test("rejects proxied, accessor-backed, and sparse parameter inventories", () => {
  const source = graph();
  const proxied = new Proxy([...source.parameters], {});
  assert.throws(
    () => requestXrfcData({ ...source, parameters: proxied }),
    /parameters must not be a proxy/u,
  );

  let accessorReads = 0;
  const accessorBacked = [...source.parameters];
  Object.defineProperty(accessorBacked, "0", {
    enumerable: true,
    configurable: true,
    get() {
      accessorReads += 1;
      return source.parameters[0];
    },
  });
  assert.throws(
    () => requestXrfcData({ ...source, parameters: accessorBacked }),
    /parameter 0 must be an own data property/u,
  );
  assert.equal(accessorReads, 0);

  const sparse = [...source.parameters];
  delete sparse[0];
  assert.throws(
    () => requestXrfcData({ ...source, parameters: sparse }),
    /parameter 0 must be an own data property/u,
  );
});

test("decodes a recursive xRFC output and preserves deactivated initial values", () => {
  const responseXml = Buffer.from(
    "<OUTPUT><HEAD><TEXT>result</TEXT></HEAD><ROWS><item><NUMBER>-4</NUMBER>" +
      "<RAW>AAE=</RAW></item></ROWS></OUTPUT>",
  );
  const response: CpicField[] = [
    { tag: CpicTag.XRfcParameter, value: Buffer.alloc(0) },
    { tag: CpicTag.XRfcData, value: responseXml.subarray(0, 17) },
    { tag: CpicTag.XRfcData, value: responseXml.subarray(17) },
    { tag: CpicTag.XRfcParameter, value: Buffer.alloc(0) },
    { tag: CpicTag.End, value: Buffer.alloc(0) },
  ];
  assert.deepEqual(
    decodeClassicRfcInvocationResult(METADATA, response, new Map(), {}, graph()),
    {
      OUTPUT: {
        HEAD: { TEXT: "result" },
        ROWS: [{ NUMBER: -4, RAW: Buffer.from([0, 1]) }],
      },
    },
  );
  assert.deepEqual(
    decodeClassicRfcInvocationResult(
      METADATA,
      [{ tag: CpicTag.End, value: Buffer.alloc(0) }],
      new Map(),
      { deactivated: new Set(["OUTPUT"]) },
      graph(),
    ),
    { OUTPUT: {} },
  );
});

test("fails closed before wire construction without matching recursive metadata", () => {
  assert.throws(
    () => buildClassicRfcInvocationRequest(METADATA, { INPUT }, new Map()),
    /recursive xRFC metadata/u,
  );
  assert.throws(
    () => requestXrfcData(graph("Z_OTHER")),
    /identity does not match/u,
  );
});

test("deactivated recursive parameters need neither optimized metadata nor a supported nested type", () => {
  assert.doesNotThrow(() => buildClassicRfcInvocationRequest(
    METADATA,
    {},
    new Map(),
    { deactivated: new Set(["INPUT", "OUTPUT"]) },
  ));
  assert.deepEqual(
    decodeClassicRfcInvocationResult(
      METADATA,
      [{ tag: CpicTag.End, value: Buffer.alloc(0) }],
      new Map(),
      { deactivated: new Set(["INPUT", "OUTPUT"]) },
    ),
    { OUTPUT: {} },
  );
});

test("omitted optional table-typed TABLES requests output without an xRFC input", () => {
  const metadata: RfcFunctionInterface = {
    ...METADATA,
    parameters: [{
      ...METADATA.parameters[0]!,
      parameterClass: "T", parameterName: "TABLE", tableName: "Z_ROWS",
      exid: "h", position: 3, internalLength: 12, optional: true,
    }],
  };
  const request = buildClassicRfcInvocationRequest(
    metadata, {}, ROW_DEFINITIONS, {}, graph(FUNCTION_NAME, true),
  );
  const fields = decodeCpicFieldChainPrefix(
    request.subarray(4), CpicTag.ContextEnd, CpicTag.End,
  ).fields;
  assert.deepEqual(
    fields.filter(field => field.tag === CpicTag.RequestedOutput)
      .map(field => Buffer.from(field.value).toString("utf16le")),
    ["TABLE"],
  );
  assert.equal(fields.some(field => field.tag === CpicTag.XRfcData), false);
  assert.equal(fields.some(field => field.tag === CpicTag.TableName), false);
});

test("sends table-typed TABLES inputs as binary rows", () => {
  for (const [input, rowCount] of [
    [{}, 0],
    [{ TABLE: [] }, 0],
    [{ TABLE: [{ NUMBER: 7, TEXT: "ab" }, {}] }, 2],
  ] as const) {
    // Neither the request nor the reply needs a recursive metadata graph.
    const request = buildClassicRfcInvocationRequest(
      binaryTableMetadata, input, ROW_DEFINITIONS,
    );
    const { fields } = decodeCpicFieldChainPrefix(
      request.subarray(4), CpicTag.ContextEnd, CpicTag.End,
    );
    const header = fields.find(field => field.tag === CpicTag.TableHeader)!.value;
    assert.equal(Buffer.from(header).readUInt32BE(0), 12);
    assert.equal(Buffer.from(header).readUInt32BE(4), rowCount);
    assert.equal(
      fields.filter(field => field.tag === CpicTag.TableCompr).length,
      rowCount,
    );
    assert.equal(fields.some(field => field.tag === CpicTag.XRfcData), false);
  }
});

// Classic TABLES parameters use a binary envelope even when the metadata
// describes them with a table type, as in DDIF_FIELDINFO_GET.
const binaryTableMetadata: RfcFunctionInterface = {
  ...METADATA,
  parameters: [{
    ...METADATA.parameters[0]!,
    parameterClass: "T",
    parameterName: "TABLE",
    tableName: "Z_ROWS",
    exid: "h",
    position: 3,
    internalLength: 12,
  }],
};

const ROW_DEFINITIONS = new Map<string, RfcStructureDefinition>([["Z_ROWS", {
  name: "Z_ROWS",
  byteLength: 12,
  fields: [
    {
      tableName: "Z_ROWS", fieldName: "NUMBER", position: 1, offset: 0,
      internalLength: 4, decimals: 0, exid: "I",
    },
    {
      tableName: "Z_ROWS", fieldName: "TEXT", position: 2, offset: 4,
      internalLength: 8, decimals: 0, exid: "C",
    },
  ],
}]]);
const ROW = Buffer.from("070000006100620020002000", "hex");

function binaryTableFields(rowCount: number, rows: readonly Buffer[] = []): CpicField[] {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(12, 0);
  header.writeUInt32BE(rowCount, 4);
  return [
    { tag: CpicTag.TableName, value: Buffer.from("TABLE", "utf16le") },
    { tag: CpicTag.TableHeader, value: header },
    ...rows.map(value => ({ tag: CpicTag.TableContent, value })),
    { tag: CpicTag.End, value: Buffer.alloc(0) },
  ];
}

function decodeBinaryTable(fields: readonly CpicField[], options = {}) {
  return decodeClassicRfcInvocationResult(
    binaryTableMetadata, fields, ROW_DEFINITIONS, options, graph(FUNCTION_NAME, true),
  );
}

test("table-typed TABLES accepts an empty classic binary response", () => {
  assert.deepEqual(decodeBinaryTable(binaryTableFields(0)), { TABLE: [] });
});

test("table-typed TABLES decodes binary rows", () => {
  assert.deepEqual(
    decodeBinaryTable(binaryTableFields(1, [ROW])),
    { TABLE: [{ NUMBER: 7, TEXT: "ab" }] },
  );
  assert.throws(
    () => decodeBinaryTable(binaryTableFields(1, [Buffer.alloc(11)])),
    /width/u,
  );
});

test("empty table-typed TABLES does not bypass binary envelope validation", () => {
  assert.throws(
    () => decodeBinaryTable(binaryTableFields(1)),
    /declares 1 rows but found 0/u,
  );
  assert.throws(
    () => decodeBinaryTable(binaryTableFields(0, [Buffer.alloc(12)])),
    /table record without a table name/u,
  );
  const fields = binaryTableFields(0);
  assert.throws(
    () => decodeBinaryTable([...fields.slice(0, -1), ...fields]),
    /duplicate parameter TABLE/u,
  );
  assert.throws(
    () => decodeBinaryTable([{ ...fields[0]!, value: Buffer.from("UNKNOWN", "utf16le") }, ...fields.slice(1)]),
    /unknown table UNKNOWN/u,
  );
});

test("explicitly suppressed table-typed TABLES retains its initial value", () => {
  assert.deepEqual(
    decodeBinaryTable([{ tag: CpicTag.End, value: Buffer.alloc(0) }], { notRequested: new Set(["TABLE"]) }),
    { TABLE: [] },
  );
});
