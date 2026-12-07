import assert from "node:assert/strict";
import test from "node:test";
import { ReceiptShare } from "../src/models/receipt-share.model.js";
import { Settings } from "../src/models/settings.model.js";
import { WashEntry } from "../src/models/wash-entry.model.js";
import { shareWashEntryReceipt } from "../src/controllers/whatsapp.controller.js";
import { validateCertificateVerification } from "../src/controllers/wash.controller.js";

/** A minimal PDF, which is all the controller checks the payload is. */
const PDF_BASE64 = Buffer.from("%PDF-1.4\n%%EOF\n", "latin1").toString("base64");

const ENTRY = {
  _id: "entry1",
  entryNumber: "TW-20261203-00005",
  driverName: "Bhavdip",
  driverMobileNumber: "9876543210",
  employeeIds: ["emp1"],
  customerId: { name: "SolvSutra", mobileNumber: "9000000001" },
  vehicleId: { vehicleNumber: "GJ-05-MH-2009" },
};

/**
 * Replaces the model and network calls the controller reaches for, so a share
 * can be exercised end to end without a database or a real WhatsApp send.
 *
 * @param sendDelayMs how long each gateway send takes, for timing assertions.
 * @param failFor a number whose send should fail, to check isolation.
 */
function stub(t, { settings = {}, sendDelayMs = 0, failFor = null, entry = ENTRY } = {}) {
  const sends = [];
  const originals = {
    settingsFindOne: Settings.findOne,
    washFindById: WashEntry.findById,
    shareCreate: ReceiptShare.create,
    fetch: globalThis.fetch,
  };
  t.after(() => {
    Settings.findOne = originals.settingsFindOne;
    WashEntry.findById = originals.washFindById;
    ReceiptShare.create = originals.shareCreate;
    globalThis.fetch = originals.fetch;
  });

  const stored = {
    whatsapp: {
      enabled: true,
      apiUrl: "https://gateway.test/api",
      apiKey: "sk_test_key",
      deviceId: "device1",
      companyNumber: "9111111111",
      ...settings,
    },
    business: { phone: "9111111111" },
  };
  Settings.findOne = ({ key }) => ({ lean: async () => ({ value: stored[key] ?? {} }) });

  const chain = { populate() { return this; }, lean: async () => entry };
  WashEntry.findById = () => chain;
  ReceiptShare.create = async (doc) => ({ ...doc, _id: "share1" });

  globalThis.fetch = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : {};
    if (String(url).endsWith("/devices")) {
      return { ok: true, json: async () => [{ _id: "autodevice", status: "verified" }] };
    }
    sends.push({ at: Date.now(), to: body.to, body });
    if (sendDelayMs) await new Promise((resolve) => setTimeout(resolve, sendDelayMs));
    if (failFor && body.to === failFor) {
      return { ok: false, status: 400, json: async () => ({ error: "Number not on WhatsApp" }) };
    }
    return {
      ok: true,
      json: async () => ({ success: true, whatsappMessageId: `msg_${body.to}`, remainingCredits: 7 }),
    };
  };

  return { sends };
}

/** Runs the controller and resolves with whatever it sent to the client. */
function callShare(body = {}, auth = { _id: "user1" }) {
  const req = {
    params: { id: "entry1" },
    body: { pdfBase64: PDF_BASE64, receiptFormat: "thermal", ...body },
    auth,
  };
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(payload) { resolve({ status: this.statusCode, payload }); return this; },
    };
    shareWashEntryReceipt(req, res, reject);
  });
}

test("sends to the company and the driver at the same time, not one after another", async (t) => {
  const { sends } = stub(t, { sendDelayMs: 300 });

  const startedAt = Date.now();
  const { status, payload } = await callShare({ targets: ["company", "driver"] });
  const elapsed = Date.now() - startedAt;

  assert.equal(status, 200);
  assert.equal(payload.sent, 2);
  assert.equal(payload.attempted, 2);
  assert.deepEqual(
    sends.map((s) => s.to).sort(),
    ["+919111111111", "+919876543210"],
  );
  // Sequentially this would take 600ms+; overlapping keeps it near one send.
  assert.ok(elapsed < 550, `two sends took ${elapsed}ms, expected them to overlap`);
});

test("one bad number does not stop the other from going out", async (t) => {
  stub(t, { failFor: "+919876543210" });

  const { status, payload } = await callShare({ targets: ["company", "driver"] });

  assert.equal(status, 200);
  assert.equal(payload.sent, 1);
  const company = payload.recipients.find((r) => r.target === "company");
  const driver = payload.recipients.find((r) => r.target === "driver");
  assert.equal(company.sent, true);
  assert.equal(company.messageId, "msg_+919111111111");
  assert.equal(driver.sent, false);
  assert.match(driver.error, /Number not on WhatsApp/);
});

test("only the chosen recipient is messaged", async (t) => {
  const { sends } = stub(t);

  const { payload } = await callShare({ targets: ["driver"] });

  assert.equal(sends.length, 1);
  assert.equal(sends[0].to, "+919876543210");
  assert.equal(payload.sent, 1);
});

test("sends to the saved number for a company customer", async (t) => {
  const { sends } = stub(t, {
    entry: {
      ...ENTRY,
      customerId: { ...ENTRY.customerId, customerType: "company" },
    },
  });

  const { status, payload } = await callShare({ targets: ["customer"] });

  assert.equal(status, 200);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].to, "+919000000001");
  assert.equal(payload.recipients[0].label, "Company customer (SolvSutra)");
});

test("sends to the saved number for an individual customer", async (t) => {
  const { sends } = stub(t, {
    entry: {
      ...ENTRY,
      customerId: { ...ENTRY.customerId, customerType: "individual" },
    },
  });

  const { status, payload } = await callShare({ targets: ["customer"] });

  assert.equal(status, 200);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].to, "+919000000001");
  assert.equal(payload.recipients[0].label, "Individual customer (SolvSutra)");
});

test("the PDF goes inline and is encoded once for every recipient", async (t) => {
  const { sends } = stub(t);

  await callShare({ targets: ["company", "driver"], filename: "wash slip #5.pdf" });

  for (const send of sends) {
    assert.equal(send.body.base64, PDF_BASE64);
    assert.equal(send.body.mimetype, "application/pdf");
    assert.equal(send.body.url, undefined);
    // The filename is sanitised before it reaches the gateway.
    assert.equal(send.body.filename, "wash slip _5.pdf");
    assert.equal(send.body.deviceId, "device1");
  }
});

test("a driver with no mobile is reported rather than silently skipped", async (t) => {
  stub(t, { entry: { ...ENTRY, driverMobileNumber: "", vehicleId: { vehicleNumber: "GJ-05" } } });

  const { status, payload } = await callShare({ targets: ["company", "driver"] });

  assert.equal(status, 200);
  assert.equal(payload.sent, 1);
  const driver = payload.recipients.find((r) => r.target === "driver");
  assert.equal(driver.sent, false);
  assert.match(driver.error, /No valid mobile number/);
});

test("a rejected PDF never reaches the gateway", async (t) => {
  const { sends } = stub(t);

  await assert.rejects(
    () => callShare({ pdfBase64: Buffer.from("not a pdf").toString("base64") }),
    /could not be read/,
  );
  assert.equal(sends.length, 0);
});

test("an unverified cleaning certificate cannot be shared", async (t) => {
  const { sends } = stub(t);

  await assert.rejects(
    () => callShare({ receiptFormat: "certificate", targets: ["company"] }),
    /Verify the cleaning certificate/,
  );
  assert.equal(sends.length, 0);
});

test("certificate verification requires all checklist answers but permits No and N/A", () => {
  const answers = Array(11).fill("yes");
  answers[2] = "no";
  answers[3] = "na";

  assert.doesNotThrow(() => validateCertificateVerification(answers, true));
  assert.doesNotThrow(() =>
    validateCertificateVerification(["", ...answers.slice(1)], false),
  );
  assert.throws(
    () => validateCertificateVerification(["", ...answers.slice(1)], true),
    /Answer every checklist step/,
  );
  assert.throws(
    () => validateCertificateVerification(["bad", ...answers.slice(1)], false),
    /Each checklist step/,
  );
});

test("the wash-entry schema accepts saved Yes, No, N/A, and unanswered checklist values", async () => {
  const entry = new WashEntry({
    entryNumber: "TW-CERT-TEST",
    customerId: "507f1f77bcf86cd799439011",
    vehicleId: "507f1f77bcf86cd799439012",
    washTypeId: "507f1f77bcf86cd799439013",
    savedRate: 0,
    paymentType: "immediate",
    certificateVerification: {
      answers: ["yes", "no", "na", ...Array(8).fill("")],
    },
  });

  await entry.validate();
});

test("sharing switched off in Settings blocks the send", async (t) => {
  const { sends } = stub(t, { settings: { enabled: false } });

  await assert.rejects(() => callShare({ targets: ["company"] }), /turned off/);
  assert.equal(sends.length, 0);
});

test("a washer cannot share a slip for a wash they were not assigned to", async (t) => {
  const { sends } = stub(t);

  await assert.rejects(
    () => callShare({ targets: ["company"] }, { _id: "user2", employeeId: "someone-else" }),
    /not found/,
  );
  assert.equal(sends.length, 0);
});
