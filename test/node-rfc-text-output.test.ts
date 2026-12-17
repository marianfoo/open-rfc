import assert from "node:assert/strict";
import test from "node:test";
import { projectClassicPackedOutput } from "../src/values/classic-bcd.js";

import {
  Client,
  bindClientDestinationOwnerFactory,
} from "../src/compat/node-rfc-client.js";
import {
  markConvertedOutput,
  trimNodeRfcTextOutput,
} from "../src/compat/node-rfc-text-output.js";
import type {
  DirectDestinationApplicationLease,
  DirectDestinationOwner,
} from "../src/destination/direct-destination-owner.js";

test("removes trailing whitespace from texts at every level", () => {
  const bytes = Buffer.from("a  ");
  const row = { TEXT: "b \n ", LIST: [" c\t", "   "], RAW: bytes, NUMBER: 1, BIG: 2n };
  assert.deepEqual(
    trimNodeRfcTextOutput({ TEXT: "a\r\n", ROW: row, ROWS: [row], EMPTY: "" }),
    {
      TEXT: "a",
      ROW: { TEXT: "b", LIST: [" c", ""], RAW: Buffer.from("a  "), NUMBER: 1, BIG: 2n },
      ROWS: [{ TEXT: "b", LIST: [" c", ""], RAW: Buffer.from("a  "), NUMBER: 1, BIG: 2n }],
      EMPTY: "",
    },
  );
  assert.equal(row.RAW, bytes);
});

test("keeps leading, inner, and non-ASCII whitespace", () => {
  for (const text of [" \n a", "a \n b", "a\u00a0", "a\u3000", "a\u0085", "a\u0000"]) {
    assert.equal(trimNodeRfcTextOutput(text), text);
  }
  assert.equal(trimNodeRfcTextOutput("a \t\n\v\f\r"), "a");
});

test("keeps a field called __proto__ an own property", () => {
  const output = JSON.parse('{"__proto__":"a "}') as Record<string, unknown>;
  trimNodeRfcTextOutput(output);
  assert.equal(Object.getOwnPropertyDescriptor(output, "__proto__")?.value, "a");
});

test("leaves built-in BCD modes as they are", () => {
  assert.equal(markConvertedOutput("string"), "string");
  assert.equal(markConvertedOutput("number"), "number");
});

test("Client trims its texts and keeps converter results", async (t) => {
  const converted = Object.freeze({ text: "1 " });
  const lease = Object.freeze({}) as DirectDestinationApplicationLease;
  const owner = {
    async acquireApplication() { return lease; },
    async applicationInfo() {
      return {
        localAddress: "127.0.0.1",
        peerCodePage: "4103",
        peerAcceptInfo: 0,
        generationHandle: 1,
        connectionIndex: 1,
      };
    },
    async invoke(_lease: unknown, invocation: { readonly bcd: (value: string) => unknown }) {
      return {
        ECHO: "a \n",
        ZERO: projectClassicPackedOutput("0", invocation.bcd),
        ROWS: [{ P1: invocation.bcd("1"), P2: invocation.bcd("2") }],
      };
    },
    async releaseApplication() {},
    async retire() {},
  } as unknown as DirectDestinationOwner;
  const restore = bindClientDestinationOwnerFactory({ create: () => owner });
  t.after(restore);
  const client = new Client(
    {
      ashost: "application.example.invalid",
      sysnr: "00",
      client: "100",
      user: "fixture-user",
      passwd: ["fixture", "password"].join("-"),
    },
    { bcd: (value: string) => value === "1" ? converted : `${value} ` },
  );
  await client.open();
  const result = await client.call("Z_TEXT", {}) as {
    ECHO: string; ZERO: unknown; ROWS: { P1: unknown; P2: unknown }[];
  };
  assert.equal(result.ECHO, "a");
  assert.equal(result.ZERO, " ");
  assert.equal(result.ROWS[0]!.P1, converted);
  assert.equal(result.ROWS[0]!.P2, "2 ");
  await client.close();
});
