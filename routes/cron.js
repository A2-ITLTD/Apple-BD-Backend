import express from "express";
import logger from "../lib/logger.js";
import { sendAbandonedCartEmail } from "../lib/mailer.js";
import { syncActiveShipments } from "../lib/shipmentTracking.js";
import {
  permanentlyDeleteProducts,
  TRASH_RETENTION_MS,
} from "../lib/productCleanup.js";

const router = express.Router();

// Vercel Hobby plan only allows daily native cron, so these jobs (which need
// 5-15 min cadence) are triggered by an external pinger (e.g. cron-job.org)
// instead. Protect them with a shared secret since they're public URLs.
function requireCronSecret(req, res, next) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return res.status(500).json({ error: "CRON_SECRET not configured" });
  }
  const provided = req.headers["x-cron-secret"] || req.query.secret;
  if (provided !== secret) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

router.use(requireCronSecret);

router.all("/flash-sale-expiry", async (req, res) => {
  try {
    const { default: Product } = await import("../models/Product.js");
    const result = await Product.updateMany(
      { flashSale: true, flashSaleEndsAt: { $lt: new Date() } },
      { $set: { flashSale: false } },
    );
    res.json({ ok: true, modified: result.modifiedCount });
  } catch (err) {
    logger.error({ err }, "Flash sale expiry cron failed");
    res.status(500).json({ error: "Server error" });
  }
});

router.all("/abandoned-cart", async (req, res) => {
  if (process.env.ABANDONED_CART_EMAILS !== "true") {
    return res.json({ ok: true, skipped: true });
  }
  try {
    const { default: CheckoutSession } = await import(
      "../models/CheckoutSession.js"
    );
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const sessions = await CheckoutSession.find({
      userEmail: { $exists: true, $ne: null, $ne: "" },
      status: "incomplete",
      completedAt: null,
      abandonedEmailSent: { $ne: true },
      updatedAt: { $lt: oneHourAgo },
    })
      .limit(50)
      .lean();

    let sent = 0;
    for (const session of sessions) {
      try {
        await sendAbandonedCartEmail(session);
        await CheckoutSession.updateOne(
          { _id: session._id },
          {
            $set: {
              abandonedEmailSent: true,
              abandonedEmailSentAt: new Date(),
            },
          },
        );
        sent++;
      } catch (emailErr) {
        logger.warn(
          { err: emailErr, sessionId: session._id },
          "Abandoned cart email failed",
        );
      }
    }
    res.json({ ok: true, sent, found: sessions.length });
  } catch (err) {
    logger.error({ err }, "Abandoned cart cron failed");
    res.status(500).json({ error: "Server error" });
  }
});

// Permanently remove products + orders that have sat in the trash past the
// retention window (30 days). Recycle-bin cleanup — runs alongside the pingers.
router.all("/trash-cleanup", async (req, res) => {
  try {
    const cutoff = new Date(Date.now() - TRASH_RETENTION_MS);
    const products = await permanentlyDeleteProducts({
      deletedAt: { $ne: null, $lt: cutoff },
    });
    // orders carry no external assets, so a plain deleteMany is enough
    const { default: Order } = await import("../models/Order.js");
    const orderResult = await Order.deleteMany({
      deletedAt: { $ne: null, $lt: cutoff },
    });
    res.json({ ok: true, products, orders: orderResult.deletedCount });
  } catch (err) {
    logger.error({ err }, "Trash cleanup cron failed");
    res.status(500).json({ error: "Server error" });
  }
});

router.all("/shipment-sync", async (req, res) => {
  try {
    const results = await syncActiveShipments(25);
    const synced = results.filter((r) => r.ok && !r.skipped).length;
    res.json({ ok: true, synced, total: results.length });
  } catch (err) {
    logger.error({ err }, "Shipment sync cron failed");
    res.status(500).json({ error: "Server error" });
  }
});

router.all("/reward-expiry", async (req, res) => {
  try {
    const { expireRewardPoints } = await import("../lib/rewards.js");
    const result = await expireRewardPoints(null, 2000);
    res.json({ ok: true, ...result });
  } catch (err) {
    logger.error({ err }, "Reward points expiry job failed");
    res.status(500).json({ error: "Reward points expiry failed" });
  }
});

// One-off (safe to repeat) optimizer for the local public/uploads images. For
// hosts where only the running backend can reach the uploads disk (no SSH), this
// does what scripts/recompressUploads.js does over the wire. Already protected
// by requireCronSecret above.
//
// DEFAULTS TO DRY-RUN: without ?apply=true it only reports what would change and
// writes nothing, so an accidental hit (e.g. a GET) can never mutate files.
// Backups (<file>.orig) are on by default; pass ?backup=false to skip them.
//   Preview : .../api/cron/recompress-uploads?secret=XXX
//   Apply   : .../api/cron/recompress-uploads?secret=XXX&apply=true
router.all("/recompress-uploads", async (req, res) => {
  const p = { ...req.query, ...(req.body || {}) };
  const dryRun = String(p.apply) !== "true";
  const backup = String(p.backup) !== "false";
  try {
    const { recompressUploads } = await import("../lib/recompressUploads.js");
    const lines = [];
    const stats = await recompressUploads({
      dryRun,
      backup,
      quality: p.quality ? Number(p.quality) : undefined,
      minSavings: p.minSavings ? Number(p.minSavings) : undefined,
      maxWidth: p.maxWidth ? Number(p.maxWidth) : undefined,
      // Keep the response bounded — collect at most the first 200 lines.
      log: (line) => {
        if (lines.length < 200) lines.push(line);
      },
    });
    logger.info(
      {
        dryRun,
        rewritten: stats.rewritten,
        savedMB: +(stats.savedBytes / 1048576).toFixed(2),
      },
      "Recompress uploads run",
    );
    res.json({
      ok: true,
      dryRun,
      note: dryRun
        ? "Dry-run only — nothing changed. Add &apply=true to apply."
        : "Applied. Images re-compressed in place.",
      summary: {
        scanned: stats.scanned,
        rewritten: stats.rewritten,
        skippedSmall: stats.skippedSmall,
        skippedNonImage: stats.skippedNonImage,
        failed: stats.failed,
        beforeMB: +(stats.beforeBytes / 1048576).toFixed(2),
        afterMB: +(stats.afterBytes / 1048576).toFixed(2),
        savedMB: +(stats.savedBytes / 1048576).toFixed(2),
      },
      sample: lines,
    });
  } catch (err) {
    logger.error({ err }, "Recompress uploads cron failed");
    res.status(500).json({ error: "Server error" });
  }
});

export default router;
