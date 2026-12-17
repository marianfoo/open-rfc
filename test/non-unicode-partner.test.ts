import assert from "node:assert/strict";
import test from "node:test";

import { DirectCpicSession } from "../src/client/direct-cpic-session.js";
import { RfcCoreError } from "../src/client/rfc-failure.js";
import { decodeDdIfDfiesRow } from "../src/metadata/ddif-fieldinfo.js";
import {
  rfcMetadataGetBootstrap,
  rfcMetadataGetTimestampBootstrap,
} from "../src/metadata/rfc-metadata-get.js";
import {
  decodeRfcFieldsRow,
  type RfcStructureDefinition,
} from "../src/metadata/rfc-structure-definition.js";
import { encodeAbapChar } from "../src/protocol/classic-rfc.js";
import {
  CpicTag,
  decodeCpicInitialLogonResponse,
  encodeCpicFieldChain,
  type CpicField,
} from "../src/protocol/cpic.js";
import { decodeCpicRfcCallbackRequest } from "../src/protocol/rfc-callback.js";
import {
  UNICODE_TEXT_CODEC,
  rfcTextCodecForCodePage,
} from "../src/protocol/text-codec.js";
import {
  decodeClassicStructure,
  encodeClassicStructure,
} from "../src/values/classic-structure.js";
import {
  ScriptedRfcPeer,
  successfulRegularFields,
  type ScriptedRfcGeneration,
} from "./support/scripted-rfc-peer.js";

const latin1 = rfcTextCodecForCodePage("1100")!;

function bytes(value: string, length = value.length): Buffer {
  return Buffer.from(value.padEnd(length), "latin1");
}

function field(tag: number, value: Uint8Array | string = ""): CpicField {
  return { tag, value: typeof value === "string" ? bytes(value) : value };
}

function int32(value: number): Buffer {
  const result = Buffer.alloc(4);
  result.writeInt32LE(value);
  return result;
}

interface LogonInput {
  readonly codePage?: string;
  readonly clientAddress?: boolean;
  readonly prefix?: string;
}

/** Synthetic accepted logon in the one-byte header form. */
function logonResponse(input: LogonInput = {}): Buffer {
  return Buffer.concat([
    Buffer.from(input.prefix ?? "010100080101010101010000", "hex"),
    encodeCpicFieldChain(CpicTag.Start, [
      field(CpicTag.ProtocolVersion, Buffer.from("00000e0b", "hex")),
      field(CpicTag.Capabilities, Buffer.alloc(11)),
      field(CpicTag.LogonStatus, Buffer.of(0)),
      field(CpicTag.SystemCodePage, input.codePage ?? "1100"),
      ...(input.clientAddress === false
        ? []
        : [field(CpicTag.ClientAddress, bytes("192.0.2.1", 15))]),
      field(CpicTag.PartnerSystem, "app_TST_00"),
      field(CpicTag.PartnerHost, "app.example"),
      field(CpicTag.ConnectionType, "3"),
      field(CpicTag.KernelPatch, "722 "),
      field(CpicTag.KernelRelease, "702 "),
      field(CpicTag.Program, "SAPLSYST"),
      field(0x0150, "RFCUSR"),
      field(0x0151, "001"),
      field(0x0152, "E"),
      field(CpicTag.ResponseStart),
      field(CpicTag.ResponseContext),
      field(CpicTag.Session, Buffer.alloc(16, 1)),
      field(CpicTag.Unresolved0420, Buffer.alloc(4)),
      field(CpicTag.CallContext),
      field(CpicTag.Program, bytes("SAPLSYST", 40)),
      field(0x0667, Buffer.alloc(8)),
      field(CpicTag.End),
    ]),
    Buffer.from("ffff", "hex"),
  ]);
}

function reply(fields: readonly CpicField[]): readonly CpicField[] {
  const base = successfulRegularFields();
  return [...base.slice(0, -1), ...fields, base.at(-1)!];
}

function rawReply(fields: readonly CpicField[]): Buffer {
  return Buffer.concat([
    Buffer.from("05000000", "hex"),
    encodeCpicFieldChain(CpicTag.ResponseStart, reply(fields)),
    Buffer.from("ffff", "hex"),
  ]);
}

function parameter(name: string, value: Uint8Array | string): CpicField[] {
  return [
    field(CpicTag.ParameterName, name),
    field(CpicTag.ParameterValue, value),
  ];
}

function table(name: string, rowLength: number, rows: Buffer[]): CpicField[] {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(rowLength, 0);
  header.writeUInt32BE(rows.length, 4);
  return [
    field(CpicTag.TableName, name),
    field(CpicTag.TableHeader, header),
    ...rows.map((row) => field(CpicTag.TableContent, row)),
  ];
}

async function connect(
  peer: ScriptedRfcPeer,
  cpicStreaming: "enabled" | "disabled" = "disabled",
): Promise<DirectCpicSession> {
  const session = await DirectCpicSession.open({
    host: "127.0.0.1",
    port: peer.port,
    applicationServerHost: "application.example.test",
    applicationServerService: "sapdp00",
    programName: "open-rfc-test",
    operationTimeoutMs: 1_000,
    cpicStreaming,
  });
  await session.logonAndPing({
    client: "001",
    user: "RFCUSR",
    password: ["not-a-real", "password"].join("-"),
  });
  return session;
}

function partner(
  replies: ScriptedRfcGeneration["replies"],
  extra: Partial<ScriptedRfcGeneration> = {},
): ScriptedRfcGeneration {
  return {
    gatewayCodePage: "1100",
    logonResponse: logonResponse(),
    replies,
    ...extra,
  };
}

const ROW: RfcStructureDefinition = {
  name: "ZROW",
  byteLength: 12,
  characterBytes: 1,
  fields: [
    {
      tableName: "ZROW", fieldName: "TEXT", position: 1,
      offset: 0, internalLength: 5, decimals: 0, exid: "C",
    },
    {
      tableName: "ZROW", fieldName: "COUNT", position: 2,
      offset: 8, internalLength: 4, decimals: 0, exid: "I",
    },
  ],
};

const ROW_METADATA = {
  name: "Z_ROWS",
  remoteBasxmlSupported: false,
  remoteCall: "R",
  updateTask: false,
  exceptions: [],
  resumableExceptionRowCount: 0,
  parameters: [{
    parameterClass: "T",
    parameterName: "ROWS",
    tableName: "ZROW",
    fieldName: "",
    exid: "u",
    position: 1,
    offset: 0,
    internalLength: 12,
    decimals: 0,
    defaultValue: "",
    parameterText: "",
    optional: false,
  }],
};

function zrow(text: string, count: number): Buffer {
  return Buffer.concat([bytes(text, 8), int32(count)]);
}

test("maps partner code pages without guessing", () => {
  assert.equal(rfcTextCodecForCodePage("4103"), UNICODE_TEXT_CODEC);
  for (const codePage of ["4102", "8000", "8300", "8400", "8500", "", "0000"]) {
    assert.equal(rfcTextCodecForCodePage(codePage), undefined, codePage);
  }
  const samples = [
    ["1100", "Äß©ÿ", "c4dfa9ff"],
    ["1160", "€Ä", "80c4"],
    ["1401", "Łś", "a3b6"],
    ["1404", "Łś", "a39c"],
    ["1500", "Жя", "b6ef"],
    ["1504", "Жя", "c6ff"],
    ["1610", "İş", "ddfe"],
    ["1614", "€ş", "80fe"],
    ["1700", "Ωά", "d9dc"],
    ["1704", "Ωά", "d9dc"],
    ["1800", "את", "e0fa"],
    ["1804", "את", "e0fa"],
    ["1900", "Āķ", "c0f3"],
    ["1904", "Āķ", "c2ed"],
    ["8600", "กฮ", "a1ce"],
    ["8604", "€ก", "80a1"],
    ["8700", "اي", "c7ea"],
    ["8704", "اپ", "c781"],
  ] as const;
  for (const [codePage, text, hex] of samples) {
    const codec = rfcTextCodecForCodePage(codePage)!;
    assert.equal(codec.characterBytes, 1);
    assert.equal(codec.encode(text, "value").toString("hex"), hex, codePage);
    assert.equal(codec.decode(Buffer.from(hex, "hex"), "value"), text, codePage);
    // Every assigned byte survives a round trip.
    for (let byte = 0; byte < 256; byte += 1) {
      let decoded: string;
      try {
        decoded = codec.decode(Uint8Array.of(byte), "value");
      } catch {
        continue;
      }
      assert.deepEqual([...codec.encode(decoded, "value")], [byte]);
    }
  }
});

test("refuses text the partner code page cannot represent", () => {
  assert.throws(
    () => latin1.encode("10 €", "AMOUNT"),
    /AMOUNT contains U\+20AC, which SAP code page 1100 cannot represent/u,
  );
  assert.throws(() => latin1.encode("😀", "TEXT"), /U\+1F600/u);
  assert.throws(
    () => rfcTextCodecForCodePage("1700")!.decode(Uint8Array.of(0xff), "TEXT"),
    /does not assign/u,
  );
  assert.deepEqual(encodeAbapChar("Ä", 3, latin1), Buffer.from("c42020", "hex"));
});

test("round-trips a one-byte structure and refuses a mismatched layout", () => {
  const encoded = encodeClassicStructure(
    ROW,
    { TEXT: "Größe", COUNT: 7 },
    { text: latin1 },
  );
  assert.equal(encoded.toString("hex"), "4772f6df6500000007000000");
  const decoded = decodeClassicStructure(ROW, encoded, { text: latin1 });
  assert.equal(decoded.TEXT, "Größe");
  assert.equal(decoded.COUNT, 7);
  assert.throws(
    () => encodeClassicStructure(ROW, { TEXT: "A", COUNT: 1 }, {
      text: UNICODE_TEXT_CODEC,
    }),
    /ZROW/u,
  );
});

test("decodes one-byte DDIC rows and keeps exact metadata layouts", () => {
  const fieldsRow = Buffer.concat([
    bytes("ZROW", 30), bytes("TEXT", 30),
    int32(1), int32(4), int32(5), int32(0), bytes("C"),
  ]);
  assert.equal(fieldsRow.byteLength, 77);
  assert.deepEqual(
    (({ tableName, fieldName, offset, internalLength, exid }) =>
      ({ tableName, fieldName, offset, internalLength, exid }))(
      decodeRfcFieldsRow(fieldsRow, latin1),
    ),
    {
      tableName: "ZROW", fieldName: "TEXT", offset: 4,
      internalLength: 5, exid: "C",
    },
  );
  assert.throws(() => decodeRfcFieldsRow(fieldsRow), /at least 138/u);
  assert.throws(
    () => decodeDdIfDfiesRow(Buffer.alloc(536, 0x20), latin1),
    /537/u,
  );

  const params = rfcMetadataGetBootstrap(1).structures.get(
    "RFC_METADATA_PARAMS",
  )!;
  // The included structure is aligned: the offsets are not half the Unicode ones.
  assert.equal(params.byteLength, 244);
  assert.equal(
    params.fields.find(({ fieldName }) => fieldName === "PARAMCLASS")?.offset,
    32,
  );
  for (const bootstrap of [
    rfcMetadataGetBootstrap(1),
    rfcMetadataGetTimestampBootstrap(1),
  ]) {
    for (const [, definition] of bootstrap.structures) {
      assert.equal(definition.characterBytes, 1, definition.name);
    }
  }
});

test("accepts a one-byte logon reply with or without the client address", () => {
  for (const clientAddress of [true, false]) {
    const decoded = decodeCpicInitialLogonResponse(
      logonResponse({ clientAddress }),
      latin1,
    );
    assert.equal(decoded.success, true);
  }
});

test("fails closed when the logon reply contradicts the gateway code page", () => {
  assert.throws(
    () => decodeCpicInitialLogonResponse(
      logonResponse({ codePage: "1500" }),
      latin1,
    ),
    /different code page than the gateway/u,
  );
  assert.throws(
    () => decodeCpicInitialLogonResponse(
      logonResponse({ prefix: "010100080101010504010003" }),
      latin1,
    ),
    /Unicode headers/u,
  );
});

test("calls a function on a non-Unicode partner", async (t) => {
  const peer = await ScriptedRfcPeer.start([partner([
    {
      kind: "fields",
      fields: reply(table("ROWS", 12, [zrow("Größe", 1), zrow("Ende", -2)])),
    },
  ])]);
  t.after(() => peer.close());
  const session = await connect(peer);
  const structures = new Map([["ZROW", ROW]]);

  await assert.rejects(
    session.invokeClassicWithMetadata(
      ROW_METADATA, { ROWS: [{ TEXT: "€", COUNT: 1 }] }, structures,
    ),
    /code page 1100 cannot represent/u,
  );
  // Refused before any I/O, so the session stays usable.
  assert.equal(peer.regularRequestCount(0), 0);

  const output = await session.invokeClassicWithMetadata(
    ROW_METADATA, { ROWS: [{ TEXT: "Größe", COUNT: 1 }] }, structures,
  );
  assert.deepEqual(
    (output.ROWS as readonly Record<string, unknown>[])
      .map(({ TEXT, COUNT }) => [TEXT, COUNT]),
    [["Größe", 1], ["Ende", -2]],
  );
  await session.close();
});

test("one-byte table aliases and returned import structures retain their partner width", async (t) => {
  const header = (name: string, isAlias: boolean) => {
    const data = Buffer.alloc(143);
    bytes(name, 30).copy(data);
    data.writeUInt16BE(isAlias ? 0 : 1, 89);
    data.writeUInt32BE(5, 91);
    bytes(isAlias ? "L" : "J").copy(data, 99);
    if (isAlias) bytes("ZROW", 30).copy(data, 101);
    data[142] = 1;
    return data;
  };
  const row = Buffer.alloc(537, 0x20);
  bytes("ZROW", 30).copy(row);
  bytes("TEXT", 30).copy(row, 30);
  bytes("0001").copy(row, 61);
  bytes("000000").copy(row, 65);
  bytes("000005").copy(row, 167);
  bytes("000000").copy(row, 179);
  bytes("C").copy(row, 189);
  const peer = await ScriptedRfcPeer.start([partner([
    { kind: "fields", fields: reply([
      ...parameter("DDOBJTYPE", "TTYP"),
      ...parameter("X030L_WA", header("ZROWS", true)),
      ...table("DFIES_TAB", 537, []),
    ]) },
    { kind: "fields", fields: reply([
      ...parameter("DDOBJTYPE", "INTTAB"),
      ...parameter("X030L_WA", header("ZROW", false)),
      ...table("DFIES_TAB", 537, [row]),
    ]) },
    { kind: "fields", fields: reply(table("ROWS", 5, [bytes("Größe")])) },
  ])]);
  t.after(() => peer.close());
  const session = await connect(peer);
  t.after(() => session.close());
  const alias = await session.getStructureDefinition("ZROWS");
  assert.equal(alias.characterBytes, 1);
  const base = ROW_METADATA.parameters[0]!;
  const result = await session.invokeClassicWithMetadata({
    ...ROW_METADATA,
    parameters: [
      { ...base, exid: "h", tableName: "ZROWS" },
      { ...base, parameterClass: "I", parameterName: "INPUT", internalLength: 5 },
    ],
  }, { INPUT: { TEXT: "Ä" }, ROWS: [] }, new Map([
    ["ZROWS", alias],
    ["ZROW", await session.getStructureDefinition("ZROW")],
  ]), undefined, { returnImports: true });
  assert.deepEqual(result, { INPUT: { TEXT: "Ä" }, ROWS: [{ TEXT: "Größe" }] });
  assert.equal(peer.regularRequestCount(0), 3);
});

test("asks for further reply fragments only when the partner holds them", async (t) => {
  const rows = Array.from({ length: 40 }, (_, index) => zrow(`ä${index}`, index));
  const data = rawReply(table("ROWS", 12, rows));
  const held = Math.ceil(data.byteLength / 300) - 1;
  for (const unasked of [false, true]) {
    const peer = await ScriptedRfcPeer.start([partner([{
      kind: "fragments", data, fragmentByteLength: 300, unasked,
    }])]);
    t.after(() => peer.close());
    const session = await connect(peer);
    const output = await session.invokeClassicWithMetadata(
      ROW_METADATA, { ROWS: [] }, new Map([["ZROW", ROW]]),
    );
    const decoded = output.ROWS as readonly Record<string, unknown>[];
    assert.equal(decoded.length, 40);
    assert.equal(decoded[39]!.TEXT, "ä39");
    assert.equal(peer.receiveRequestCount(0), unasked ? 0 : held);
    await session.close();
  }
});

test("asks a Unicode partner that holds its reply fragments", async (t) => {
  const name = Buffer.from("ROWS", "utf16le");
  const header = Buffer.alloc(8);
  header.writeUInt32BE(4, 0);
  header.writeUInt32BE(30, 4);
  const peer = await ScriptedRfcPeer.start([{
    replies: [{
      kind: "fragments",
      data: rawReply([
        field(CpicTag.TableName, name),
        field(CpicTag.TableHeader, header),
        ...Array.from({ length: 30 }, (_, index) =>
          field(CpicTag.TableContent, int32(index))),
      ]),
      fragmentByteLength: 100,
    }],
  }]);
  t.after(() => peer.close());
  const session = await connect(peer);
  const output = await session.invokeClassicWithMetadata(
    ROW_METADATA,
    { ROWS: [] },
    new Map([["ZROW", {
      name: "ZROW",
      byteLength: 4,
      fields: [{
        tableName: "ZROW", fieldName: "COUNT", position: 1,
        offset: 0, internalLength: 4, decimals: 0, exid: "I",
      }],
    }]]),
  );
  assert.equal((output.ROWS as readonly unknown[]).length, 30);
  assert.ok(peer.receiveRequestCount(0) > 1);
  await session.close();
});

test("streams past a synchronous-send acknowledgement without its flag", async (t) => {
  const peer = await ScriptedRfcPeer.start([partner(
    [{ kind: "fields", fields: reply(table("ROWS", 12, [])) }],
    { barrierInfo4: 0 },
  )]);
  t.after(() => peer.close());
  const session = await connect(peer, "enabled");
  await session.invokeClassicWithMetadata(
    ROW_METADATA,
    {
      ROWS: Array.from({ length: 45_000 }, (_, index) => ({
        TEXT: "ä", COUNT: index,
      })),
    },
    new Map([["ZROW", ROW]]),
  );
  assert.ok(peer.barrierCount(0) >= 1);
  await session.close();
});

test("decodes one-byte ABAP exceptions", async (t) => {
  const peer = await ScriptedRfcPeer.start([partner([{
    kind: "fields",
    fields: [
      field(CpicTag.AbapExceptionKey, "NOT_FOUND"),
      field(CpicTag.AbapMessageClass, bytes("ZZ", 20)),
      field(CpicTag.AbapMessageType, "E"),
      field(CpicTag.AbapMessageNumber, "001"),
      field(CpicTag.AbapMessageV1, bytes("Straße", 50)),
      field(CpicTag.End),
    ],
  }])]);
  t.after(() => peer.close());
  const session = await connect(peer);
  await assert.rejects(
    session.invokeClassicWithMetadata(
      ROW_METADATA, { ROWS: [] }, new Map([["ZROW", ROW]]),
    ),
    (error: unknown) => {
      assert.ok(error instanceof RfcCoreError);
      assert.equal(error.failure.abap.messageClass, "ZZ");
      assert.equal(error.failure.abap.messageNumber, "001");
      assert.equal(error.failure.abap.messageV1, "Straße");
      return true;
    },
  );
  await session.close();
});

test("decodes a one-byte callback with bounded session controls", () => {
  const request = (marker: Uint8Array): Buffer => Buffer.concat([
    Buffer.from("05020000", "hex"),
    encodeCpicFieldChain(CpicTag.ContextEnd, [
      field(CpicTag.Kernel, "702"),
      field(CpicTag.Function, "STFC_CONNECTION"),
      field(CpicTag.LogonMarker, marker),
      field(CpicTag.Session, Buffer.alloc(16)),
      field(0x0133, Buffer.alloc(107)),
      field(CpicTag.Unresolved0420, Buffer.alloc(4)),
      field(CpicTag.CallContext),
      field(CpicTag.RequestedOutput, "ECHOTEXT"),
      ...parameter("REQUTEXT", "Grüße"),
      field(CpicTag.End),
    ]),
    Buffer.from("ffff", "hex"),
  ]);
  const decoded = decodeCpicRfcCallbackRequest(
    request(Buffer.alloc(0)),
    latin1,
  );
  assert.equal(decoded.functionName, "STFC_CONNECTION");
  assert.equal(decoded.kernelRelease, "702");
  assert.deepEqual(decoded.requestedOutputs, ["ECHOTEXT"]);
  assert.equal(decoded.imports[0]!.value.toString("latin1"), "Grüße");
  assert.throws(
    () => decodeCpicRfcCallbackRequest(request(Buffer.alloc(1)), latin1),
    /session control 0x0337 is malformed/u,
  );
});
