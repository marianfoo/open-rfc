import {
  decodeAbapChar,
  decodeClassicRfcResult,
  decodeRfcFunintRow,
  encodeAbapChar,
  rfcFunintRowLength,
  type RfcFunintParameter,
} from "../protocol/classic-rfc.js";
import {
  encodeCpicCutFunctionRequest,
  type CpicField,
} from "../protocol/cpic.js";
import { UNICODE_TEXT_CODEC, type RfcTextCodec } from "../protocol/text-codec.js";

import { mergeInOutParameter } from "./in-out-parameter.js";

const FUNCTION_INTERFACE_OUTPUTS = [
  "REMOTE_BASXML_SUPPORTED",
  "REMOTE_CALL",
  "UPDATE_TASK",
  "PARAMS",
  "RESUMABLE_EXCEPTIONS",
] as const;

export interface RfcFunctionInterface {
  readonly name: string;
  /** False also for a release whose metadata function predates basXML. */
  readonly remoteBasxmlSupported: boolean;
  /** Empty when the partner's release does not report it. */
  readonly remoteCall: string;
  readonly updateTask: boolean;
  readonly parameters: readonly RfcFunintParameter[];
  readonly exceptions: readonly string[];
  readonly resumableExceptionRowCount: number;
}

/** Build the classic metadata bootstrap call without requiring prior metadata. */
export function buildRfcGetFunctionInterfaceRequest(
  functionName: string,
  text: RfcTextCodec = UNICODE_TEXT_CODEC,
): Buffer {
  return encodeCpicCutFunctionRequest({
    text,
    functionName: "RFC_GET_FUNCTION_INTERFACE",
    requestedOutputs: FUNCTION_INTERFACE_OUTPUTS,
    imports: [
      { name: "FUNCNAME", value: encodeAbapChar(functionName, 30, text) },
      { name: "NONE_UNICODE_LENGTH", value: encodeAbapChar("X", 1, text) },
    ],
  });
}

function requiredScalar(
  scalars: ReadonlyArray<{ readonly name: string; readonly value: Buffer }>,
  name: string,
): Buffer {
  const result = scalars.find((scalar) => scalar.name === name);
  if (result === undefined) {
    throw new Error(`RFC_GET_FUNCTION_INTERFACE response lacks scalar ${name}`);
  }
  return result.value;
}

function flag(value: Uint8Array, name: string, text: RfcTextCodec): boolean {
  const decoded = decodeAbapChar(value, 1, text);
  if (decoded !== "" && decoded !== "X") {
    throw new Error(`${name} contains unsupported flag value ${decoded}`);
  }
  return decoded === "X";
}

/** Normalize a successful RFC_GET_FUNCTION_INTERFACE classic response. */
export function decodeRfcFunctionInterfaceResult(
  functionName: string,
  fields: readonly CpicField[],
  text: RfcTextCodec = UNICODE_TEXT_CODEC,
): RfcFunctionInterface {
  const result = decodeClassicRfcResult(fields, text);
  const params = result.tables.find((table) => table.name === "PARAMS");
  if (params === undefined) {
    throw new Error("RFC_GET_FUNCTION_INTERFACE response lacks PARAMS table");
  }
  // `rowByteLength` is the first row's own width, or the declared width when
  // the table is empty. Both grow with the peer's release - a 404-byte
  // declaration is already evidenced - so bound the width below by the stable
  // prefix the row decoder consumes instead of pinning it. Narrower rows are
  // still refused. This replaces an explicit 402/404 exception that only held
  // for an empty table; a populated table on the same release would have
  // failed every metadata lookup.
  const minimumRowLength = rfcFunintRowLength(text);
  if (params.rowByteLength < minimumRowLength) {
    throw new Error(
      `RFC_GET_FUNCTION_INTERFACE PARAMS row width is ${params.rowByteLength}; ` +
        `expected at least ${minimumRowLength}`,
    );
  }
  const resumableExceptions = result.tables.find(
    (table) => table.name === "RESUMABLE_EXCEPTIONS",
  );
  // On SAP_BASIS 7.00 the function itself has no other output than PARAMS, so
  // all the requested ones are missing together. That release has neither
  // basXML nor resumable exceptions. A reply that lacks only some is malformed.
  const onlyParams = resumableExceptions === undefined &&
    result.scalars.length === 0 && result.tables.length === 1;
  if (resumableExceptions === undefined && !onlyParams) {
    throw new Error(
      "RFC_GET_FUNCTION_INTERFACE response lacks RESUMABLE_EXCEPTIONS table",
    );
  }

  const rows = params.rows.map((row) => decodeRfcFunintRow(row, text));
  const parameters: RfcFunintParameter[] = [];
  const positions = new Map<string, number>();
  for (const parameter of rows) {
    if (parameter.parameterClass === "X") continue;
    const position = positions.get(parameter.parameterName);
    if (position !== undefined) {
      const merged = mergeInOutParameter(parameters[position]!, parameter, [
        "exid",
        "tableName",
        "fieldName",
        "internalLength",
        "decimals",
      ]);
      if (merged === undefined) {
        throw new Error(`RFC_GET_FUNCTION_INTERFACE returned duplicate parameter ${parameter.parameterName}`);
      }
      parameters[position] = merged;
      continue;
    }
    positions.set(parameter.parameterName, parameters.length);
    parameters.push(Object.freeze(parameter));
  }
  const exceptions = rows
    .filter((parameter) => parameter.parameterClass === "X")
    .map((parameter) => parameter.parameterName);
  return Object.freeze({
    name: functionName,
    remoteBasxmlSupported: !onlyParams && flag(
      requiredScalar(result.scalars, "REMOTE_BASXML_SUPPORTED"),
      "REMOTE_BASXML_SUPPORTED",
      text,
    ),
    remoteCall: onlyParams ? "" : decodeAbapChar(
      requiredScalar(result.scalars, "REMOTE_CALL"),
      1,
      text,
    ),
    updateTask: !onlyParams && flag(
      requiredScalar(result.scalars, "UPDATE_TASK"),
      "UPDATE_TASK",
      text,
    ),
    parameters: Object.freeze(parameters),
    exceptions: Object.freeze(exceptions),
    resumableExceptionRowCount: resumableExceptions?.rows.length ?? 0,
  });
}
