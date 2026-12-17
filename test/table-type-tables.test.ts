import assert from "node:assert/strict";
import test from "node:test";

import { DirectCpicSession } from "../src/client/direct-cpic-session.js";
import { detectDdIfTableTypeRowName } from "../src/metadata/ddif-fieldinfo.js";
import { CpicTag, type CpicField } from "../src/protocol/cpic.js";
import {
  ScriptedRfcPeer,
  successfulRegularFields,
} from "./support/scripted-rfc-peer.js";

const utf16 = (value: string, length = value.length): Buffer =>
  Buffer.from(value.padEnd(length), "utf16le");

function reply(
  scalars: Readonly<Record<string, Buffer>>,
  table: { readonly name: string; readonly rowLength: number; readonly rows: readonly Buffer[] },
): readonly CpicField[] {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(table.rowLength, 0);
  header.writeUInt32BE(table.rows.length, 4);
  return [
    ...successfulRegularFields().slice(0, -1),
    ...Object.entries(scalars).flatMap(([name, value]) => [
      { tag: CpicTag.ParameterName, value: utf16(name) },
      { tag: CpicTag.ParameterValue, value },
    ]),
    { tag: CpicTag.TableName, value: utf16(table.name) },
    { tag: CpicTag.TableHeader, value: header },
    ...table.rows.map((value) => ({ tag: CpicTag.TableContent, value })),
    { tag: CpicTag.End, value: Buffer.alloc(0) },
  ];
}

function ddifReply(options: {
  readonly name: string;
  readonly kind: string;
  readonly rowType?: string;
  readonly fields?: readonly (readonly [string, number, number, string])[];
}): readonly CpicField[] {
  const fields = options.fields ?? [];
  const x030l = Buffer.alloc(250);
  utf16(options.name, 30).copy(x030l, 0);
  x030l.writeUInt16BE(fields.length, 162);
  x030l.writeUInt32BE(12, 164);
  utf16(options.kind === "TTYP" ? "L" : "J").copy(x030l, 172);
  utf16(options.rowType ?? "", 30).copy(x030l, 176);
  x030l.writeUInt8(2, 248);
  return reply(
    { DDOBJTYPE: utf16(options.kind, 8), X030L_WA: x030l },
    {
      name: "DFIES_TAB",
      rowLength: 1_074,
      rows: fields.map(([fieldName, offset, length, exid], index) => {
        const row = utf16("", 537);
        utf16(options.name, 30).copy(row, 0);
        utf16(fieldName, 30).copy(row, 60);
        utf16(String(index + 1).padStart(4, "0")).copy(row, 122);
        utf16(String(offset).padStart(6, "0")).copy(row, 130);
        utf16(String(length).padStart(6, "0")).copy(row, 334);
        utf16("000000").copy(row, 358);
        utf16(exid).copy(row, 378);
        utf16("E").copy(row, 1_072);
        return row;
      }),
    },
  );
}

function legacyReply(
  rows: readonly (readonly [string, string, number, number, string])[],
): readonly CpicField[] {
  const length = Buffer.alloc(4);
  length.writeInt32LE(12);
  return reply({ TABLENGTH: length }, {
    name: "FIELDS",
    rowLength: 138,
    rows: rows.map(([tableName, fieldName, offset, internalLength, exid], index) => {
      const row = Buffer.alloc(138);
      utf16(tableName, 30).copy(row, 0);
      utf16(fieldName, 30).copy(row, 60);
      [index + 1, offset, internalLength, 0].forEach((value, item) =>
        row.writeInt32LE(value, 120 + item * 4));
      utf16(exid).copy(row, 136);
      return row;
    }),
  });
}

async function open(
  peer: ScriptedRfcPeer,
): Promise<DirectCpicSession> {
  const session = await DirectCpicSession.open({
    host: "127.0.0.1",
    port: peer.port,
    applicationServerHost: "application.example.test",
    applicationServerService: "sapdp00",
    programName: "open-rfc-table-type-test",
    operationTimeoutMs: 1_000,
  });
  await session.logonAndPing({
    client: "001",
    user: "RFCUSR",
    password: ["not-a-real", "password"].join("-"),
  });
  return session;
}

const FIELDS = [["NUMBER", 0, 4, "I"], ["TEXT", 4, 8, "C"]] as const;
const EXPECTED = {
  name: "Z_LINE_T",
  byteLength: 12,
  fields: FIELDS.map(([fieldName, offset, internalLength, exid], index) => ({
    tableName: "Z_LINE_T", fieldName, position: index + 1, offset,
    internalLength, decimals: 0, exid,
  })),
};

test("resolves a table type to its row structure through DDIF_FIELDINFO_GET", async (t) => {
  const peer = await ScriptedRfcPeer.start([{
    replies: [
      { kind: "fields", fields: ddifReply({ name: "Z_LINE_T", kind: "TTYP", rowType: "Z_LINE" }) },
      { kind: "fields", fields: ddifReply({ name: "Z_LINE", kind: "INTTAB", fields: FIELDS }) },
      { kind: "fields", fields: ddifReply({ name: "Z_OTHER_T", kind: "TTYP", rowType: "Z_LINE" }) },
    ],
  }]);
  t.after(() => peer.close());
  const session = await open(peer);
  t.after(() => session.close());

  assert.deepEqual(await session.getStructureDefinition("Z_LINE_T"), EXPECTED);
  assert.deepEqual(await session.getStructureDefinition("Z_LINE_T"), EXPECTED);
  assert.equal(peer.regularRequestCount(0), 2);
  // A second table type with the same row type reuses the cached row.
  assert.equal((await session.getStructureDefinition("Z_OTHER_T")).name, "Z_OTHER_T");
  assert.equal((await session.getStructureDefinition("Z_LINE")).name, "Z_LINE");
  assert.equal(peer.regularRequestCount(0), 3);
});

test("resolves a table type whose legacy reply starts with a line-type row", async (t) => {
  const line = FIELDS.map(([name, offset, length, exid]) =>
    ["Z_LINE", name, offset, length, exid] as const);
  const peer = await ScriptedRfcPeer.start([{
    replies: [
      { kind: "fields", fields: legacyReply([["Z_LINE_T", "Z_LINE", 0, 12, "L"], ...line]) },
      { kind: "fields", fields: legacyReply(line) },
    ],
  }]);
  t.after(() => peer.close());
  const session = await open(peer);
  t.after(() => session.close());

  assert.deepEqual(await session.getLegacyStructureDefinition("Z_LINE_T"), EXPECTED);
  assert.equal(peer.regularRequestCount(0), 2);
});

test("refuses a table type without a usable row type", () => {
  assert.equal(
    detectDdIfTableTypeRowName("Z_LINE", ddifReply({ name: "Z_LINE", kind: "INTTAB" })),
    undefined,
  );
  for (const rowType of ["", "Z_LINE_T"]) {
    assert.throws(
      () => detectDdIfTableTypeRowName(
        "Z_LINE_T", ddifReply({ name: "Z_LINE_T", kind: "TTYP", rowType }),
      ),
      /no structured row type/u,
    );
  }
  assert.throws(
    () => detectDdIfTableTypeRowName(
      "Z_LINE_T", ddifReply({ name: "Z_WRONG_T", kind: "TTYP", rowType: "Z_LINE" }),
    ),
    /belongs to Z_WRONG_T/u,
  );
});
