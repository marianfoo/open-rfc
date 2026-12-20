import {
  intrinsicUint8ArrayByteLength,
  intrinsicUint8ArrayView,
} from "../protocol/bytes.js";
import {
  decodeAbapChar,
  decodeClassicRfcResult,
  encodeAbapChar,
} from "../protocol/classic-rfc.js";
import {
  encodeCpicCutFunctionRequest,
  type CpicField,
} from "../protocol/cpic.js";
import { UNICODE_TEXT_CODEC, type RfcTextCodec } from "../protocol/text-codec.js";
import type {
  RfcStructureDefinition,
  RfcStructureField,
} from "./rfc-structure-definition.js";
import { validateClassicStructureCodec } from "../values/classic-structure.js";

/** Byte offsets consumed from DFIES and X030L in one character width. */
interface DdicRowLayout {
  readonly dfiesLength: number;
  readonly position: number;
  readonly offset: number;
  readonly internalLength: number;
  readonly decimals: number;
  readonly internalType: number;
  readonly componentType: number;
  readonly x030lLength: number;
  readonly fieldCount: number;
  readonly tableLength: number;
  readonly tableType: number;
  readonly characterWidth: number;
}

const UNICODE_LAYOUT: DdicRowLayout = Object.freeze({
  dfiesLength: 1_074,
  position: 122,
  offset: 130,
  internalLength: 334,
  decimals: 358,
  internalType: 378,
  componentType: 1_072,
  x030lLength: 249,
  fieldCount: 162,
  tableLength: 164,
  tableType: 172,
  characterWidth: 248,
});

// X030L mixes character and RAW fields, so these offsets are not half of the
// Unicode ones.
const SINGLE_BYTE_LAYOUT: DdicRowLayout = Object.freeze({
  dfiesLength: 537,
  position: 61,
  offset: 65,
  internalLength: 167,
  decimals: 179,
  internalType: 189,
  componentType: 536,
  x030lLength: 143,
  fieldCount: 89,
  tableLength: 91,
  tableType: 99,
  characterWidth: 142,
});

function ddicRowLayout(text: RfcTextCodec): DdicRowLayout {
  return text.characterBytes === 1 ? SINGLE_BYTE_LAYOUT : UNICODE_LAYOUT;
}

const MAX_DDIC_STRUCTURE_FIELDS = 9_999;

function metadataName(value: string, path: string): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 30 ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new RangeError(
      `${path} must contain 1..30 characters without controls`,
    );
  }
  return value;
}

function sapLanguage(value: string): string {
  if (typeof value !== "string" || !/^[\x20-\x7e]$/u.test(value)) {
    throw new RangeError("DDIF language must be one printable ASCII character");
  }
  return value;
}

/**
 * Build the Note 460089 classic DDIC lookup without prior dynamic metadata.
 * `geometryCharacterBytes` asks for offsets in another character width than
 * the connection's own.
 */
export function buildDdIfFieldInfoGetRequest(
  structureName: string,
  language = "E",
  text: RfcTextCodec = UNICODE_TEXT_CODEC,
  geometryCharacterBytes: 1 | 2 = text.characterBytes,
): Buffer {
  const name = metadataName(structureName, "structureName");
  const langu = sapLanguage(language);
  return encodeCpicCutFunctionRequest({
    text,
    functionName: "DDIF_FIELDINFO_GET",
    requestedOutputs: ["DDOBJTYPE", "X030L_WA", "DFIES_TAB"],
    imports: [
      { name: "TABNAME", value: encodeAbapChar(name, 30, text) },
      { name: "LANGU", value: encodeAbapChar(langu, 1, text) },
      { name: "ALL_TYPES", value: encodeAbapChar("X", 1, text) },
      // DDIF's default follows backend/runtime context. Always request the
      // geometry used on this connection.
      { name: "UCLEN", value: Buffer.of(geometryCharacterBytes) },
    ],
  });
}

function requiredScalar(
  result: ReturnType<typeof decodeClassicRfcResult>,
  name: string,
): Buffer {
  const scalar = result.scalars.find((candidate) => candidate.name === name);
  if (scalar === undefined) {
    throw new Error(`DDIF_FIELDINFO_GET response lacks scalar ${name}`);
  }
  return scalar.value;
}

function fieldText(
  row: Buffer,
  offset: number,
  characterLength: number,
  text: RfcTextCodec,
): string {
  return decodeAbapChar(
    row.subarray(offset, offset + characterLength * text.characterBytes),
    characterLength,
    text,
  );
}

function numc(
  row: Buffer,
  offset: number,
  digits: number,
  path: string,
  text: RfcTextCodec,
): number {
  const value = fieldText(row, offset, digits, text);
  if (!/^\d+$/u.test(value)) {
    throw new Error(`${path} must contain NUMC digits`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new RangeError(`${path} exceeds the safe integer range`);
  }
  return parsed;
}

interface DecodedDfiesField extends RfcStructureField {
  readonly componentType: string;
}

/** Decode the stable DFIES prefix used by both 7.50 and 7.58. */
export function decodeDdIfDfiesRow(
  value: Uint8Array,
  text: RfcTextCodec = UNICODE_TEXT_CODEC,
): DecodedDfiesField {
  if (!(value instanceof Uint8Array)) {
    throw new TypeError("DFIES row expects Uint8Array bytes");
  }
  const byteLength = intrinsicUint8ArrayByteLength(value);
  const layout = ddicRowLayout(text);
  if (
    byteLength < layout.dfiesLength ||
    byteLength % text.characterBytes !== 0
  ) {
    throw new RangeError(
      `DFIES row must contain at least ${layout.dfiesLength} ` +
        `${text.characterBytes === 2 ? "even " : ""}bytes; ` +
        `received ${byteLength}`,
    );
  }
  // Later releases append fields to DFIES. Only retain the stable prefix that
  // this decoder consumes, so a maximum-size CPIC row cannot trigger a second
  // maximum-size copy.
  const row = Buffer.from(
    intrinsicUint8ArrayView(value, "DFIES row").subarray(
      0,
      layout.dfiesLength,
    ),
  );
  const tableName = fieldText(row, 0, 30, text);
  const fieldName = fieldText(row, 30 * text.characterBytes, 30, text);
  const position = numc(row, layout.position, 4, "DFIES.POSITION", text);
  const offset = numc(row, layout.offset, 6, "DFIES.OFFSET", text);
  const internalLength = numc(
    row,
    layout.internalLength,
    6,
    "DFIES.INTLEN",
    text,
  );
  const decimals = numc(row, layout.decimals, 6, "DFIES.DECIMALS", text);
  const exid = fieldText(row, layout.internalType, 1, text);
  const componentType = fieldText(row, layout.componentType, 1, text);
  if (tableName.length === 0 || fieldName.length === 0 || exid.length !== 1) {
    throw new Error("DFIES row contains an empty table, field, or INTTYPE");
  }
  if (position < 1) {
    throw new Error("DFIES row contains an invalid position");
  }
  return Object.freeze({
    tableName,
    fieldName,
    position,
    offset,
    internalLength,
    decimals,
    exid,
    componentType,
  });
}

/**
 * Return the row type of a table type, or undefined for any other object.
 * DDIF_FIELDINFO_GET lists no fields for a table type, so its row type has to
 * be looked up next.
 */
export function detectDdIfTableTypeRowName(
  typeName: string,
  fields: readonly CpicField[],
  text: RfcTextCodec = UNICODE_TEXT_CODEC,
): string | undefined {
  const result = decodeClassicRfcResult(fields, text);
  if (decodeAbapChar(requiredScalar(result, "DDOBJTYPE"), undefined, text) !== "TTYP") {
    return undefined;
  }
  const value = requiredScalar(result, "X030L_WA");
  const layout = ddicRowLayout(text);
  if (value.byteLength < layout.x030lLength) {
    throw new RangeError(
      `DDIF_FIELDINFO_GET X030L_WA must contain at least ` +
        `${layout.x030lLength} bytes`,
    );
  }
  if (value[layout.characterWidth] !== text.characterBytes) {
    throw new Error("DDIF_FIELDINFO_GET table type has inconsistent character width");
  }
  const returnedName = fieldText(value, 0, 30, text);
  if (returnedName !== typeName) {
    throw new Error(
      `DDIF_FIELDINFO_GET X030L_WA belongs to ${returnedName}; ` +
        `expected ${typeName}`,
    );
  }
  const rowName = fieldText(value, layout.tableType + 2 * text.characterBytes, 30, text);
  if (rowName.length === 0 || rowName === typeName) {
    throw new Error(`table type ${typeName} has no structured row type`);
  }
  return metadataName(rowName, "table type row name");
}

function x030lGeometry(
  value: Buffer,
  structureName: string,
  text: RfcTextCodec,
): Readonly<{ byteLength: number; fieldCount: number }> {
  const layout = ddicRowLayout(text);
  if (value.byteLength < layout.x030lLength) {
    throw new RangeError(
      `DDIF_FIELDINFO_GET X030L_WA must contain at least ` +
        `${layout.x030lLength} bytes`,
    );
  }
  const returnedName = fieldText(value, 0, 30, text);
  if (returnedName !== structureName) {
    throw new Error(
      `DDIF_FIELDINFO_GET X030L_WA belongs to ${returnedName}; ` +
        `expected ${structureName}`,
    );
  }
  const fieldCount = value.readUInt16BE(layout.fieldCount);
  const byteLength = value.readUInt32BE(layout.tableLength);
  const tableType = fieldText(value, layout.tableType, 1, text);
  const characterBytes = value.readUInt8(layout.characterWidth);
  if (characterBytes !== text.characterBytes) {
    throw new Error(
      `DDIF_FIELDINFO_GET selected unsupported character width ` +
        `${characterBytes}`,
    );
  }
  if (fieldCount > MAX_DDIC_STRUCTURE_FIELDS) {
    throw new RangeError(
      `DDIF_FIELDINFO_GET field count exceeds ${MAX_DDIC_STRUCTURE_FIELDS}`,
    );
  }
  if (tableType === "L") {
    throw new Error(
      "DDIF_FIELDINFO_GET returned a table/vector type; a flat structure was required",
    );
  }
  return Object.freeze({ byteLength, fieldCount });
}

/** Normalize the classic DDIF response into the invocation codec descriptor. */
export function decodeDdIfFieldInfoGetResult(
  structureName: string,
  fields: readonly CpicField[],
  text: RfcTextCodec = UNICODE_TEXT_CODEC,
): RfcStructureDefinition {
  const name = metadataName(structureName, "structureName");
  const result = decodeClassicRfcResult(fields, text);
  const objectKind = decodeAbapChar(
    requiredScalar(result, "DDOBJTYPE"),
    undefined,
    text,
  );
  if (objectKind.length === 0) {
    throw new Error("DDIF_FIELDINFO_GET returned an initial DDOBJTYPE");
  }
  if (objectKind === "DTEL" || objectKind === "TTYP") {
    throw new Error(
      `DDIF_FIELDINFO_GET returned unsupported DDIC object kind ${objectKind}`,
    );
  }
  const x030l = requiredScalar(result, "X030L_WA");
  const geometry = x030lGeometry(x030l, name, text);
  const byteLength = geometry.byteLength;
  const table = result.tables.find((candidate) => candidate.name === "DFIES_TAB");
  if (table === undefined) {
    throw new Error("DDIF_FIELDINFO_GET response lacks DFIES_TAB");
  }
  if (table.rows.length > MAX_DDIC_STRUCTURE_FIELDS) {
    throw new RangeError(
      `DDIF_FIELDINFO_GET field count exceeds ${MAX_DDIC_STRUCTURE_FIELDS}`,
    );
  }
  if (geometry.fieldCount !== table.rows.length) {
    throw new Error(
      `DDIF_FIELDINFO_GET X030L_WA advertises ${geometry.fieldCount} fields; ` +
        `DFIES_TAB contains ${table.rows.length}`,
    );
  }
  const decoded = table.rows.map((row) => decodeDdIfDfiesRow(row, text));
  const names = new Set<string>();
  let previousEnd = 0;
  const normalized: RfcStructureField[] = [];
  for (let index = 0; index < decoded.length; index += 1) {
    const field = decoded[index]!;
    if (field.tableName !== name) {
      throw new Error(
        `DFIES ${field.fieldName} belongs to ${field.tableName}; expected ${name}`,
      );
    }
    if (field.position !== index + 1) {
      throw new Error(
        `DFIES ${field.fieldName} has position ${field.position}; expected ${index + 1}`,
      );
    }
    // SAP Note 1691982's DDIF consumer treats both "E" and the initial value
    // as elementary. The initial form is emitted for structure components
    // declared directly with a built-in DDIC type. Composite markers remain
    // fail-closed, and validateClassicStructureCodec below still validates
    // each elementary field's type, length, decimals, offsets, and geometry.
    if (field.componentType !== "" && field.componentType !== "E") {
      throw new Error(
        `DFIES ${name}.${field.fieldName} has unsupported component type ` +
          `${field.componentType || "<initial>"}`,
      );
    }
    if (names.has(field.fieldName)) {
      throw new Error(`DFIES contains duplicate field ${field.fieldName}`);
    }
    if (field.offset < previousEnd) {
      throw new Error(`DFIES ${field.fieldName} overlaps its preceding field`);
    }
    const end = field.offset + field.internalLength;
    if (!Number.isSafeInteger(end) || end > byteLength) {
      throw new Error(
        `DFIES ${field.fieldName} ends at ${end} beyond structure length ${byteLength}`,
      );
    }
    names.add(field.fieldName);
    previousEnd = end;
    normalized.push(Object.freeze({
      tableName: field.tableName,
      fieldName: field.fieldName,
      position: field.position,
      offset: field.offset,
      internalLength: field.internalLength,
      decimals: field.decimals,
      exid: field.exid,
    }));
  }
  return validateClassicStructureCodec(Object.freeze({
    name,
    byteLength,
    fields: Object.freeze(normalized),
    ...(text.characterBytes === 1 ? { characterBytes: 1 as const } : {}),
  }), name);
}
