interface DirectedParameter {
  readonly parameterClass: string;
  readonly optional: boolean;
  readonly defaultValue: string;
}

/**
 * ABAP allows an IMPORTING and an EXPORTING parameter with the same name, and
 * both metadata functions report them as two rows. The NW RFC SDK exposes the
 * pair as one changing parameter. Do the same, so that every later lookup by
 * name is unambiguous.
 *
 * Returns undefined when the rows are not such a pair of the same type.
 */
export function mergeInOutParameter<T extends DirectedParameter>(
  first: T,
  second: T,
  typeKeys: readonly (keyof T)[],
): (T & { readonly parameterClass: "C" }) | undefined {
  const input = first.parameterClass === "I" ? first : second;
  const output = input === first ? second : first;
  if (
    input.parameterClass !== "I" ||
    output.parameterClass !== "E" ||
    typeKeys.some((key) => first[key] !== second[key])
  ) {
    return undefined;
  }
  return Object.freeze({ ...input, parameterClass: "C" });
}
