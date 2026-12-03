import { Router } from "express";
import authRouter from "./auth.routes.js";
import healthRouter from "./health.routes.js";
import rolesRouter from "./roles.routes.js";
import usersRouter from "./users.routes.js";
import businessRouter from "./business.routes.js";
import publicRouter from "./public.routes.js";

const apiRouter = Router();

apiRouter.use(healthRouter);
// Mounted before the authenticated routers: these endpoints are the ones
// outside parties (the WhatsApp gateway) fetch, and carry no session.
apiRouter.use("/public", publicRouter);
apiRouter.use("/auth", authRouter);
apiRouter.use("/users", usersRouter);
apiRouter.use("/roles", rolesRouter);
apiRouter.use(businessRouter);

export default apiRouter;
