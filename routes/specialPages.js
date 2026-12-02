import express from "express";
import SpecialPage from "../models/SpecialPage.js";
import Product from "../models/Product.js";

const router = express.Router();

router.get("/", async (_req, res) => {
  try {
    const items = await SpecialPage.find({ isActive: true })
      .select("name slug description banner")
      .sort({ name: 1 })
      .lean();
    res.set("Cache-Control", "no-store");
    res.json({ items });
  } catch {
    res.status(500).json({ error: "Could not load special pages" });
  }
});

router.get("/:slug", async (req, res) => {
  try {
    const page = await SpecialPage.findOne({ slug: req.params.slug, isActive: true })
      .select("name slug description banner")
      .lean();
    if (!page) return res.status(404).json({ error: "Special page not found" });
    const productFilter = {
      specialPageIds: page._id,
      status: "published",
      deletedAt: null,
    };
    const [productIds, categoryIds] = await Promise.all([
      Product.find(productFilter).distinct("_id"),
      Product.find(productFilter).distinct("categoryId"),
    ]);
    res.set("Cache-Control", "no-store");
    res.json({ page, productIds, categoryIds: categoryIds.filter(Boolean) });
  } catch {
    res.status(500).json({ error: "Could not load special page" });
  }
});

export default router;
