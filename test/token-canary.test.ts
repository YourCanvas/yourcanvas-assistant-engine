import assert from "node:assert/strict";
import { test } from "node:test";
import { noVendorSecret, startStandInVendor } from "./stand-ins/vendor.ts";
import { checkAnswer } from "./support/interface.ts";
import { testClock } from "./support/clock.ts";

test("an answer, an event or a log line with a stand-in vendor's token, whole or cut, fails the test that got it", async (t) => {
  const vendor = await startStandInVendor({ now: testClock().now });
  t.after(() => vendor.close());
  const { accessToken } = vendor.claudeSignIn().claudeAiOauth;
  const { access_token } = vendor.codexSignIn().tokens;
  assert.throws(() => checkAnswer("default.get", { ok: false, error: { code: "x", message: `refused ${accessToken}` } }), /the answer of default\.get holds a token/);
  assert.throws(() => checkAnswer("event", { type: "x", data: { line: access_token.slice(-20) } }), /an event holds a token/);
  assert.throws(() => checkAnswer("default.get", { ok: true, data: { key: vendor.chatKey().slice(0, 30) } }), /holds a token/);
  assert.doesNotThrow(() => noVendorSecret(`signed in until ${new Date(0).toISOString()}`, "a log line"));
  assert.throws(() => noVendorSecret(`refreshed ${accessToken.slice(13, 40)}`, "a log line"), /a log line holds a token/);
});
