/**
 * Client for the WhatsApp gateway at https://whatsappotp.solvsutra.space/api.
 *
 * Every call is authenticated with an `x-api-key` header and charged against
 * the account's credit wallet, so the key never leaves the server - the
 * browser asks this API to send, it never talks to the gateway itself.
 */

export const DEFAULT_WHATSAPP_API_URL = "https://whatsappotp.solvsutra.space/api";

/** The gateway bills per message; a slow reply must not hold a request open. */
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Indian mobiles are stored as the bare 10 digits the wash entry captured,
 * while the gateway wants E.164. Numbers that already carry a country code
 * (with or without "+", "0" or "91" prefixes) are kept as they are.
 */
export function normalizeMobile(raw) {
  const digits = String(raw ?? "").replace(/[^\d]/g, "");
  if (!digits) return "";
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 11 && digits.startsWith("0")) return `+91${digits.slice(1)}`;
  if (digits.length === 12 && digits.startsWith("91")) return `+${digits}`;
  if (digits.length >= 11 && digits.length <= 15) return `+${digits}`;
  return "";
}

/** True when `value` is a usable destination for the gateway. */
export function isSendableMobile(raw) {
  return normalizeMobile(raw) !== "";
}

function resolveBaseUrl(config) {
  const url = String(config?.apiUrl || DEFAULT_WHATSAPP_API_URL).trim();
  return url.replace(/\/+$/, "");
}

/**
 * One call to the gateway. Non-2xx replies are turned into an Error carrying
 * the gateway's own message, because that is what tells the operator whether
 * the device went offline, the credits ran out or the key is wrong.
 */
async function gatewayRequest(config, path, { method = "GET", body } = {}) {
  const apiKey = String(config?.apiKey || "").trim();
  if (!apiKey) {
    throw Object.assign(new Error("WhatsApp API key is not configured. Add it under Settings."), {
      status: 400,
    });
  }

  let response;
  try {
    response = await fetch(`${resolveBaseUrl(config)}${path}`, {
      method,
      headers: {
        "x-api-key": apiKey,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error?.name === "TimeoutError" ? "timed out" : "could not be reached";
    throw Object.assign(new Error(`The WhatsApp gateway ${reason}.`), { status: 502 });
  }

  const payload = await response.json().catch(() => null);
  // The gateway reports some failures as 200 with `success: false`, so a
  // healthy status code alone is not proof the message went out.
  if (!response.ok || payload?.success === false) {
    const message =
      payload?.error ||
      payload?.message ||
      `WhatsApp gateway rejected the request (${response.status}).`;
    throw Object.assign(new Error(message), { status: response.status === 401 ? 400 : 502 });
  }
  return payload ?? {};
}

/** Linked WhatsApp devices; a send needs the id of one that is verified. */
export function listDevices(config) {
  return gatewayRequest(config, "/devices");
}

/** Remaining message credits on the gateway account. */
export function getWalletBalance(config) {
  return gatewayRequest(config, "/wallet/balance");
}

/**
 * Sends a document. The gateway takes either a publicly reachable `url` or an
 * inline `base64` + `mimetype` pair; `url` is its recommended path and is used
 * whenever this API is reachable from the internet.
 */
export async function sendMedia(config, { deviceId, to, filename, caption, url, base64, mimetype }) {
  if (!url && !base64) {
    throw Object.assign(new Error("A file URL or base64 payload is required."), { status: 400 });
  }
  return gatewayRequest(config, "/messages/send-media", {
    method: "POST",
    body: {
      deviceId,
      to,
      filename,
      ...(caption ? { caption } : {}),
      ...(url ? { url } : { base64, mimetype: mimetype || "application/pdf" }),
    },
  });
}

/** Sends a plain text message. Used when there is no document to attach. */
export function sendMessage(config, { deviceId, to, message }) {
  return gatewayRequest(config, "/messages/send", {
    method: "POST",
    body: { deviceId, to, message },
  });
}
