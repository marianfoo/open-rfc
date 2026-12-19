import assert from "node:assert/strict";
import test from "node:test";

import { DirectCpicSession } from "../src/client/direct-cpic-session.js";
import {
  RfcCoreError,
  RfcFailureCategory,
} from "../src/client/rfc-failure.js";
import { directSessionOptionsFromRfcClientOptions } from
  "../src/compat/node-rfc-client.js";
import { createProductionDirectDestinationSessionFactory } from
  "../src/destination/direct-destination-owner.js";
import type { RfcFunctionInterface } from
  "../src/metadata/rfc-function-interface.js";
import {
  ScriptedRfcPeer,
  successfulRegularFields,
  type ScriptedRegularRfcReply,
} from "./support/scripted-rfc-peer.js";

const METADATA: RfcFunctionInterface = Object.freeze({
  name: "Z_LONG_RUNNING",
  remoteBasxmlSupported: false,
  remoteCall: "R",
  updateTask: false,
  parameters: Object.freeze([]),
  exceptions: Object.freeze([]),
  resumableExceptionRowCount: 0,
});

// Long enough for the localhost logon on a loaded runner, short against the
// delayed reply below, which stands in for a function module that runs longer
// than the protocol operation timeout.
const OPERATION_TIMEOUT_MS = 400;
const SLOW_REPLY_MS = 1_200;

const slowReply: ScriptedRegularRfcReply = Object.freeze({
  kind: "delayed",
  delayMs: SLOW_REPLY_MS,
  reply: { kind: "fields" as const, fields: successfulRegularFields() },
});

async function session(
  peer: ScriptedRfcPeer,
  callResponseTimeoutMs?: number,
): Promise<DirectCpicSession> {
  const opened = await DirectCpicSession.open({
    host: "127.0.0.1",
    port: peer.port,
    applicationServerService: "sapdp00",
    operationTimeoutMs: OPERATION_TIMEOUT_MS,
    ...(callResponseTimeoutMs === undefined ? {} : { callResponseTimeoutMs }),
  });
  await opened.logonAndPing({
    client: "001",
    user: "RFCUSR",
    password: "not-a-real-password",
  });
  return opened;
}

async function coreFailure(promise: Promise<unknown>): Promise<RfcCoreError> {
  try {
    await promise;
  } catch (error) {
    assert.equal(error instanceof RfcCoreError, true);
    return error as RfcCoreError;
  }
  assert.fail("expected an RfcCoreError");
}

test("an unbounded call response waits for a function module that outlives operationTimeoutMs", async (t) => {
  const peer = await ScriptedRfcPeer.start([{ replies: [slowReply] }]);
  t.after(() => peer.close());
  const opened = await session(peer, 0);

  const output = await opened.invokeClassicWithMetadata(METADATA, {}, new Map());

  assert.deepEqual(output, {});
  assert.equal(opened.state, "authenticated");
  await opened.close();
});

test("a bounded call response still times out and retires the generation", async (t) => {
  const peer = await ScriptedRfcPeer.start([{ replies: [slowReply] }]);
  t.after(() => peer.close());
  const opened = await session(peer, 100);

  const error = await coreFailure(
    opened.invokeClassicWithMetadata(METADATA, {}, new Map()),
  );

  assert.equal(error.failure.category, RfcFailureCategory.Timeout);
  assert.equal(opened.state, "closed");
});

test("the call response timeout defaults to operationTimeoutMs", async (t) => {
  const peer = await ScriptedRfcPeer.start([{ replies: [slowReply] }]);
  t.after(() => peer.close());
  const opened = await session(peer);

  const error = await coreFailure(
    opened.invokeClassicWithMetadata(METADATA, {}, new Map()),
  );

  assert.equal(error.failure.category, RfcFailureCategory.Timeout);
});

test("the caller's abort signal still ends an unbounded call", async (t) => {
  const peer = await ScriptedRfcPeer.start([{ replies: [{ kind: "silence" }] }]);
  t.after(() => peer.close());
  const opened = await session(peer, 0);
  const controller = new AbortController();

  const pending = opened.invokeClassicWithMetadata(
    METADATA,
    {},
    new Map(),
    controller.signal,
  );
  setTimeout(() => controller.abort(), 20);
  const error = await coreFailure(pending);

  assert.equal(error.failure.category, RfcFailureCategory.Canceled);
  assert.equal(opened.state, "closed");
});

test("rejects an invalid callResponseTimeoutMs", async () => {
  for (const callResponseTimeoutMs of [Number.NaN, -1, 1.5, 0x8000_0000]) {
    await assert.rejects(
      DirectCpicSession.open({
        host: "127.0.0.1",
        port: 1,
        applicationServerService: "sapdp00",
        callResponseTimeoutMs,
      }),
      /callResponseTimeoutMs must be an integer/u,
    );
  }
  assert.throws(
    () => createProductionDirectDestinationSessionFactory({
      callResponseTimeoutMs: -1,
    }),
    /session callResponseTimeoutMs must be finite/u,
  );
});

test("node-rfc Client and Pool sessions wait for the call response without a limit", () => {
  assert.equal(
    directSessionOptionsFromRfcClientOptions(undefined).callResponseTimeoutMs,
    0,
  );
  assert.equal(
    directSessionOptionsFromRfcClientOptions({ timeout: 5 }).callResponseTimeoutMs,
    0,
  );
});
