import crypto from "node:crypto";
import express, { type Request, type Response } from "express";
import { config, publicConfig } from "./config.js";
import { completeOAuthInstall, consumeOAuthState, createInstallUrl } from "./oauth.js";
import { handleLinearWebhookRequest } from "./linear/webhook.js";
import { reconcileStartup as reconcileLifecycleStartup } from "./linear/lifecycle.js";


function installSecretFromRequest(req: Request): string | undefined {
  const header = req.get("authorization");
  if (header?.startsWith("Bearer ")) return header.slice("Bearer ".length);
  return typeof req.query.install_secret === "string" ? req.query.install_secret : undefined;
}

function isInstallAuthorized(req: Request): boolean {
  if (!config.INSTALL_SECRET) return true;
  const provided = installSecretFromRequest(req);
  if (!provided) return false;

  const expected = Buffer.from(config.INSTALL_SECRET);
  const actual = Buffer.from(provided);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

export function createApp() {
  const app = express();

  app.disable("x-powered-by");

  app.get("/healthz", (_req: Request, res: Response) => {
    res.json({ ok: true, service: "linear-omp-agent" });
  });

  app.get("/linear/install", async (req: Request, res: Response, next: express.NextFunction) => {
    try {
      if (!isInstallAuthorized(req)) {
        return res.status(401).type("text/plain").send("Missing or invalid install secret.\n");
      }

      const installUrl = await createInstallUrl();
      res.redirect(302, installUrl);
    } catch (error) {
      next(error);
    }
  });

  app.get("/linear/oauth/callback", async (req: Request, res: Response, next: express.NextFunction) => {
    try {
      if (typeof req.query.error === "string") {
        return res.status(400).send(`Linear OAuth error: ${req.query.error}\n`);
      }

      const code = typeof req.query.code === "string" ? req.query.code : undefined;
      const state = typeof req.query.state === "string" ? req.query.state : undefined;

      if (!code || !state) {
        return res.status(400).send("Missing OAuth code or state.\n");
      }

      if (!(await consumeOAuthState(state))) {
        return res.status(401).send("Invalid or expired OAuth state.\n");
      }

      const install = await completeOAuthInstall(code);
      console.log("linear app installed", {
        viewerAppUserId: install.viewerAppUserId,
        scope: install.scope,
      });

      return res.type("text/plain").send(
        [
          "OMP is installed in Linear.",
          `App user ID: ${install.viewerAppUserId}`,
          "You can close this tab.",
          "",
        ].join("\n"),
      );
    } catch (error) {
      next(error);
    }
  });

  app.post(
    "/linear/webhook",
    express.raw({ type: "application/json", limit: "1mb" }),
    handleLinearWebhookRequest,
  );

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ ok: false, error: "not_found" });
  });

  app.use((
    error: Error & { status?: number; statusCode?: number; type?: string },
    _req: Request,
    res: Response,
    _next: express.NextFunction,
  ) => {
    console.error("request failed", { name: error.name, message: error.message });
    if (error.status === 413 || error.statusCode === 413 || error.type === "entity.too.large") {
      return res.status(413).json({ ok: false, error: "payload_too_large" });
    }
    return res.status(500).json({ ok: false, error: "internal_error" });
  });

  return app;
}
export async function startServer({
  reconcileStartup = reconcileLifecycleStartup,
  listen = () => {
    createApp().listen(config.PORT, config.HOST, () => {
      console.log("linear OMP agent listening", publicConfig());
    });
  },
}: {
  reconcileStartup?: () => Promise<void>;
  listen?: () => void;
} = {}): Promise<void> {
  await reconcileStartup();
  listen();
}


if (process.env.NODE_ENV !== "test") {
  void startServer().catch((error: unknown) => {
    console.error("linear OMP agent startup failed", error);
    process.exitCode = 1;
  });
}
