import SpecialPage from "../models/SpecialPage.js";

const OFFER_CACHE_TTL_MS = 20 * 1000; // 20 seconds
let cachedOfferMap = null;
let cachedOfferAt = 0;

export function bustActiveOfferCache() {
  cachedOfferMap = null;
  cachedOfferAt = 0;
}

/**
 * Determine offer status for a SpecialPage document relative to `now`.
 * Returns "none" | "upcoming" | "live" | "ended".
 */
export function getPageOfferStatus(page, now = new Date()) {
  if (!page?.hasTimer) return "none";
  const t = now instanceof Date ? now.getTime() : Number(now);
  const start = page.offerStartAt ? new Date(page.offerStartAt).getTime() : null;
  const end = page.offerEndAt ? new Date(page.offerEndAt).getTime() : null;
  if (!end) return "none";
  if (start && t < start) return "upcoming";
  if (t >= end) return "ended";
  return "live";
}

/**
 * Build a Map<productIdString, { offerPrice, offerPageId, offerPageSlug, offerPageName, offerEndsAt }>
 * for all currently LIVE timed SpecialPages. If a product appears in multiple
 * live offers, the lowest offerPrice wins.
 */
export async function getActiveOfferMap(now = new Date()) {
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  if (cachedOfferMap && nowMs - cachedOfferAt < OFFER_CACHE_TTL_MS) {
    return cachedOfferMap;
  }

  const pages = await SpecialPage.find({
    isActive: true,
    hasTimer: true,
    offerEndAt: { $gt: now },
    $or: [{ offerStartAt: null }, { offerStartAt: { $lte: now } }],
  })
    .select("_id name slug offerEndAt offerItems showOfferBadge")
    .lean();

  const map = new Map();
  for (const page of pages) {
    if (!Array.isArray(page.offerItems)) continue;
    for (const item of page.offerItems) {
      const pid = String(item?.productId || "");
      const price = Number(item?.offerPrice);
      if (!pid || !Number.isFinite(price) || price < 0) continue;
      const existing = map.get(pid);
      if (!existing || price < existing.offerPrice) {
        map.set(pid, {
          offerPrice: price,
          offerPageId: String(page._id),
          offerPageSlug: page.slug,
          offerPageName: page.name,
          offerEndsAt: page.offerEndAt,
          showOfferBadge: page.showOfferBadge !== false,
        });
      }
    }
  }
  cachedOfferMap = map;
  cachedOfferAt = nowMs;
  return map;
}

/**
 * Return a shallow copy of a lean/plain product object with active offer
 * pricing applied (without mutating the stored Product document).
 *
 * When a live offer applies and offerPrice < basePrice:
 *   - originalPrice / compareAtPrice holds the previous base price (if not already higher)
 *   - price becomes offerPrice
 *   - activeOffer holds metadata for badges/timers
 */
export function applyOfferToProduct(product, offerMap) {
  if (!product || !offerMap || offerMap.size === 0) return product;
  const pid = String(product._id || product.id || "");
  const offer = offerMap.get(pid);
  if (!offer) return product;

  const basePrice = Number(product.price);
  if (!Number.isFinite(basePrice) || offer.offerPrice >= basePrice) return product;

  const prevCompare = Number(product.compareAtPrice);
  const originalPrice =
    Number.isFinite(prevCompare) && prevCompare > basePrice ? prevCompare : basePrice;

  return {
    ...product,
    price: offer.offerPrice,
    compareAtPrice: originalPrice,
    originalPrice,
    offerPrice: offer.offerPrice,
    activeOffer: {
      pageId: offer.offerPageId,
      slug: offer.offerPageSlug,
      name: offer.offerPageName,
      endsAt: offer.offerEndsAt,
      showOfferBadge: offer.showOfferBadge !== false,
      offerPrice: offer.offerPrice,
      originalPrice,
    },
  };
}

export function applyOffersToProducts(products, offerMap) {
  if (!Array.isArray(products) || !offerMap || offerMap.size === 0) return products;
  return products.map((p) => applyOfferToProduct(p, offerMap));
}
