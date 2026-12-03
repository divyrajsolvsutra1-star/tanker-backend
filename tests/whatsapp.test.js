import assert from "node:assert/strict";
import test from "node:test";
import { isSendableMobile, normalizeMobile, sendMedia } from "../src/utils/whatsapp.js";

test("normalizeMobile converts stored Indian mobiles to E.164", () => {
  // Wash entries store the bare 10 digits; the gateway wants a country code.
  assert.equal(normalizeMobile("9876543210"), "+919876543210");
  assert.equal(normalizeMobile("98765 43210"), "+919876543210");
  assert.equal(normalizeMobile("09876543210"), "+919876543210");
  assert.equal(normalizeMobile("919876543210"), "+919876543210");
  assert.equal(normalizeMobile("+91 98765-43210"), "+919876543210");
});

test("normalizeMobile keeps numbers that already carry a country code", () => {
  assert.equal(normalizeMobile("+1 415 555 2671"), "+14155552671");
  assert.equal(normalizeMobile("+971 50 123 4567"), "+971501234567");
});

test("normalizeMobile rejects anything it cannot dial", () => {
  for (const value of ["", null, undefined, "-", "12345", "notaphone", "1".repeat(16)]) {
    assert.equal(normalizeMobile(value), "", `expected "${value}" to be rejected`);
  }
  assert.equal(isSendableMobile("9876543210"), true);
  assert.equal(isSendableMobile("123"), false);
});

test("sendMedia prefers a public link and falls back to inline base64", async (t) => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), apiKey: init.headers["x-api-key"] });
    return { ok: true, json: async () => ({ success: true }) };
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const config = { apiUrl: "https://gateway.test/api", apiKey: "sk_test" };

  await sendMedia(config, {
    deviceId: "dev1",
    to: "+919876543210",
    filename: "slip.pdf",
    caption: "Wash slip",
    url: "https://api.test/api/public/receipts/abc/slip.pdf",
  });
  assert.equal(calls[0].url, "https://gateway.test/api/messages/send-media");
  assert.equal(calls[0].apiKey, "sk_test");
  assert.equal(calls[0].body.url, "https://api.test/api/public/receipts/abc/slip.pdf");
  assert.equal(calls[0].body.base64, undefined);

  await sendMedia(config, {
    deviceId: "dev1",
    to: "+919876543210",
    filename: "slip.pdf",
    base64: "JVBERi0=",
  });
  assert.equal(calls[1].body.base64, "JVBERi0=");
  assert.equal(calls[1].body.mimetype, "application/pdf");
  assert.equal(calls[1].body.url, undefined);
});

test("sendMedia refuses a call with neither a link nor a payload", async () => {
  await assert.rejects(
    () => sendMedia({ apiKey: "sk_test" }, { deviceId: "dev1", to: "+919876543210" }),
    /file URL or base64/,
  );
});

test("the gateway is not called at all without an API key", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("fetch must not be called");
  };
  try {
    await assert.rejects(
      () => sendMedia({}, { deviceId: "d", to: "+919876543210", base64: "JVBERi0=" }),
      /API key is not configured/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a gateway error surfaces the gateway's own message", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 402,
    json: async () => ({ error: "Insufficient credits" }),
  });
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  await assert.rejects(
    () =>
      sendMedia(
        { apiKey: "sk_test" },
        { deviceId: "d", to: "+919876543210", base64: "JVBERi0=" },
      ),
    /Insufficient credits/,
  );
});
