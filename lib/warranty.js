/**
 * Pure warranty & invoice helper functions for Apple BD.
 * No cron jobs required — statuses are computed dynamically against `now`.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Parse a human warranty period string into a day count.
 * Examples: "7 days" -> 7, "6 months" -> 180, "1 year" -> 365.
 */
export function parseWarrantyDays(period) {
  const raw = String(period || "").trim().toLowerCase();
  if (!raw) return 0;
  const match = raw.match(/(\d+(?:\.\d+)?)\s*(day|days|week|weeks|month|months|year|years)/i);
  if (!match) {
    const num = Number(raw);
    return Number.isFinite(num) && num > 0 ? Math.round(num) : 0;
  }
  const value = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (unit.startsWith("year")) return Math.round(value * 365);
  if (unit.startsWith("month")) return Math.round(value * 30);
  if (unit.startsWith("week")) return Math.round(value * 7);
  return Math.round(value);
}

/**
 * Format a clean invoice number for an order.
 * Prefers order.invoiceNo, else strips "apl-" prefix from order.orderNumber -> "INV-1675",
 * else falls back to "INV-<last 8 chars of _id>".
 */
export function formatInvoiceNumber(order) {
  if (!order) return "";
  if (order.invoiceNo) return String(order.invoiceNo);
  if (order.orderNumber) {
    const stripped = String(order.orderNumber).replace(/^apl-/i, "");
    return `INV-${stripped}`;
  }
  if (order._id) {
    return `INV-${String(order._id).slice(-8).toUpperCase()}`;
  }
  return "";
}

/**
 * Compute live warranty status for a single order item.
 * Returns { status, daysRemaining, startsAt, endsAt, voidedAt, voidReason, label, days }.
 * Status: "voided" | "none" | "pending" | "expired" | "expiring_soon" | "active".
 */
export function getItemWarrantyStatus(item, now = new Date()) {
  const days = Number(item?.warrantyDays) || 0;
  const label = String(item?.warrantyLabel || "").trim();
  const startsAt = item?.warrantyStartsAt || null;
  const endsAt = item?.warrantyEndsAt || null;
  const voidedAt = item?.warrantyVoidedAt || null;
  const voidReason = String(item?.warrantyVoidReason || "").trim();

  if (voidedAt) {
    return { status: "voided", daysRemaining: 0, startsAt, endsAt, voidedAt, voidReason, label, days };
  }
  if (days <= 0) {
    return { status: "none", daysRemaining: 0, startsAt, endsAt, voidedAt, voidReason, label, days };
  }
  if (!startsAt || !endsAt) {
    return { status: "pending", daysRemaining: days, startsAt, endsAt, voidedAt, voidReason, label, days };
  }

  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const endMs = new Date(endsAt).getTime();
  const daysRemaining = Math.ceil((endMs - nowMs) / DAY_MS);

  if (daysRemaining <= 0) {
    return { status: "expired", daysRemaining: 0, startsAt, endsAt, voidedAt, voidReason, label, days };
  }
  if (daysRemaining <= 15) {
    return { status: "expiring_soon", daysRemaining, startsAt, endsAt, voidedAt, voidReason, label, days };
  }
  return { status: "active", daysRemaining, startsAt, endsAt, voidedAt, voidReason, label, days };
}

/**
 * Idempotently stamp warranty start/end dates on every eligible order item.
 * Skips items that already have warrantyStartsAt unless { force: true }.
 */
export function stampOrderWarranty(order, deliveredAt = new Date(), { force = false } = {}) {
  if (!order || !Array.isArray(order.items)) return false;
  const startDate = deliveredAt instanceof Date ? deliveredAt : new Date(deliveredAt);
  if (Number.isNaN(startDate.getTime())) return false;

  let changed = false;
  for (const item of order.items) {
    const days = Number(item?.warrantyDays) || 0;
    if (days <= 0) continue;
    if (item.warrantyVoidedAt && !force) continue;
    if (item.warrantyStartsAt && !force) continue;

    item.warrantyStartsAt = startDate;
    item.warrantyEndsAt = new Date(startDate.getTime() + days * DAY_MS);
    if (force) {
      item.warrantyVoidedAt = null;
      item.warrantyVoidReason = "";
    }
    changed = true;
  }
  if (changed && typeof order.markModified === "function") {
    order.markModified("items");
  }
  return changed;
}

/**
 * Void warranty on all items in an order or a single itemIndex (for partial returns).
 */
export function voidOrderWarranty(order, reason = "", itemIndex = null) {
  if (!order || !Array.isArray(order.items)) return false;
  const now = new Date();
  const cleanReason = String(reason || "").trim();
  let changed = false;

  const targets =
    itemIndex !== null && itemIndex !== undefined && Number.isInteger(Number(itemIndex))
      ? [Number(itemIndex)]
      : order.items.map((_, idx) => idx);

  for (const idx of targets) {
    const item = order.items[idx];
    if (!item) continue;
    if (!item.warrantyVoidedAt) {
      item.warrantyVoidedAt = now;
      item.warrantyVoidReason = cleanReason;
      changed = true;
    }
  }
  if (changed && typeof order.markModified === "function") {
    order.markModified("items");
  }
  return changed;
}
