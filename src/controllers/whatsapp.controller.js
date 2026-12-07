import crypto from "node:crypto";
import { env } from "../config/env.js";
import { ReceiptShare } from "../models/receipt-share.model.js";
import { Settings } from "../models/settings.model.js";
import { WashEntry } from "../models/wash-entry.model.js";
import {
  DEFAULT_WHATSAPP_API_URL,
  getWalletBalance,
  listDevices,
  normalizeMobile,
  sendMedia,
} from "../utils/whatsapp.js";

/** A shared PDF stays fetchable only long enough for the gateway to pull it. */
const SHARE_TTL_MS = 15 * 60 * 1000;

/** Guards the request body; a wash slip PDF is a few KB, never megabytes. */
const MAX_PDF_BYTES = 5 * 1024 * 1024;

function badRequest(message, field) {
  return Object.assign(new Error(message), { status: 400, field });
}

async function readSetting(key) {
  const row = await Settings.findOne({ key }).lean();
  return row?.value && typeof row.value === "object" ? row.value : {};
}

/**
 * Gateway credentials and the company's own WhatsApp number. Values saved in
 * Settings win; environment variables are the deployment-level fallback.
 */
export async function readWhatsAppConfig() {
  const saved = await readSetting("whatsapp");
  const business = await readSetting("business");
  return {
    enabled: saved.enabled !== false,
    apiUrl: String(saved.apiUrl || env.whatsapp.apiUrl || DEFAULT_WHATSAPP_API_URL).trim(),
    apiKey: String(saved.apiKey || env.whatsapp.apiKey || "").trim(),
    deviceId: String(saved.deviceId || env.whatsapp.deviceId || "").trim(),
    // Falls back to the reception phone already printed on every receipt.
    companyNumber: String(
      saved.companyNumber || env.whatsapp.companyNumber || business.phone || "",
    ).trim(),
  };
}

/** Normalises the device list, whose shape varies with the gateway version. */
function readDevices(payload) {
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.devices)
      ? payload.devices
      : Array.isArray(payload?.items)
        ? payload.items
        : [];
  return list.map((device) => ({
    deviceId: String(device?._id || device?.deviceId || device?.id || ""),
    name: String(device?.name || ""),
    phoneNumber: String(device?.phoneNumber || ""),
    status: String(device?.status || ""),
  }));
}

/**
 * Looking a device up costs a round trip, and the answer only changes when
 * someone links or unlinks a phone, so it is held briefly per API key.
 */
const deviceCache = new Map();
const DEVICE_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * The device a send goes out from. Configuring one explicitly wins; otherwise
 * the only verified device on the account is used, so pasting the API key is
 * enough to start sending.
 */
async function resolveDeviceId(config) {
  if (config.deviceId) return config.deviceId;

  const cached = deviceCache.get(config.apiKey);
  if (cached && cached.expiresAt > Date.now()) return cached.deviceId;

  const devices = readDevices(await listDevices(config));
  const usable = devices.filter((d) => d.deviceId && d.status === "verified");
  if (usable.length === 0) {
    throw badRequest(
      devices.length
        ? "No WhatsApp device is verified yet. Link one on the gateway, then try again."
        : "No WhatsApp device is linked to this gateway account.",
    );
  }
  // Which of several phones a customer's slip goes out from is a decision to
  // make deliberately, not one to have picked silently.
  if (usable.length > 1) {
    throw badRequest(
      "More than one WhatsApp device is verified. Open Settings → WhatsApp, press Test connection and pick the sending device.",
    );
  }
  deviceCache.set(config.apiKey, {
    deviceId: usable[0].deviceId,
    expiresAt: Date.now() + DEVICE_CACHE_TTL_MS,
  });
  return usable[0].deviceId;
}

/** Shows enough of the key to recognise it without exposing it. */
function maskApiKey(apiKey) {
  if (!apiKey) return "";
  return apiKey.length <= 8
    ? "*".repeat(apiKey.length)
    : `${apiKey.slice(0, 4)}${"*".repeat(Math.min(apiKey.length - 8, 24))}${apiKey.slice(-4)}`;
}

export async function getWhatsAppSettings(req, res, next) {
  try {
    const config = await readWhatsAppConfig();
    res.json({
      settings: {
        enabled: config.enabled,
        apiKeyPreview: maskApiKey(config.apiKey),
        deviceId: config.deviceId,
        companyNumber: config.companyNumber,
      },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * What the slip chooser needs to know before offering to send: whether
 * sharing is on and configured, and which company number it would reach.
 * Deliberately separate from the settings endpoints above, which are
 * administrator-only and also report the key.
 */
export async function getWhatsAppStatus(req, res, next) {
  try {
    const config = await readWhatsAppConfig();
    res.json({
      status: {
        enabled: config.enabled,
        // A device is resolved automatically when one is not pinned, so a
        // saved key is on its own enough to send.
        configured: Boolean(config.apiKey),
        companyNumber: config.companyNumber,
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function saveWhatsAppSettings(req, res, next) {
  try {
    const body = req.body || {};
    const current = await readSetting("whatsapp");
    const companyNumber = String(body.companyNumber ?? current.companyNumber ?? "").trim();
    if (companyNumber && !normalizeMobile(companyNumber)) {
      throw badRequest("Company WhatsApp number is not a valid mobile number.", "companyNumber");
    }

    const value = {
      enabled: body.enabled === undefined ? current.enabled !== false : Boolean(body.enabled),
      apiUrl: String(body.apiUrl ?? current.apiUrl ?? "").trim(),
      // An omitted or blank key leaves the stored one in place, so the form can
      // be saved without the operator retyping a secret it never displays.
      apiKey: body.apiKey ? String(body.apiKey).trim() : String(current.apiKey || ""),
      deviceId: String(body.deviceId ?? current.deviceId ?? "").trim(),
      companyNumber,
    };

    // The key or the pinned device may have changed; drop what was resolved
    // under the old settings rather than sending from a stale device.
    deviceCache.clear();
    await Settings.findOneAndUpdate(
      { key: "whatsapp" },
      { $set: { value } },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
    return getWhatsAppSettings(req, res, next);
  } catch (error) {
    next(error);
  }
}

/**
 * Confirms the saved key works and reports which devices can send, so a
 * misconfigured gateway is caught in Settings rather than at the print desk.
 */
export async function testWhatsAppConnection(req, res, next) {
  try {
    const config = await readWhatsAppConfig();
    const [devicesPayload, wallet] = await Promise.all([
      listDevices(config),
      getWalletBalance(config).catch(() => null),
    ]);
    res.json({
      ok: true,
      devices: readDevices(devicesPayload),
      credits: wallet?.balance ?? null,
    });
  } catch (error) {
    next(error);
  }
}

/** The 10-digit mobile recorded for the driver, entry first then vehicle. */
function driverMobileOf(entry) {
  return String(entry?.driverMobileNumber || entry?.vehicleId?.driverMobileNumber || "").trim();
}

function driverNameOf(entry) {
  return String(entry?.driverName || entry?.vehicleId?.driverName || "").trim();
}

/**
 * Sends a wash slip PDF to WhatsApp. The browser renders the PDF (it is the
 * same document it prints) and posts it here as base64; this endpoint resolves
 * the recipients, keeps the API key server-side and reports per-number
 * outcomes so a partial failure is visible rather than silent.
 */
export async function shareWashEntryReceipt(req, res, next) {
  try {
    const { pdfBase64, filename, receiptFormat, caption, targets, extraNumbers } = req.body || {};

    if (!["thermal", "a4", "certificate"].includes(receiptFormat)) {
      throw badRequest("A valid receipt format is required.", "receiptFormat");
    }
    const requested = Array.isArray(targets) && targets.length ? targets : ["company", "driver"];
    const wanted = new Set(requested.map((t) => String(t)));

    if (typeof pdfBase64 !== "string" || !pdfBase64.trim()) {
      throw badRequest("The receipt PDF is missing.", "pdfBase64");
    }
    // Accepts either a bare base64 string or a `data:application/pdf;base64,` URI.
    const rawBase64 = pdfBase64.includes(",") ? pdfBase64.slice(pdfBase64.indexOf(",") + 1) : pdfBase64;
    const pdf = Buffer.from(rawBase64, "base64");
    if (!pdf.length || pdf.subarray(0, 4).toString("latin1") !== "%PDF") {
      throw badRequest("The receipt PDF could not be read.", "pdfBase64");
    }
    if (pdf.length > MAX_PDF_BYTES) {
      throw badRequest("The receipt PDF is too large to send over WhatsApp.", "pdfBase64");
    }

    // The settings read and the entry lookup do not depend on each other, so
    // they run together rather than adding up on the way to the first send.
    const [config, entry] = await Promise.all([
      readWhatsAppConfig(),
      WashEntry.findById(req.params.id)
        .populate("customerId", "name customerType mobileNumber")
        .populate("vehicleId", "vehicleNumber driverName driverMobileNumber")
        .lean(),
    ]);
    if (!config.enabled) {
      throw badRequest("WhatsApp sharing is turned off under Settings.");
    }
    if (!config.apiKey) {
      throw badRequest("WhatsApp API key is not configured. Add it under Settings.");
    }
    if (!entry) throw Object.assign(new Error("Wash entry not found."), { status: 404 });
    const deviceId = await resolveDeviceId(config);

    // Washers may only share slips for washes they were assigned to.
    if (req.auth?.employeeId) {
      const assigned = (entry.employeeIds || []).some(
        (id) => String(id) === String(req.auth.employeeId),
      );
      if (!assigned) throw Object.assign(new Error("Wash entry not found."), { status: 404 });
    }
    if (
      receiptFormat === "certificate" &&
      (!entry.certificateVerification?.verifiedAt || entry.status === "cancelled")
    ) {
      throw Object.assign(
        new Error("Verify the cleaning certificate before sharing it."),
        { status: 409 },
      );
    }

    const candidates = [];
    if (wanted.has("company")) {
      candidates.push({
        target: "company",
        label: "Business WhatsApp number",
        raw: config.companyNumber,
      });
    }
    if (wanted.has("driver")) {
      candidates.push({
        target: "driver",
        label: driverNameOf(entry) ? `Driver (${driverNameOf(entry)})` : "Driver",
        raw: driverMobileOf(entry),
      });
    }
    if (wanted.has("customer")) {
      candidates.push({
        target: "customer",
        label: entry.customerId?.name
          ? `${entry.customerId.customerType === "company" ? "Company" : "Individual"} customer (${entry.customerId.name})`
          : "Customer",
        raw: entry.customerId?.mobileNumber || "",
      });
    }
    for (const extra of Array.isArray(extraNumbers) ? extraNumbers : []) {
      candidates.push({ target: "extra", label: "Other number", raw: String(extra || "") });
    }

    // Two recipients can hold the same number; send once, report once.
    const recipients = [];
    const seen = new Set();
    for (const candidate of candidates) {
      const to = normalizeMobile(candidate.raw);
      if (!to) {
        recipients.push({
          ...candidate,
          to: "",
          sent: false,
          error:
            candidate.target === "company"
              ? "No business WhatsApp number is saved under Settings."
              : "No valid mobile number is recorded.",
        });
        continue;
      }
      if (seen.has(to)) continue;
      seen.add(to);
      recipients.push({ ...candidate, to, sent: false, error: "" });
    }

    if (!recipients.some((r) => r.to)) {
      throw badRequest(
        recipients[0]?.error || "No WhatsApp number is available for the chosen recipients.",
      );
    }

    const safeName = String(filename || `wash-slip-${entry.entryNumber}.pdf`)
      .replace(/[^\w.\- ]+/g, "_")
      .slice(0, 120);

    // The gateway prefers pulling the file from a link, so one is published
    // when this API has a public address; otherwise the PDF goes inline.
    let shareUrl = "";
    if (env.publicApiUrl) {
      const share = await ReceiptShare.create({
        token: crypto.randomBytes(24).toString("hex"),
        washEntryId: entry._id,
        filename: safeName,
        mimetype: "application/pdf",
        data: pdf,
        createdBy: req.auth?._id,
        expiresAt: new Date(Date.now() + SHARE_TTL_MS),
      });
      shareUrl = `${env.publicApiUrl}/api/public/receipts/${share.token}/${encodeURIComponent(safeName)}`;
    }

    const message =
      String(caption || "").trim() ||
      `Wash slip #${entry.entryNumber} - ${entry.vehicleId?.vehicleNumber || "vehicle"}`;

    // Encoded once rather than per recipient; in link mode it is not needed.
    const payload = shareUrl
      ? { url: shareUrl }
      : { base64: pdf.toString("base64"), mimetype: "application/pdf" };

    // All recipients at once: a send is a round trip to the gateway, and doing
    // them one after another made the operator wait for the sum of them. Each
    // call catches its own failure, so one bad number never cancels the rest.
    await Promise.all(
      recipients
        .filter((recipient) => recipient.to)
        .map(async (recipient) => {
          try {
            const result = await sendMedia(config, {
              deviceId,
              to: recipient.to,
              filename: safeName,
              caption: message,
              ...payload,
            });
            recipient.sent = true;
            recipient.messageId = String(result?.whatsappMessageId || result?.data?._id || "");
            recipient.remainingCredits = result?.remainingCredits ?? null;
          } catch (error) {
            recipient.error = error.message || "WhatsApp send failed.";
          }
        }),
    );

    // The share row is left for its TTL to remove rather than deleted here:
    // it keeps a delete off the response path, and the link stays valid if the
    // gateway fetches the PDF after acknowledging the send.

    const sent = recipients.filter((r) => r.sent);
    res.status(sent.length ? 200 : 502).json({
      sent: sent.length,
      attempted: recipients.filter((r) => r.to).length,
      deliveryMode: shareUrl ? "link" : "inline",
      recipients: recipients.map(({ raw, ...rest }) => rest),
      ...(sent.length ? {} : { error: recipients.find((r) => r.error)?.error || "WhatsApp send failed." }),
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Serves a parked receipt PDF to the WhatsApp gateway. Unauthenticated by
 * design - the gateway carries no session - but reachable only with the
 * unguessable token minted moments earlier, and only until it expires.
 */
export async function servePublicReceipt(req, res, next) {
  try {
    const token = String(req.params.token || "");
    const share = /^[a-f0-9]{48}$/.test(token)
      ? await ReceiptShare.findOne({ token, expiresAt: { $gt: new Date() } }).lean()
      : null;
    if (!share) {
      return res.status(404).json({ error: "This receipt link has expired." });
    }
    res.setHeader("Content-Type", share.mimetype || "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${share.filename}"`);
    res.setHeader("Cache-Control", "no-store");
    return res.send(share.data);
  } catch (error) {
    return next(error);
  }
}
