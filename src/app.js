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
  }),
);
app.use(express.json({ limit: "1mb" }));
app.use("/api", requireSameOrigin);
app.use("/api", apiRouter);
app.use(notFound);
app.use(errorHandler);

export default app;
