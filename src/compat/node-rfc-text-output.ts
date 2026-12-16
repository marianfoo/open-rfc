import type { ClassicBcdMode } from "../values/classic-bcd.js";

/** Characters that node-rfc removes from the end of a text: C `isspace`. */
const TRAILING_WHITESPACE = " \t\n\v\f\r";

/** Marks a value made by the caller's converter, which must stay unchanged. */
class ConvertedValue {
  constructor(readonly value: unknown) {}
}

/** Mark converter results so trimNodeRfcTextOutput can tell them from texts. */
export function markConvertedOutput(mode: ClassicBcdMode): ClassicBcdMode {
  return typeof mode === "function"
    ? (value: string) => new ConvertedValue(Reflect.apply(mode, undefined, [value]))
    : mode;
}

function trimText(value: string): string {
  let end = value.length;
  while (end > 0 && TRAILING_WHITESPACE.includes(value[end - 1]!)) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

/**
 * Remove trailing whitespace from every text of a freshly decoded result, in
 * place. Bytes and converter results are returned as they are.
 */
export function trimNodeRfcTextOutput<T>(output: T): T;
export function trimNodeRfcTextOutput(output: unknown): unknown {
  if (typeof output === "string") return trimText(output);
  if (typeof output !== "object" || output === null) return output;
  if (output instanceof ConvertedValue) return output.value;
  if (output instanceof Uint8Array) return output;
  const container = output as Record<string, unknown>;
  for (const key of Object.keys(container)) {
    const value = container[key];
    const trimmed = trimNodeRfcTextOutput(value);
    if (trimmed !== value) {
      // Not an assignment: a field may be called __proto__.
      Object.defineProperty(container, key, {
        value: trimmed, enumerable: true, configurable: true, writable: true,
      });
    }
  }
  return output;
}
