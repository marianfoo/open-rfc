import { assertUnicodeScalarText } from "../values/unicode-scalar.js";

/** SAP code page of a little-endian Unicode partner. */
export const UNICODE_PARTNER_CODE_PAGE = "4103";

/**
 * Character encoding negotiated with one RFC partner.
 *
 * It covers fixed-width character data, RFC names, and error text. ABAP STRING
 * values and xRFC XML are UTF-8 for every partner and never use this codec.
 */
export interface RfcTextCodec {
  /** Four-digit SAP code page. */
  readonly codePage: string;
  /** Bytes occupied by one ABAP character. */
  readonly characterBytes: 1 | 2;
  /** Encode without padding. Unrepresentable characters are refused. */
  readonly encode: (value: string, path: string) => Buffer;
  /** Decode without removing padding. Unassigned bytes are refused. */
  readonly decode: (value: Uint8Array, path: string) => string;
}

export const UNICODE_TEXT_CODEC: RfcTextCodec = Object.freeze({
  codePage: UNICODE_PARTNER_CODE_PAGE,
  characterBytes: 2,
  encode: (value: string, path: string) => {
    assertUnicodeScalarText(value, path);
    return Buffer.from(value, "utf16le");
  },
  decode: (value: Uint8Array, path: string) => {
    if ((value.byteLength & 1) !== 0) {
      throw new RangeError(`${path} must have an even byte length`);
    }
    const decoded = Buffer.from(
      value.buffer,
      value.byteOffset,
      value.byteLength,
    ).toString("utf16le");
    assertUnicodeScalarText(decoded, path);
    return decoded;
  },
});

/**
 * Upper halves (0x80..0xff) of the admitted single-byte SAP code pages, using
 * the character set that SAP's own code page catalogue names for each.
 *
 * Every entry lists hexadecimal code points or inclusive ranges in byte order;
 * `?n` marks n unassigned bytes. The tables are embedded because TextDecoder
 * aliases several ISO labels to Windows supersets and its results depend on
 * the runtime's character data. Double-byte pages are deliberately absent: one
 * character may then occupy one or two bytes of a CHAR field, which needs
 * different width rules.
 */
const SINGLE_BYTE_CODE_PAGES: ReadonlyMap<string, string> = new Map([
  // ISO 8859-1
  ["1100",
    "80-ff"],
  // Windows-1252
  ["1160",
    "20ac ?1 201a 192 201e 2026 2020-2021 2c6 2030 160 2039 152 ?1 17d " +
    "?2 2018-2019 201c-201d 2022 2013-2014 2dc 2122 161 203a 153 ?1 " +
    "17e 178 a0-ff"],
  // ISO 8859-2
  ["1401",
    "80-a0 104 2d8 141 a4 13d 15a a7-a8 160 15e 164 179 ad 17d 17b b0 " +
    "105 2db 142 b4 13e 15b 2c7 b8 161 15f 165 17a 2dd 17e 17c 154 " +
    "c1-c2 102 c4 139 106 c7 10c c9 118 cb 11a cd-ce 10e 110 143 147 " +
    "d3-d4 150 d6-d7 158 16e da 170 dc-dd 162 df 155 e1-e2 103 e4 13a " +
    "107 e7 10d e9 119 eb 11b ed-ee 10f 111 144 148 f3-f4 151 f6-f7 " +
    "159 16f fa 171 fc-fd 163 2d9"],
  // Windows-1250
  ["1404",
    "20ac ?1 201a ?1 201e 2026 2020-2021 ?1 2030 160 2039 15a 164 17d " +
    "179 ?1 2018-2019 201c-201d 2022 2013-2014 ?1 2122 161 203a 15b " +
    "165 17e 17a a0 2c7 2d8 141 a4 104 a6-a9 15e ab-ae 17b b0-b1 2db " +
    "142 b4-b8 105 15f bb 13d 2dd 13e 17c 154 c1-c2 102 c4 139 106 c7 " +
    "10c c9 118 cb 11a cd-ce 10e 110 143 147 d3-d4 150 d6-d7 158 16e " +
    "da 170 dc-dd 162 df 155 e1-e2 103 e4 13a 107 e7 10d e9 119 eb 11b " +
    "ed-ee 10f 111 144 148 f3-f4 151 f6-f7 159 16f fa 171 fc-fd 163 " +
    "2d9"],
  // ISO 8859-5
  ["1500",
    "80-a0 401-40c ad 40e-44f 2116 451-45c a7 45e-45f"],
  // Windows-1251
  ["1504",
    "402-403 201a 453 201e 2026 2020-2021 20ac 2030 409 2039 40a 40c " +
    "40b 40f 452 2018-2019 201c-201d 2022 2013-2014 ?1 2122 459 203a " +
    "45a 45c 45b 45f a0 40e 45e 408 a4 490 a6-a7 401 a9 404 ab-ae 407 " +
    "b0-b1 406 456 491 b5-b7 451 2116 454 bb 458 405 455 457 410-44f"],
  // ISO 8859-9
  ["1610",
    "80-cf 11e d1-dc 130 15e df-ef 11f f1-fc 131 15f ff"],
  // Windows-1254
  ["1614",
    "20ac ?1 201a 192 201e 2026 2020-2021 2c6 2030 160 2039 152 ?4 " +
    "2018-2019 201c-201d 2022 2013-2014 2dc 2122 161 203a 153 ?2 178 " +
    "a0-cf 11e d1-dc 130 15e df-ef 11f f1-fc 131 15f ff"],
  // ISO 8859-7
  ["1700",
    "80-a0 2018-2019 a3 20ac 20af a6-a9 37a ab-ad ?1 2015 b0-b3 " +
    "384-386 b7 388-38a bb 38c bd 38e-3a1 ?1 3a3-3ce ?1"],
  // Windows-1253
  ["1704",
    "20ac ?1 201a 192 201e 2026 2020-2021 ?1 2030 ?1 2039 ?5 2018-2019 " +
    "201c-201d 2022 2013-2014 ?1 2122 ?1 203a ?4 a0 385-386 a3-a9 ?1 " +
    "ab-ae 2015 b0-b3 384 b5-b7 388-38a bb 38c bd 38e-3a1 ?1 3a3-3ce " +
    "?1"],
  // ISO 8859-8
  ["1800",
    "80-a0 ?1 a2-a9 d7 ab-b9 f7 bb-be ?32 2017 5d0-5ea ?2 200e-200f ?1"],
  // Windows-1255
  ["1804",
    "20ac ?1 201a 192 201e 2026 2020-2021 2c6 2030 ?1 2039 ?5 " +
    "2018-2019 201c-201d 2022 2013-2014 2dc 2122 ?1 203a ?4 a0-a3 20aa " +
    "a5-a9 d7 ab-b9 f7 bb-bf 5b0-5b9 ?1 5bb-5c3 5f0-5f4 ?7 5d0-5ea ?2 " +
    "200e-200f ?1"],
  // ISO 8859-4
  ["1900",
    "80-a0 104 138 156 a4 128 13b a7-a8 160 112 122 166 ad 17d af-b0 " +
    "105 2db 157 b4 129 13c 2c7 b8 161 113 123 167 14a 17e 14b 100 " +
    "c1-c6 12e 10c c9 118 cb 116 cd-ce 12a 110 145 14c 136 d4-d8 172 " +
    "da-dc 168 16a df 101 e1-e6 12f 10d e9 119 eb 117 ed-ee 12b 111 " +
    "146 14d 137 f4-f8 173 fa-fc 169 16b 2d9"],
  // Windows-1257
  ["1904",
    "20ac ?1 201a ?1 201e 2026 2020-2021 ?1 2030 ?1 2039 ?1 a8 2c7 b8 " +
    "?1 2018-2019 201c-201d 2022 2013-2014 ?1 2122 ?1 203a ?1 af 2db " +
    "?1 a0 ?1 a2-a4 ?1 a6-a7 d8 a9 156 ab-ae c6 b0-b7 f8 b9 157 bb-be " +
    "e6 104 12e 100 106 c4-c5 118 112 10c c9 179 116 122 136 12a 13b " +
    "160 143 145 d3 14c d5-d7 172 141 15a 16a dc 17b 17d df 105 12f " +
    "101 107 e4-e5 119 113 10d e9 17a 117 123 137 12b 13c 161 144 146 " +
    "f3 14d f5-f7 173 142 15b 16b fc 17c 17e 2d9"],
  // TIS-620
  ["8600",
    "80-9f ?1 e01-e3a ?4 e3f-e5b ?4"],
  // Windows-874
  ["8604",
    "20ac ?4 2026 ?11 2018-2019 201c-201d 2022 2013-2014 ?8 a0 e01-e3a " +
    "?4 e3f-e5b ?4"],
  // ISO 8859-6
  ["8700",
    "80-a0 ?3 a4 ?7 60c ad ?13 61b ?3 61f ?1 621-63a ?5 640-652 ?13"],
  // Windows-1256
  ["8704",
    "20ac 67e 201a 192 201e 2026 2020-2021 2c6 2030 679 2039 152 686 " +
    "698 688 6af 2018-2019 201c-201d 2022 2013-2014 6a9 2122 691 203a " +
    "153 200c-200d 6ba a0 60c a2-a9 6be ab-b9 61b bb-be 61f 6c1 " +
    "621-636 d7 637-63a 640-643 e0 644 e2 645-648 e7-eb 649-64a ee-ef " +
    "64b-64e f4 64f-650 f7 651 f9 652 fb-fc 200e-200f 6d2"],
]);

function expandUpperHalf(definition: string): readonly (string | undefined)[] {
  const result: (string | undefined)[] = [];
  for (const entry of definition.split(" ")) {
    if (entry.startsWith("?")) {
      for (let count = Number(entry.slice(1)); count > 0; count -= 1) {
        result.push(undefined);
      }
      continue;
    }
    const [first, last = first] = entry.split("-");
    const end = Number.parseInt(last!, 16);
    for (let point = Number.parseInt(first!, 16); point <= end; point += 1) {
      result.push(String.fromCharCode(point));
    }
  }
  return result;
}

function codePointText(value: string): string {
  return `U+${value.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;
}

function createSingleByteCodec(
  codePage: string,
  definition: string,
): RfcTextCodec {
  const characters: (string | undefined)[] = [];
  for (let byte = 0; byte < 0x80; byte += 1) {
    characters.push(String.fromCharCode(byte));
  }
  characters.push(...expandUpperHalf(definition));
  const bytes = new Map<string, number>();
  for (const [byte, character] of characters.entries()) {
    if (character !== undefined) bytes.set(character, byte);
  }

  return Object.freeze({
    codePage,
    characterBytes: 1,
    encode: (value: string, path: string) => {
      assertUnicodeScalarText(value, path);
      const result = Buffer.alloc(value.length);
      let offset = 0;
      for (const character of value) {
        const byte = bytes.get(character);
        if (byte === undefined) {
          throw new RangeError(
            `${path} contains ${codePointText(character)}, which SAP code ` +
              `page ${codePage} cannot represent`,
          );
        }
        result[offset] = byte;
        offset += 1;
      }
      return result;
    },
    decode: (value: Uint8Array, path: string) => {
      const result: string[] = [];
      for (const byte of value) {
        const character = characters[byte];
        if (character === undefined) {
          throw new RangeError(
            `${path} contains byte 0x${byte.toString(16)}, which SAP code ` +
              `page ${codePage} does not assign`,
          );
        }
        result.push(character);
      }
      return result.join("");
    },
  });
}

const singleByteCodecs = new Map<string, RfcTextCodec>();

/** Resolve a partner code page, or undefined when it is not supported. */
export function rfcTextCodecForCodePage(
  codePage: string,
): RfcTextCodec | undefined {
  if (codePage === UNICODE_PARTNER_CODE_PAGE) return UNICODE_TEXT_CODEC;
  const cached = singleByteCodecs.get(codePage);
  if (cached !== undefined) return cached;
  const definition = SINGLE_BYTE_CODE_PAGES.get(codePage);
  if (definition === undefined) return undefined;
  const codec = createSingleByteCodec(codePage, definition);
  singleByteCodecs.set(codePage, codec);
  return codec;
}
