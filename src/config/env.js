import "dotenv/config";

const port = Number(process.env.PORT ?? 5000);

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be an integer between 1 and 65535.");
}

export const env = Object.freeze({
  port,
  corsOrigins: (process.env.CORS_ORIGIN ?? "http://localhost:3000,http://localhost:3001")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
  mongoUri:
    process.env.MONGODB_URI ?? "mongodb://127.0.0.1:27017/tanker_wash",
  mongoServerSelectionTimeoutMs: 5000,
  sessionDurationMs: 8 * 60 * 60 * 1000,
  frontendUrl: process.env.FRONTEND_URL ?? "http://localhost:3000",
  mfaEncryptionKey: process.env.MFA_ENCRYPTION_KEY ?? "",
  nodeEnv: process.env.NODE_ENV ?? "development",
});

export function isAllowedOrigin(origin) {
  // Same-origin and non-browser clients (curl, server-to-server) send no Origin.
  if (!origin) return true;
  if (env.corsOrigins.includes(origin)) return true;

  let hostname;
  let protocol;
  try {
    ({ hostname, protocol } = new URL(origin));
  } catch {
    return false;
  }

  // Any Vercel deployment: production, preview branches and generated URLs.
  if (protocol === "https:" && (hostname === "vercel.app" || hostname.endsWith(".vercel.app"))) {
    return true;
  }

  // Local development on either protocol and any port.
  if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1") {
    return true;
  }

  return false;
}
