import cors from "cors";
import express from "express";
import helmet from "helmet";
import { env, isAllowedOrigin } from "./config/env.js";
import { errorHandler } from "./middleware/error-handler.js";
import { notFound } from "./middleware/not-found.js";
import { requireSameOrigin } from "./middleware/require-same-origin.js";
import apiRouter from "./routes/index.js";

const app = express();

app.use(
  helmet({
    // This is a JSON API consumed by a browser app on another origin, so the
    // default "same-origin" policy would block those reads.
    crossOriginResourcePolicy: { policy: "cross-origin" },
  }),
);
app.use(
  cors({
    origin(origin, callback) {
      if (isAllowedOrigin(origin)) {
        callback(null, true);
        return;
      }
      // Surfacing the rejected origin makes a misconfigured deployment obvious
      // instead of showing up only as an opaque CORS error in the browser.
      console.warn(`Blocked CORS request from disallowed origin: ${origin}`);
      callback(null, false);
    },
    credentials: true,
    allowedHeaders: ["Content-Type", "Authorization"],
  }),
);
// A receipt shared over WhatsApp arrives as a base64 PDF, which needs more
// headroom than anything else the API accepts; every other route keeps the
// tight limit so a stray large body is rejected before it is parsed.
const standardJson = express.json({ limit: "1mb" });
const receiptJson = express.json({ limit: "8mb" });
const RECEIPT_UPLOAD_PATH = /^\/api\/wash-entries\/[^/]+\/whatsapp\/?$/;

app.use((req, res, next) =>
  RECEIPT_UPLOAD_PATH.test(req.path) ? receiptJson(req, res, next) : standardJson(req, res, next),
);
app.use("/api", requireSameOrigin);
app.use("/api", apiRouter);
app.use(notFound);
app.use(errorHandler);

export default app;
