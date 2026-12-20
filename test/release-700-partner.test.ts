import assert from "node:assert/strict";
import test from "node:test";

import { DirectCpicSession } from "../src/client/direct-cpic-session.js";
import {
  loadClassicRecursiveMetadataOutput,
  type ClassicMetadataLookups,
} from "../src/metadata/classic-metadata-get.js";
import {
  decodeRfcFunctionInterfaceResult,
  type RfcFunctionInterface,
} from "../src/metadata/rfc-function-interface.js";
import {
  normalizeRfcMetadataGetRecursiveFunctionResult,
} from "../src/metadata/rfc-metadata-get.js";
import {
  CpicTag,
  decodeCpicFunctionResultFields,
  decodeCpicInitialLogonResponse,
  encodeCpicFieldChain,
  type CpicField,
} from "../src/protocol/cpic.js";
import { rfcTextCodecForCodePage } from "../src/protocol/text-codec.js";
import {
  ScriptedRfcPeer,
  type ScriptedRegularRfcReply,
} from "./support/scripted-rfc-peer.js";

// Synthetic replies in the shape of a SAP_BASIS 7.00 partner with one-byte
// characters. They carry no data of a real system.

const latin1 = rfcTextCodecForCodePage("1100")!;

function bytes(value: string, length = value.length): Buffer {
  return Buffer.from(value.padEnd(length), "latin1");
}

function field(tag: number, value: Uint8Array | string = ""): CpicField {
  return { tag, value: typeof value === "string" ? bytes(value) : value };
}

function uint(value: number, byteLength: number): Buffer {
  const result = Buffer.alloc(byteLength);
  result.writeUIntBE(value, 0, byteLength);
  return result;
}

const preamble: readonly CpicField[] = [
  field(CpicTag.ProtocolVersion, Buffer.from("00000e0b", "hex")),
  field(CpicTag.Capabilities, Buffer.alloc(11)),
  field(CpicTag.SystemCodePage, "1100"),
  field(CpicTag.ClientAddress, bytes("192.0.2.1", 15)),
  field(CpicTag.PartnerSystem, bytes("192.0.2.1", 45)),
  field(CpicTag.ConnectionType, "3"),
  field(CpicTag.KernelRelease, "700 "),
  field(CpicTag.KernelPatch, "700 "),
  field(CpicTag.PartnerHost, bytes("app_TST_00", 32)),
  field(CpicTag.Destination, Buffer.alloc(128)),
  field(CpicTag.Session, Buffer.alloc(16, 1)),
];

/** An ordinary 7.00 reply: no 0x0420 call status. */
function body(...data: readonly CpicField[]): readonly CpicField[] {
  return [
    field(CpicTag.ResponseContext),
    field(CpicTag.Session, Buffer.alloc(16, 1)),
    field(CpicTag.CallContext),
    ...data,
    field(CpicTag.Program, bytes("SAPLTEST", 40)),
    field(0x0667, Buffer.alloc(8)),
    field(CpicTag.End),
  ];
}

function headed(fields: readonly CpicField[]): Buffer {
  return Buffer.concat([
    Buffer.from("010100080101010101010000", "hex"),
    encodeCpicFieldChain(CpicTag.Start, fields),
    Buffer.from("ffff", "hex"),
  ]);
}

const accepted = [...preamble, field(CpicTag.ResponseStart), ...body()];

function regular(fields: readonly CpicField[]): Buffer {
  return Buffer.concat([
    Buffer.from("05000000", "hex"),
    encodeCpicFieldChain(CpicTag.ResponseStart, fields),
    Buffer.from("ffff", "hex"),
  ]);
}

async function connect(peer: ScriptedRfcPeer): Promise<DirectCpicSession> {
  const session = await DirectCpicSession.open({
    host: "127.0.0.1",
    port: peer.port,
    applicationServerHost: "application.example.test",
    applicationServerService: "sapdp00",
    programName: "open-rfc-test",
    operationTimeoutMs: 1_000,
  });
  await session.logonAndPing({
    client: "001",
    user: "RFCUSR",
    password: ["not-a-real", "password"].join("-"),
  });
  return session;
}

function start(
  replies: readonly ScriptedRegularRfcReply[],
): Promise<ScriptedRfcPeer> {
  return ScriptedRfcPeer.start([{
    gatewayCodePage: "1100",
    logonResponse: headed(accepted),
    replies,
  }]);
}

test("accepts the 7.00 logon without a call status", () => {
  const decoded = decodeCpicInitialLogonResponse(headed(accepted), latin1);
  assert.equal(decoded.success, true);
  assert.equal(decoded.omitsCallStatus, true);
});

test("a missing call status stays fatal outside the complete 7.00 shape", () => {
  const without = (tag: number) => accepted.filter((value) => value.tag !== tag);
  for (const fields of [
    without(CpicTag.Session),
    without(CpicTag.PartnerHost),
    without(CpicTag.CallContext),
    // The preamble of a later release, whose status got lost.
    accepted.flatMap((value, index) =>
      index === preamble.length - 1
        ? [field(CpicTag.Program, "SAPLSYST"), field(0x0150, "RFCUSR"),
            field(0x0151, "001"), field(0x0152, "E")]
        : [value]),
    [...accepted.slice(0, -1), field(0x0999, "x"), accepted.at(-1)!],
  ]) {
    assert.throws(() => decodeCpicInitialLogonResponse(headed(fields), latin1));
  }
  const reply = regular(body());
  assert.throws(() => decodeCpicFunctionResultFields(reply, latin1), /0x0420/u);
  assert.equal(decodeCpicFunctionResultFields(reply, latin1, true).success, true);
});

test("a call status that is present must be zero on 7.00 too", () => {
  const reply = regular(body(field(CpicTag.Unresolved0420, uint(1, 4))));
  assert.throws(() => decodeCpicFunctionResultFields(reply, latin1, true), /0x0420/u);
});

test("a 7.00 error reply is never taken for a success", () => {
  const reply = regular(body(
    field(CpicTag.AbapExceptionKey, "NOT_FOUND"),
  ));
  const decoded = decodeCpicFunctionResultFields(reply, latin1, true);
  assert.equal(decoded.success, false);
  assert.equal(decoded.envelope.facts.exceptionKey, "NOT_FOUND");
  // Error facts without a discriminator remain ambiguous.
  assert.throws(() => decodeCpicFunctionResultFields(
    regular(body(field(CpicTag.AbapMessageV1, "x"))), latin1, true,
  ));
});

test("reports why a 7.00 partner rejected the logon", () => {
  const decoded = decodeCpicInitialLogonResponse(headed([
    ...preamble,
    field(CpicTag.AbapErrorMessage, "Name or password is incorrect"),
    field(CpicTag.End),
  ]), latin1);
  assert.equal(decoded.success, false);
  assert.equal(decoded.rejection?.text, "Name or password is incorrect");
});

test("pings and resets a 7.00 session, which a pool does on release", async (t) => {
  const peer = await start([
    { kind: "fields", fields: body() },
    { kind: "fields", fields: body() },
    { kind: "raw", data: headed(accepted) },
    { kind: "fields", fields: body() },
  ]);
  t.after(() => peer.close());
  const session = await connect(peer);
  await session.ping();
  await session.resetServerContext();
  await session.ping();
  await session.close();
});

function funintRow(
  parameterClass: string,
  name: string,
  tableName: string,
  exid: string,
  internalLength: number,
): Buffer {
  const numbers = Buffer.alloc(16);
  numbers.writeInt32LE(internalLength, 8);
  return Buffer.concat([
    bytes(parameterClass, 1), bytes(name, 30), bytes(tableName, 30),
    bytes("", 30), bytes(exid, 1), numbers, bytes("", 21), bytes("", 79),
    bytes("", 1),
  ]);
}

function table(name: string, rowLength: number, rows: readonly Buffer[]): CpicField[] {
  return [
    field(CpicTag.TableName, name),
    field(CpicTag.TableHeader, Buffer.concat([
      uint(rowLength, 4), uint(rows.length, 4),
    ])),
    ...rows.map((row) => field(CpicTag.TableContent, row)),
  ];
}

test("reads a function interface that consists of PARAMS only", () => {
  const params = table("PARAMS", 209, [
    funintRow("I", "IV_TEXT", "ZTEXT", "C", 10),
    funintRow("X", "NOT_FOUND", "", "", 0),
  ]);
  const metadata = decodeRfcFunctionInterfaceResult("Z_TEST", body(...params), latin1);
  assert.deepEqual(
    metadata.parameters.map((parameter) => parameter.parameterName),
    ["IV_TEXT"],
  );
  assert.deepEqual(metadata.exceptions, ["NOT_FOUND"]);
  assert.equal(metadata.remoteBasxmlSupported, false);
  assert.equal(metadata.resumableExceptionRowCount, 0);

  // A later release that returns only a part of its outputs is still refused.
  assert.throws(
    () => decodeRfcFunctionInterfaceResult("Z_TEST", body(
      field(CpicTag.ParameterName, "REMOTE_CALL"),
      field(CpicTag.ParameterValue, "R"),
      ...params,
    ), latin1),
    /RESUMABLE_EXCEPTIONS/u,
  );
});

interface Component {
  /** Path inside the structure; a nested component contains a hyphen. */
  readonly path: string;
  readonly type?: string;
  readonly kind: string;
  readonly offset: readonly [nuc: number, uc: number];
  readonly length: readonly [nuc: number, uc: number];
}

interface DdicType {
  readonly kind: string;
  readonly length?: readonly [nuc: number, uc: number];
  readonly rowType?: string;
  readonly components?: readonly Component[];
  /** Elementary row: type and length. */
  readonly row?: readonly [kind: string, length: number];
}

function put(row: Buffer, offset: number, value: string): void {
  row.write(value, offset, "latin1");
}

function fieldInfo(name: string, type: DdicType, width: 1 | 2): CpicField[] {
  const index = width - 1;
  const header = Buffer.alloc(147, 0x20);
  put(header, 0, name);
  put(header, 47, width === 1 ? "20040102030405" : "20260102030405");
  header.writeUInt16BE(type.components?.length ?? 2, 89);
  header.writeUInt32BE(type.length?.[index] ?? 0, 91);
  put(header, 101, (type.rowType ?? "").padEnd(30));
  header[142] = type.kind === "TTYP" ? 1 : width;
  const rows = (type.components ?? []).map((component) => {
    const row = Buffer.alloc(671, 0x20);
    put(row, 0, name);
    put(row, 30, component.path.split("-").at(-1)!);
    put(row, 65, String(component.offset[index]).padStart(6, "0"));
    put(row, 101, component.type ?? "");
    put(row, 167, String(component.length[index]).padStart(6, "0"));
    put(row, 179, "000000");
    put(row, 185, "CHAR");
    put(row, 189, component.kind);
    put(row, 537, component.path);
    return row;
  });
  return [...body(
    field(CpicTag.ParameterName, "DDOBJTYPE"),
    field(CpicTag.ParameterValue, bytes(type.kind, 8)),
    field(CpicTag.ParameterName, "X030L_WA"),
    field(CpicTag.ParameterValue, header),
    ...table("DFIES_TAB", 671, rows),
  )];
}

function nametab(name: string, [kind, length]: readonly [string, number]): CpicField[] {
  const row = Buffer.alloc(239);
  row.fill(0x20, 0, 30);
  put(row, 0, name);
  row.writeUInt16BE(length, 43);
  put(row, 115, "CHAR");
  put(row, 119, kind);
  return [...body(...table("NAMETAB", 239, [row]))];
}

function dictionary(
  types: Readonly<Record<string, DdicType>>,
): ClassicMetadataLookups & { readonly calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    text: latin1,
    async fieldInfo(name, width) {
      calls.push(`${name}/${width}`);
      const type = types[name];
      return type === undefined ? undefined : fieldInfo(name, type, width);
    },
    async nametab(name) {
      calls.push(`${name}/nametab`);
      const row = types[name]?.row;
      return row === undefined ? undefined : nametab(name, row);
    },
  };
}

function functionWith(
  ...parameters: readonly (readonly [
    name: string, table: string, path: string, exid: string, length: number,
  ])[]
): RfcFunctionInterface {
  return {
    name: "Z_DEEP",
    remoteBasxmlSupported: false,
    remoteCall: "",
    updateTask: false,
    exceptions: ["FAILED"],
    resumableExceptionRowCount: 0,
    parameters: parameters.map(([parameterName, tableName, fieldName, exid, internalLength]) => ({
      parameterClass: "I",
      parameterName,
      tableName,
      fieldName,
      exid,
      position: 0,
      offset: 0,
      internalLength,
      decimals: 0,
      defaultValue: "",
      parameterText: "",
      optional: false,
    })),
  };
}

const TYPES: Readonly<Record<string, DdicType>> = {
  ZORDER_T: { kind: "TTYP", rowType: "ZORDER" },
  ZORDER: {
    kind: "INTTAB",
    length: [32, 48],
    components: [
      { path: "ID", type: "ZID", kind: "C", offset: [0, 0], length: [4, 8] },
      { path: "ADDRESS", type: "ZADDRESS", kind: "u", offset: [4, 8], length: [10, 20] },
      { path: "ADDRESS-CITY", type: "ZCITY", kind: "C", offset: [4, 8], length: [10, 20] },
      { path: "NOTES", type: "ZNOTE_T", kind: "h", offset: [16, 32], length: [8, 8] },
      { path: "CHILDREN", type: "ZORDER_T", kind: "h", offset: [24, 40], length: [8, 8] },
    ],
  },
  ZADDRESS: {
    kind: "INTTAB",
    length: [10, 20],
    components: [
      { path: "CITY", type: "ZCITY", kind: "C", offset: [0, 0], length: [10, 20] },
    ],
  },
  ZNOTE_T: { kind: "TTYP", row: ["g", 8] },
  ZID_T: { kind: "TTYP", rowType: "ZID", row: ["C", 4] },
  ZID: { kind: "DTEL" },
  ZID_TT: { kind: "TTYP", rowType: "ZID_T" },
};

test("builds recursive metadata from the 7.00 dictionary lookups", async () => {
  const lookups = dictionary(TYPES);
  const metadata = functionWith(
    ["ORDERS", "ZORDER_T", "", "h", 32],
    ["IDS", "ZID_TT", "", "h", 8],
    ["TEXT", "ZID", "", "C", 4],
    ["CITY", "ZORDER", "ADDRESS-CITY", "C", 10],
  );
  const { value: graph } = normalizeRfcMetadataGetRecursiveFunctionResult(
    "Z_DEEP",
    await loadClassicRecursiveMetadataOutput(metadata, lookups),
    1,
  );

  const order = graph.nodes.get("ZORDER")!;
  assert.deepEqual([order.kind, order.nucLength, order.ucLength], ["structure", 32, 48]);
  // Components of the nested structure belong to its own node.
  assert.deepEqual(
    order.fields.map((value) => [value.name, value.nucOffset, value.ucOffset]),
    [["ID", 0, 0], ["ADDRESS", 4, 8], ["NOTES", 16, 32], ["CHILDREN", 24, 40]],
  );
  // The creation time comes from the partner's own layout: the other one is
  // generated on request and carries the current time.
  assert.equal(order.timestamp, "20040102030405");
  assert.equal(graph.nodes.get("ZORDER_T")!.kind, "table");
  assert.equal(graph.nodes.get("ZNOTE_T")!.fields[0]!.internalType, "g");
  const ids = graph.nodes.get("ZID_T")!;
  assert.deepEqual(
    [ids.kind, ids.fields[0]!.nucLength, ids.fields[0]!.ucLength],
    ["table", 4, 8],
  );
  assert.equal(graph.nodes.get("ZID_TT")!.kind, "table");
  assert.equal(graph.cycles.length, 1);
  // Every type is read once per layout, however often it is used.
  assert.equal(new Set(lookups.calls).size, lookups.calls.length);
});

test("an unknown 7.00 type fails the metadata instead of shortening it", async () => {
  for (const [name, types] of [
    ["ZMISSING", {}],
    ["ZOBJECT_T", { ZOBJECT_T: { kind: "TTYP", rowType: "ZCL_OBJECT" } }],
  ] as const) {
    const output = await loadClassicRecursiveMetadataOutput(
      functionWith(["VALUE", name, "", "h", 8]), dictionary(types),
    );
    assert.equal(output.DD_ERRORS.length, 1);
    assert.throws(
      () => normalizeRfcMetadataGetRecursiveFunctionResult("Z_DEEP", output, 1),
      /REMOTE_DDIC_RESOLUTION_ERRORS/u,
    );
  }
});

test("never calls RFC_METADATA_GET on 7.00, which would end the session", async (t) => {
  const peer = await start([
    { kind: "fields", fields: body(...table("PARAMS", 209, [
      funintRow("I", "IDS", "ZNOTE_T", "h", 8),
    ])) },
    { kind: "fields", fields: fieldInfo("ZNOTE_T", TYPES.ZNOTE_T!, 1) },
    { kind: "fields", fields: nametab("ZNOTE_T", ["g", 8]) },
  ]);
  t.after(() => peer.close());
  const session = await connect(peer);
  const { value } = await session.getOptimizedRecursiveFunctionDescriptor("Z_DEEP");
  assert.equal(value.nodes.get("ZNOTE_T")!.kind, "table");
  assert.equal(peer.regularRequestCount(0), 3);

  // Without change times every object has to be loaded again.
  const times = await session.getOptimizedMetadataTimestamps(["Z_DEEP"], ["ZORDER"]);
  assert.deepEqual([...times.functionErrors.keys()], ["Z_DEEP"]);
  assert.deepEqual([...times.structureErrors.keys()], ["ZORDER"]);
  assert.equal(peer.regularRequestCount(0), 3);
  await session.close();
});
