import express from "express";
import SpecialPage from "../models/SpecialPage.js";
import Product from "../models/Product.js";
import { getPageOfferStatus } from "../lib/offerPricing.js";

const router = express.Router();

router.get("/", async (req, res) => {
  try {
    const now = new Date();
    const filter = { isActive: true };
    if (req.query.offers === "true") {
      filter.showOnOffersPage = { $ne: false };
    }
    const rawItems = await SpecialPage.find(filter)
      .select("name slug description banner cardImage hasTimer offerStartAt offerEndAt showOnOffersPage showOfferBadge sortOrder offerItems")
      .sort({ sortOrder: 1, createdAt: -1, name: 1 })
      .lean();

    const items = rawItems.map((page) => {
      const offerStatus = getPageOfferStatus(page, now);
      return {
        _id: page._id,
        name: page.name,
        slug: page.slug,
        description: page.description,
        banner: page.banner,
        cardImage: page.cardImage,
        hasTimer: Boolean(page.hasTimer),
        offerStartAt: page.offerStartAt || null,
        offerEndAt: page.offerEndAt || null,
        showOnOffersPage: page.showOnOffersPage !== false,
        showOfferBadge: page.showOfferBadge !== false,
        sortOrder: page.sortOrder || 0,
        offerStatus,
        offerItemCount: Array.isArray(page.offerItems) ? page.offerItems.length : 0,
      };
    });

    res.set("Cache-Control", "no-store");
    res.json({ items, serverTime: now.toISOString() });
  } catch {
    res.status(500).json({ error: "Could not load special pages" });
  }
});

router.get("/:slug", async (req, res) => {
  try {
    const now = new Date();
    const page = await SpecialPage.findOne({ slug: req.params.slug, isActive: true })
      .select("name slug description banner cardImage hasTimer offerStartAt offerEndAt showOnOffersPage showOfferBadge sortOrder offerItems")
      .lean();
    if (!page) return res.status(404).json({ error: "Special page not found" });

    const offerStatus = getPageOfferStatus(page, now);
    const offerProductIds = Array.isArray(page.offerItems)
      ? page.offerItems.map((i) => i.productId).filter(Boolean)
      : [];

    const productFilter = {
      status: "published",
      deletedAt: null,
      $or: [
        { specialPageIds: page._id },
        ...(offerProductIds.length > 0 ? [{ _id: { $in: offerProductIds } }] : []),
      ],
    };

    const [productIds, categoryIds] = await Promise.all([
      Product.find(productFilter).distinct("_id"),
      Product.find(productFilter).distinct("categoryId"),
    ]);

    res.set("Cache-Control", "no-store");
    res.json({
      page: {
        _id: page._id,
        name: page.name,
        slug: page.slug,
        description: page.description,
        banner: page.banner,
        cardImage: page.cardImage,
        hasTimer: Boolean(page.hasTimer),
        offerStartAt: page.offerStartAt || null,
        offerEndAt: page.offerEndAt || null,
        showOnOffersPage: page.showOnOffersPage !== false,
        showOfferBadge: page.showOfferBadge !== false,
        offerStatus,
        offerItems: offerStatus === "live" ? page.offerItems || [] : [],
      },
      productIds,
      categoryIds: categoryIds.filter(Boolean),
      serverTime: now.toISOString(),
    });
  } catch {
    res.status(500).json({ error: "Could not load special page" });
  }
});

export default router;
