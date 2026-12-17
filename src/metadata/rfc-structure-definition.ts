import {
  decodeAbapChar,
  decodeClassicRfcResult,
  decodeRfcTableHeader,
  encodeAbapChar,
} from "../protocol/classic-rfc.js";
import { CheckedByteReader } from "../protocol/bytes.js";
import {
  CpicTag,
  encodeCpicCutFunctionRequest,
  type CpicField,
} from "../protocol/cpic.js";
import { UNICODE_TEXT_CODEC, type RfcTextCodec } from "../protocol/text-codec.js";

// Included and appended DDIC structures can repeat or skip RFC_FIELDS
// POSITION values. This normalization follows the Apache-2.0 open-rfc-go
// correction at commit 92d5d8f6e0a08ff7ac1580f461585cbde2a56939.

export const RFC_FIELDS_UNICODE_ROW_LENGTH = 138;
export const RFC_FIELDS_SINGLE_BYTE_ROW_LENGTH = 77;
const MAX_RFC_STRUCTURE_FIELDS = 20_000;

export interface RfcStructureField {
  readonly tableName: string;
  readonly fieldName: string;
  readonly position: number;
  readonly offset: number;
  readonly internalLength: number;
  readonly decimals: number;
  readonly exid: string;
}

export interface RfcStructureDefinition {
  readonly name: string;
  readonly byteLength: number;
  readonly fields: readonly RfcStructureField[];
  /**
   * Bytes per ABAP character in this geometry. Omitted for the two-byte
   * Unicode layout; a non-Unicode partner's layout is marked explicitly
   * because its offsets cannot be derived from the Unicode ones.
   */
  readonly characterBytes?: 1 | 2;
}

/** Character width of one structure layout. */
export function structureCharacterBytes(
  definition: RfcStructureDefinition,
): 1 | 2 {
  return definition.characterBytes ?? 2;
}

function rfcFieldsRowLength(text: RfcTextCodec): number {
  return text.characterBytes === 1
    ? RFC_FIELDS_SINGLE_BYTE_ROW_LENGTH
    : RFC_FIELDS_UNICODE_ROW_LENGTH;
}

/** Build the classic structure-metadata bootstrap call. */
export function buildRfcGetStructureDefinitionRequest(
  structureName: string,
  text: RfcTextCodec = UNICODE_TEXT_CODEC,
): Buffer {
  return encodeCpicCutFunctionRequest({
    text,
    functionName: "RFC_GET_STRUCTURE_DEFINITION",
    requestedOutputs: ["TABLENGTH", "FIELDS"],
    imports: [
      { name: "TABNAME", value: encodeAbapChar(structureName, 30, text) },
    ],
  });
}

/**
 * Decode one RFC_FIELDS bootstrap row.
 *
 * As with RFC_FUNINT, the row width belongs to the peer's release rather than
 * to the wire format, so bound it below by the stable prefix this decoder
 * consumes and ignore appended fields. A short row is still refused.
 */
export function decodeRfcFieldsRow(
  value: Uint8Array,
  text: RfcTextCodec = UNICODE_TEXT_CODEC,
): RfcStructureField {
  const minimumRowLength = rfcFieldsRowLength(text);
  if (value.byteLength < minimumRowLength) {
    throw new RangeError(
      `RFC_FIELDS row must contain at least ${minimumRowLength} ` +
        `bytes; received ${value.byteLength}`,
    );
  }
  const reader = new CheckedByteReader(
    value.subarray(0, minimumRowLength),
    "RFC_FIELDS row",
  );
  const character = (name: string, length: number): string =>
    decodeAbapChar(
      reader.readBytes(length * text.characterBytes, name),
      length,
      text,
    );
  const field = {
    tableName: character("TABNAME", 30),
    fieldName: character("FIELDNAME", 30),
    position: reader.readInt32LE("POSITION"),
    offset: reader.readInt32LE("OFFSET"),
    internalLength: reader.readInt32LE("INTLENGTH"),
    decimals: reader.readInt32LE("DECIMALS"),
    exid: character("EXID", 1),
  };
  reader.finish();
  if (field.tableName.length === 0 || field.fieldName.length === 0) {
    throw new Error("RFC_FIELDS row contains an empty table or field name");
  }
  if (
    field.position < 1 ||
    field.offset < 0 ||
    field.internalLength < 0 ||
    field.decimals < 0
  ) {
    throw new Error("RFC_FIELDS row contains a negative or invalid numeric property");
  }
  return field;
}

function requiredScalar(
  result: ReturnType<typeof decodeClassicRfcResult>,
  name: string,
): Buffer {
  const scalar = result.scalars.find((value) => value.name === name);
  if (scalar === undefined) {
    throw new Error(`RFC_GET_STRUCTURE_DEFINITION response lacks scalar ${name}`);
  }
  return scalar.value;
}

/**
 * Detect the distinct DDIC line structure described for a queried table type.
 * Ordinary structures return undefined; mixed row owners are malformed.
 * Some releases put one `L` row before the fields. It belongs to the table type
 * and names its line structure.
 */
export function detectRfcStructureDefinitionRowName(
  queriedName: string,
  fields: readonly CpicField[],
  text: RfcTextCodec = UNICODE_TEXT_CODEC,
): string | undefined {
  const result = decodeClassicRfcResult(fields, text);
  const fieldTable = result.tables.find((table) => table.name === "FIELDS");
  if (fieldTable === undefined || fieldTable.rows.length === 0) return undefined;
  if (fieldTable.rows.length > MAX_RFC_STRUCTURE_FIELDS) {
    throw new RangeError(
      `RFC_GET_STRUCTURE_DEFINITION FIELDS must contain at most ` +
        `${MAX_RFC_STRUCTURE_FIELDS} rows`,
    );
  }

  let rowName: string | undefined;
  for (const row of fieldTable.rows) {
    const field = decodeRfcFieldsRow(row, text);
    if (rowName === undefined) {
      rowName = field.exid === "L" && field.tableName === queriedName
        ? field.fieldName
        : field.tableName;
      if (rowName !== field.tableName) continue;
    }
    if (field.tableName !== rowName) {
      throw new Error(
        `RFC_FIELDS rows belong to multiple structures: ${rowName} and ` +
          `${field.tableName}`,
      );
    }
  }
  return rowName === queriedName ? undefined : rowName;
}

/**
 * Describe the rows of a table type under the name of that type, which is the
 * name the function metadata and the metadata repository use.
 */
export function tableTypeRowDefinition(
  typeName: string,
  row: RfcStructureDefinition,
): RfcStructureDefinition {
  return Object.freeze({
    name: typeName,
    byteLength: row.byteLength,
    ...(row.characterBytes === 1 ? { characterBytes: 1 as const } : {}),
    fields: Object.freeze(
      row.fields.map((field) => Object.freeze({ ...field, tableName: typeName })),
    ),
  });
}

/** Normalize and validate RFC_GET_STRUCTURE_DEFINITION output. */
export function decodeRfcStructureDefinitionResult(
  structureName: string,
  fields: readonly CpicField[],
  text: RfcTextCodec = UNICODE_TEXT_CODEC,
): RfcStructureDefinition {
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]!;
    if (field.tag !== CpicTag.TableName) continue;
    if (decodeAbapChar(field.value, undefined, text) !== "FIELDS") continue;
    const header = fields[index + 1];
    if (header?.tag !== CpicTag.TableHeader) continue;
    const { rowCount } = decodeRfcTableHeader(header.value);
    if (rowCount > MAX_RFC_STRUCTURE_FIELDS) {
      throw new RangeError(
        `RFC_GET_STRUCTURE_DEFINITION FIELDS must contain at most ` +
          `${MAX_RFC_STRUCTURE_FIELDS} rows`,
      );
    }
  }
  const result = decodeClassicRfcResult(fields, text);
  const lengthValue = requiredScalar(result, "TABLENGTH");
  if (lengthValue.byteLength !== 4) {
    throw new Error("RFC_GET_STRUCTURE_DEFINITION TABLENGTH must be INT4");
  }
  const byteLength = lengthValue.readInt32LE(0);
  if (byteLength < 0) {
    throw new Error("RFC_GET_STRUCTURE_DEFINITION returned negative TABLENGTH");
  }
  const fieldTable = result.tables.find((table) => table.name === "FIELDS");
  if (fieldTable === undefined) {
    throw new Error("RFC_GET_STRUCTURE_DEFINITION response lacks FIELDS table");
  }
  const minimumRowLength = rfcFieldsRowLength(text);
  if (fieldTable.rowByteLength < minimumRowLength) {
    throw new Error(
      `RFC_GET_STRUCTURE_DEFINITION FIELDS row width is ` +
        `${fieldTable.rowByteLength}; expected at least ${minimumRowLength}`,
    );
  }
  const decodedFields = fieldTable.rows.map((row, index) => {
    const field = decodeRfcFieldsRow(row, text);
    return {
      ...field,
      // POSITION is informational for included/append components and is not
      // guaranteed to be a dense 1..n sequence. The returned row order is the
      // authoritative sequence; the geometric invariants below still protect
      // the structure layout.
      position: index + 1,
    };
  });
  const names = new Set<string>();
  let previousEnd = 0;
  for (let index = 0; index < decodedFields.length; index += 1) {
    const field = decodedFields[index]!;
    if (field.tableName !== structureName) {
      throw new Error(
        `RFC_FIELDS ${field.fieldName} belongs to ${field.tableName}; ` +
          `expected ${structureName}`,
      );
    }
    if (names.has(field.fieldName)) {
      throw new Error(`RFC_FIELDS contains duplicate field ${field.fieldName}`);
    }
    if (field.offset < previousEnd) {
      throw new Error(`RFC_FIELDS ${field.fieldName} overlaps its preceding field`);
    }
    const end = field.offset + field.internalLength;
    if (!Number.isSafeInteger(end) || end > byteLength) {
      throw new Error(
        `RFC_FIELDS ${field.fieldName} ends at ${end} beyond structure length ${byteLength}`,
      );
    }
    names.add(field.fieldName);
    previousEnd = end;
  }
  return Object.freeze({
    name: structureName,
    byteLength,
    fields: Object.freeze(
      decodedFields.map((field) => Object.freeze(field)),
    ),
    ...(text.characterBytes === 1 ? { characterBytes: 1 as const } : {}),
  });
}
