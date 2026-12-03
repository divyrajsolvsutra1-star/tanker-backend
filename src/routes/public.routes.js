import { rateLimit } from "express-rate-limit";
import { Router } from "express";
import { requireDatabase } from "../middleware/require-database.js";
import { servePublicReceipt } from "../controllers/whatsapp.controller.js";

/**
 * Endpoints reachable without a session, because the caller is a third party
 * rather than a browser the user signed into. Keep this router tiny: every
 * route added here is open to the internet.
 */
const publicRouter = Router();

// The WhatsApp gateway fetches each receipt once; anything beyond a trickle is
// someone guessing tokens, so the window is deliberately tight.
const receiptLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many receipt requests." },
});

publicRouter.use(requireDatabase);
publicRouter.get("/receipts/:token", receiptLimiter, servePublicReceipt);
// The trailing filename is cosmetic - it gives WhatsApp a name for the
// attachment - and is ignored when the share is looked up.
publicRouter.get("/receipts/:token/:filename", receiptLimiter, servePublicReceipt);

export default publicRouter;
