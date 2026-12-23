import { Router, type Request, type Response } from "express";
import { VillageApplicationService, verifySyncSecret } from "../services/VillageApplicationService";
import logger from "../logger";

export function createVillageRouter(service = new VillageApplicationService()) {
  const router = Router();

  router.post("/village-apply", async (req: Request, res: Response) => {
    try {
      const result = await service.submitApplication(req.body);
      return res.status(result.status).json(result.body);
    } catch (err) {
      logger.error("[village-apply] Failed to process application", {
        error: err instanceof Error ? err.message : String(err),
      });
      return res.status(500).json({ error: "We could not save your application. Please try again." });
    }
  });

  router.post("/village-application-status", async (req: Request, res: Response) => {
    if (!verifySyncSecret(req.headers.authorization)) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const result = await service.reviewApplication(req.body);
      return res.status(result.status).json(result.body);
    } catch (err) {
      logger.error("[village-application-status] Failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return res.status(500).json({ error: "Could not update application." });
    }
  });

  router.get("/village-pay", async (req: Request, res: Response) => {
    try {
      const targetUrl = await service.resolvePaymentRedirect(req.query?.id, req.query?.bed);
      return res.redirect(303, targetUrl);
    } catch (err) {
      logger.error("[village-pay] Failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      const fallback = `${(process.env.PUBLIC_SITE_URL || "https://www.ipe.city").replace(/\/+$/, "")}/village2027?checkout=unavailable&pass=membership#apply`;
      return res.redirect(303, fallback);
    }
  });

  router.post("/village-checkout", async (req: Request, res: Response) => {
    try {
      const result = await service.createDayPassCheckout(req.body?.dates);
      return res.status(result.status).json(result.body);
    } catch (err) {
      logger.error("[village-checkout] Failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return res.status(503).json({ error: "Payment is not available right now. Please try again later or write to jean@ipe.city." });
    }
  });

  router.post("/stripe-webhook", async (req: Request, res: Response) => {
    try {
      const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
      const sigHeader = req.headers["stripe-signature"];
      const sig = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;
      const result = await service.handleStripeWebhook(rawBody, sig);
      return res.status(result.status).json(result.body);
    } catch (err) {
      logger.error("[stripe-webhook] Failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return res.status(500).json({ error: "Webhook processing failed." });
    }
  });

  return router;
}

export default createVillageRouter();
