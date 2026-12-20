import { intrinsicUint8ArrayView } from "../protocol/bytes.js";
import {
  decodeAbapChar,
  decodeClassicRfcResult,
  encodeAbapChar,
  type ClassicRfcResult,
} from "../protocol/classic-rfc.js";
import {
  encodeCpicCutFunctionRequest,
  type CpicField,
} from "../protocol/cpic.js";
import type { RfcTextCodec } from "../protocol/text-codec.js";
import type { RfcFunctionInterface } from "./rfc-function-interface.js";

/**
 * SAP_BASIS 7.00 has no RFC_METADATA_GET. This module assembles the same rows
 * from the lookups that release does have: RFC_GET_FUNCTION_INTERFACE,
 * DDIF_FIELDINFO_GET and RFC_GET_NAMETAB. The result goes through the ordinary
 * RFC_METADATA_GET normalizers, which own every consistency check and limit.
 *
 * Only partners with one-byte characters are known to need it, so the row
 * layouts below are the one-byte ones. They were read from the DDIC.
 */

const DFIES = Object.freeze({
  byteLength: 669,
  fieldName: 30,
  offset: 65,
  typeName: 101,
  internalLength: 167,
  decimals: 179,
  dataType: 185,
  internalType: 189,
  description: 341,
  componentType: 536,
  longFieldName: 537,
});

const X030L = Object.freeze({
  byteLength: 143,
  createdAt: 47,
  fieldCount: 89,
  tableLength: 91,
  rowTypeName: 101,
  characterWidth: 142,
});

const X031L = Object.freeze({
  byteLength: 239,
  length: 43,
  decimals: 51,
  dataType: 115,
  internalType: 119,
});

/** One function call can refer to this many DDIC types at most. */
const MAX_CLASSIC_METADATA_TYPES = 1_024;

/** Width used for a reference to a table, in either character width. */
const TABLE_REFERENCE_LENGTH = 8;

type MetadataRow = Readonly<Record<string, string | number>>;

/** Rows in the shape of the RFC_METADATA_GET tables. */
export interface ClassicMetadataGetOutput {
  readonly FUNCTIONNAMES: readonly MetadataRow[];
  readonly PARAMETERS: readonly MetadataRow[];
  readonly DATATYPESCONT: readonly MetadataRow[];
  readonly INDIRECTTYPES: readonly MetadataRow[];
  readonly FUNC_ERRORS: readonly MetadataRow[];
  readonly DD_ERRORS: readonly MetadataRow[];
}

/** The partner lookups; each resolves to undefined for an unknown object. */
export interface ClassicMetadataLookups {
  readonly text: RfcTextCodec;
  /** DDIF_FIELDINFO_GET with the geometry for one character width. */
  fieldInfo(
    typeName: string,
    characterBytes: 1 | 2,
  ): Promise<readonly CpicField[] | undefined>;
  /** RFC_GET_NAMETAB, used only for tables with elementary rows. */
  nametab(typeName: string): Promise<readonly CpicField[] | undefined>;
}

interface ClassicField {
  readonly name: string;
  readonly path: string;
  readonly typeName: string;
  readonly componentType: string;
  readonly dataType: string;
  readonly internalType: string;
  readonly description: string;
  readonly decimals: number;
  readonly offset: number;
  readonly length: number;
}

interface ClassicType {
  readonly kind: string;
  readonly createdAt: string;
  readonly byteLength: number;
  readonly rowTypeName: string;
  readonly fields: readonly ClassicField[];
}

interface ResolvedType {
  readonly kind: "structure" | "table" | "elementary";
  readonly createdAt: string;
  readonly nucLength: number;
  readonly ucLength: number;
  /** Components at every depth, by their full path. */
  readonly fields: ReadonlyMap<string, ClassicField>;
}

/** Build the RFC_GET_NAMETAB lookup for the row of an elementary table type. */
export function buildRfcGetNametabRequest(
  typeName: string,
  text: RfcTextCodec,
): Buffer {
  return encodeCpicCutFunctionRequest({
    text,
    functionName: "RFC_GET_NAMETAB",
    requestedOutputs: ["NAMETAB"],
    imports: [{ name: "TABNAME", value: encodeAbapChar(typeName, 30, text) }],
  });
}

/** RFC_METADATA_GET rows for one function, without its DDIC types. */
export function classicFunctionMetadataOutput(
  metadata: RfcFunctionInterface,
): ClassicMetadataGetOutput {
  const parameter = (row: MetadataRow): MetadataRow => Object.freeze({
    FUNCNAME: metadata.name,
    PARAMCLASS: "X",
    PARAMETER: "",
    TABNAME: "",
    FIELDNAME: "",
    EXID: "",
    POSITION: 0,
    OFFSET: 0,
    INTLENGTH: 0,
    DECIMALS: 0,
    DEFAULT: "",
    PARAMTEXT: "",
    OPTIONAL: "",
    ...row,
  });
  return Object.freeze({
    FUNCTIONNAMES: Object.freeze([Object.freeze({
      FUNCTIONNAME: metadata.name,
      BASXML_SUPPORTED: metadata.remoteBasxmlSupported ? "X" : "",
      // This release does not report when a function was changed.
      UDAT: "00000000",
      UTIME: "000000",
    })]),
    PARAMETERS: Object.freeze([
      ...metadata.parameters.map((value) => parameter({
        PARAMCLASS: value.parameterClass,
        PARAMETER: value.parameterName,
        TABNAME: value.tableName,
        FIELDNAME: value.fieldName,
        EXID: value.exid,
        POSITION: value.position,
        OFFSET: value.offset,
        INTLENGTH: value.internalLength,
        DECIMALS: value.decimals,
        DEFAULT: value.defaultValue,
        PARAMTEXT: value.parameterText,
        OPTIONAL: value.optional ? "X" : "",
      })),
      ...metadata.exceptions.map((name) => parameter({ PARAMETER: name })),
    ]),
    DATATYPESCONT: Object.freeze([]),
    INDIRECTTYPES: Object.freeze([]),
    FUNC_ERRORS: Object.freeze([]),
    DD_ERRORS: Object.freeze([]),
  });
}

/** RFC_METADATA_GET rows for one function and every DDIC type it refers to. */
export async function loadClassicRecursiveMetadataOutput(
  metadata: RfcFunctionInterface,
  lookups: ClassicMetadataLookups,
): Promise<ClassicMetadataGetOutput> {
  const types = new ClassicTypeClosure(lookups);
  const indirect = new Map<string, MetadataRow>();
  for (const parameter of metadata.parameters) {
    const { tableName, fieldName, exid } = parameter;
    // An elementary parameter typed by a data element or a built-in type is
    // already complete.
    if (tableName === "" || (fieldName === "" && !isComposite(exid))) continue;
    const owner = await types.resolve(tableName);
    if (owner === undefined || !fieldName.includes("-")) continue;
    const target = owner.fields.get(fieldName);
    if (target === undefined || target.typeName === "") {
      types.reportError(tableName, fieldName);
      continue;
    }
    if (isComposite(target.internalType)) {
      await types.resolve(target.typeName);
    } else {
      types.addElementaryField(owner, target);
    }
    indirect.set(`${tableName}\u0000${fieldName}`, Object.freeze({
      TABNAME: tableName,
      FIELDNAME: fieldName,
      FIELDTYPE: target.typeName,
    }));
  }
  return Object.freeze({
    ...classicFunctionMetadataOutput(metadata),
    DATATYPESCONT: types.rows(),
    INDIRECTTYPES: Object.freeze([...indirect.values()]),
    DD_ERRORS: types.errors(),
  });
}

/** RFC_METADATA_GET rows for one structure. */
export async function loadClassicStructureMetadataOutput(
  structureName: string,
  lookups: ClassicMetadataLookups,
): Promise<Pick<ClassicMetadataGetOutput, "DATATYPESCONT" | "DD_ERRORS">> {
  const types = new ClassicTypeClosure(lookups);
  await types.resolve(structureName);
  return Object.freeze({
    DATATYPESCONT: types.rows(),
    DD_ERRORS: types.errors(),
  });
}

function isComposite(internalType: string): boolean {
  return internalType === "u" || internalType === "v" || internalType === "h";
}

/** Width of one value after its characters take two bytes each. */
function unicodeLength(internalType: string, length: number): number {
  return ["C", "N", "D", "T"].includes(internalType) ? length * 2 : length;
}

class ClassicTypeClosure {
  readonly #lookups: ClassicMetadataLookups;
  readonly #resolved = new Map<string, ResolvedType | undefined>();
  /** Type rows stay grouped, as RFC_METADATA_GET returns them. */
  readonly #rows = new Map<string, readonly MetadataRow[]>();
  readonly #errors: MetadataRow[] = [];

  constructor(lookups: ClassicMetadataLookups) {
    this.#lookups = lookups;
  }

  rows(): readonly MetadataRow[] {
    return Object.freeze([...this.#rows.values()].flat());
  }

  errors(): readonly MetadataRow[] {
    return Object.freeze([...this.#errors]);
  }

  reportError(typeName: string, fieldName = ""): void {
    this.#errors.push(Object.freeze({
      TABNAME: typeName,
      FIELDNAME: fieldName,
      EXCEPTION: "NOT_FOUND",
      EXCEPTION_TEXT: "",
    }));
  }

  /** Load a type and everything below it. Cycles end at the pending entry. */
  async resolve(typeName: string): Promise<ResolvedType | undefined> {
    const pending = [typeName];
    while (pending.length > 0) {
      const name = pending.pop()!;
      if (this.#resolved.has(name)) continue;
      for (const next of await this.#load(name)) {
        if (!this.#resolved.has(next)) pending.push(next);
      }
    }
    return this.#resolved.get(typeName);
  }

  /** Add the anonymous row of a data element reached through a nested path. */
  addElementaryField(owner: ResolvedType, field: ClassicField): void {
    if (this.#rows.has(field.typeName)) return;
    this.#rows.set(field.typeName, Object.freeze([typeRow(field.typeName, {
      COMPTYPE: field.componentType,
      DATATYPE: field.dataType,
      DESCRIPTION: field.description,
      DECIMALS: field.decimals,
      INTTYPE: field.internalType,
      INTLEN: field.length,
      INTLEN_UC: unicodeLength(field.internalType, field.length),
      TIMESTAMP: owner.createdAt,
    })]));
  }

  async #load(typeName: string): Promise<readonly string[]> {
    if (this.#resolved.size >= MAX_CLASSIC_METADATA_TYPES) {
      throw new RangeError(
        `recursive RFC metadata refers to more than ` +
          `${MAX_CLASSIC_METADATA_TYPES} DDIC types`,
      );
    }
    const nuc = await this.#read(typeName, 1);
    if (nuc === undefined) {
      this.#resolved.set(typeName, undefined);
      this.reportError(typeName);
      return [];
    }
    if (nuc.kind === "DTEL") {
      this.#resolved.set(typeName, Object.freeze({
        kind: "elementary",
        createdAt: nuc.createdAt,
        nucLength: 0,
        ucLength: 0,
        fields: new Map(),
      }));
      return [];
    }
    return nuc.kind === "TTYP"
      ? this.#loadTable(typeName, nuc)
      : this.#loadStructure(typeName, nuc);
  }

  async #loadStructure(
    typeName: string,
    nuc: ClassicType,
  ): Promise<readonly string[]> {
    const uc = await this.#read(typeName, 2);
    if (
      uc === undefined || uc.fields.length !== nuc.fields.length ||
      nuc.fields.some((field, index) =>
        field.path !== uc.fields[index]!.path ||
        field.internalType !== uc.fields[index]!.internalType)
    ) {
      failType(typeName, "differs between its character widths");
    }
    const fields = new Map<string, ClassicField>();
    const rows: MetadataRow[] = [];
    const next: string[] = [];
    for (const [index, field] of nuc.fields.entries()) {
      if (fields.has(field.path)) failType(typeName, "repeats a component");
      fields.set(field.path, field);
      // The components of a nested structure are listed inline after it. They
      // belong to its own type, which is loaded separately.
      if (field.path.includes("-")) continue;
      if (isComposite(field.internalType)) {
        if (field.typeName === "") failType(typeName, "has an unnamed component type");
        next.push(field.typeName);
      }
      const wide = uc.fields[index]!;
      rows.push(typeRow(typeName, {
        FIELDNAME: field.name,
        COMPTYPE: field.componentType,
        FIELDTYPE: field.typeName,
        DATATYPE: field.dataType,
        TABLENGTH: nuc.byteLength,
        TABLENGTH_UC: uc.byteLength,
        DESCRIPTION: field.description,
        DECIMALS: field.decimals,
        INTTYPE: field.internalType,
        OFFSET: field.offset,
        OFFSET_UC: wide.offset,
        INTLEN: field.length,
        INTLEN_UC: wide.length,
        TIMESTAMP: nuc.createdAt,
      }));
    }
    this.#rows.set(typeName, Object.freeze(rows));
    this.#resolved.set(typeName, Object.freeze({
      kind: "structure",
      createdAt: nuc.createdAt,
      nucLength: nuc.byteLength,
      ucLength: uc.byteLength,
      fields,
    }));
    return next;
  }

  async #loadTable(
    typeName: string,
    table: ClassicType,
  ): Promise<readonly string[]> {
    const done = (row: MetadataRow): void => {
      this.#rows.set(typeName, Object.freeze([
        typeRow(typeName, { ...row, TIMESTAMP: table.createdAt }),
      ]));
    };
    // Publish first: a row structure may contain this very table type again.
    this.#resolved.set(typeName, Object.freeze({
      kind: "table",
      createdAt: table.createdAt,
      nucLength: TABLE_REFERENCE_LENGTH,
      ucLength: TABLE_REFERENCE_LENGTH,
      fields: new Map(),
    }));
    let next: readonly string[] = [];
    if (table.rowTypeName !== "") {
      if (!this.#resolved.has(table.rowTypeName)) {
        next = await this.#load(table.rowTypeName);
      }
      const row = this.#resolved.get(table.rowTypeName);
      // An unresolved row type is already reported, which fails the lookup.
      if (row === undefined) return [];
      if (row.kind !== "elementary") {
        done({
          FIELDTYPE: table.rowTypeName,
          DATATYPE: row.kind === "table" ? "TTYP" : "STRU",
          INTTYPE: row.kind === "table" ? "h" : "v",
          TABLENGTH: row.nucLength,
          TABLENGTH_UC: row.ucLength,
        });
        return next;
      }
    }
    const row = await this.#elementaryRow(typeName);
    done({
      FIELDTYPE: table.rowTypeName,
      DATATYPE: row.dataType,
      DECIMALS: row.decimals,
      INTTYPE: row.internalType,
      INTLEN: row.length,
      INTLEN_UC: unicodeLength(row.internalType, row.length),
    });
    return next;
  }

  async #elementaryRow(typeName: string): Promise<{
    readonly dataType: string;
    readonly internalType: string;
    readonly length: number;
    readonly decimals: number;
  }> {
    const fields = await this.#lookups.nametab(typeName);
    if (fields === undefined) failType(typeName, "has no row description");
    const text = this.#lookups.text;
    const rows = decodeClassicRfcResult(fields, text).tables
      .find((table) => table.name === "NAMETAB")?.rows;
    if (rows?.length !== 1) failType(typeName, "has no single elementary row");
    const row = fixedRow(rows[0]!, X031L.byteLength, "X031L");
    const internalType = character(row, X031L.internalType, 1, text);
    if (internalType === "" || isComposite(internalType)) {
      failType(typeName, "has no elementary row");
    }
    return Object.freeze({
      dataType: character(row, X031L.dataType, 4, text),
      internalType,
      length: row.readUInt16BE(X031L.length),
      decimals: row.readUInt8(X031L.decimals),
    });
  }

  async #read(
    typeName: string,
    characterBytes: 1 | 2,
  ): Promise<ClassicType | undefined> {
    const fields = await this.#lookups.fieldInfo(typeName, characterBytes);
    return fields === undefined
      ? undefined
      : decodeClassicType(typeName, fields, characterBytes, this.#lookups.text);
  }
}

function typeRow(typeName: string, values: MetadataRow): MetadataRow {
  return Object.freeze({
    TYPENAME: typeName,
    FIELDNAME: "",
    COMPTYPE: "",
    FIELDTYPE: "",
    DATATYPE: "",
    TABLENGTH: 0,
    TABLENGTH_UC: 0,
    DESCRIPTION: "",
    DECIMALS: 0,
    INTTYPE: "",
    OFFSET: 0,
    OFFSET_UC: 0,
    INTLEN: 0,
    INTLEN_UC: 0,
    TIMESTAMP: "",
    ...values,
  });
}

function failType(typeName: string, problem: string): never {
  throw new Error(`DDIC type ${typeName} ${problem}`);
}

function fixedRow(value: Uint8Array, byteLength: number, name: string): Buffer {
  if (value.byteLength < byteLength) {
    throw new RangeError(
      `${name} row must contain at least ${byteLength} bytes; ` +
        `received ${value.byteLength}`,
    );
  }
  return Buffer.from(intrinsicUint8ArrayView(value, `${name} row`)
    .subarray(0, byteLength));
}

function character(
  row: Buffer,
  offset: number,
  length: number,
  text: RfcTextCodec,
): string {
  return decodeAbapChar(row.subarray(offset, offset + length), length, text);
}

function digits(
  row: Buffer,
  offset: number,
  length: number,
  text: RfcTextCodec,
  path: string,
): number {
  const value = character(row, offset, length, text);
  if (!/^\d+$/u.test(value)) throw new Error(`${path} must contain NUMC digits`);
  return Number(value);
}

function scalar(result: ClassicRfcResult, name: string): Buffer {
  const value = result.scalars.find((candidate) => candidate.name === name);
  if (value === undefined) {
    throw new Error(`DDIF_FIELDINFO_GET response lacks scalar ${name}`);
  }
  return value.value;
}

function decodeClassicType(
  typeName: string,
  fields: readonly CpicField[],
  characterBytes: 1 | 2,
  text: RfcTextCodec,
): ClassicType {
  if (text.characterBytes !== 1) {
    throw new Error("classic recursive metadata requires a one-byte partner");
  }
  const result = decodeClassicRfcResult(fields, text);
  const kind = decodeAbapChar(scalar(result, "DDOBJTYPE"), undefined, text);
  if (kind === "") failType(typeName, "has no object kind");
  const header = fixedRow(scalar(result, "X030L_WA"), X030L.byteLength, "X030L");
  if (character(header, 0, 30, text) !== typeName) {
    failType(typeName, "was answered with another type");
  }
  // A table type has no geometry of its own and ignores the requested width.
  if (kind !== "TTYP" && header[X030L.characterWidth] !== characterBytes) {
    failType(typeName, "was answered in another character width");
  }
  const rows = result.tables.find((table) => table.name === "DFIES_TAB")?.rows;
  if (rows === undefined) {
    throw new Error("DDIF_FIELDINFO_GET response lacks DFIES_TAB");
  }
  if (
    kind !== "TTYP" && kind !== "DTEL" &&
    (rows.length === 0 || header.readUInt16BE(X030L.fieldCount) !== rows.length)
  ) {
    failType(typeName, "has an incomplete component list");
  }
  return Object.freeze({
    kind,
    createdAt: character(header, X030L.createdAt, 14, text),
    byteLength: header.readUInt32BE(X030L.tableLength),
    rowTypeName: kind === "TTYP"
      ? character(header, X030L.rowTypeName, 30, text)
      : "",
    fields: Object.freeze(rows.map((value): ClassicField => {
      const row = fixedRow(value, DFIES.byteLength, "DFIES");
      if (character(row, 0, 30, text) !== typeName) {
        failType(typeName, "lists a component of another type");
      }
      const name = character(row, DFIES.fieldName, 30, text);
      return Object.freeze({
        name,
        path: character(row, DFIES.longFieldName, 132, text) || name,
        typeName: character(row, DFIES.typeName, 30, text),
        componentType: character(row, DFIES.componentType, 1, text),
        dataType: character(row, DFIES.dataType, 4, text),
        internalType: character(row, DFIES.internalType, 1, text),
        description: character(row, DFIES.description, 60, text),
        decimals: digits(row, DFIES.decimals, 6, text, "DFIES.DECIMALS"),
        offset: digits(row, DFIES.offset, 6, text, "DFIES.OFFSET"),
        length: digits(row, DFIES.internalLength, 6, text, "DFIES.INTLEN"),
      });
    })),
  });
}
