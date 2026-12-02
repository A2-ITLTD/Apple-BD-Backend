import mongoose from "mongoose";
import Product from "../models/Product.js";
import { clearProductCache, clearProductsCache } from "./redis.js";

const idOf = (value) => String(value?._id || value || "");
const plainItem = (item) =>
  typeof item?.toObject === "function" ? item.toObject() : { ...item };
const resolveVariant = (product, item) => {
  const variants = product.variants || [];
  const requested = {
    ...(item.color ? { Color: String(item.color).trim() } : {}),
    ...(item.size ? { Size: String(item.size).trim() } : {}),
    ...(item.attributes && typeof item.attributes === "object" ? item.attributes : {}),
    ...(item.attrGroup && item.attrValue ? { [item.attrGroup]: item.attrValue } : {}),
  };
  const entries = Object.entries(requested).filter(([, value]) => String(value ?? "").trim());
  if (!entries.length) return null;
  return variants.find((variant) => {
    const attrs = { ...(variant.attributes || {}) };
    if (variant.color?.name) attrs.Color = variant.color.name;
    if (variant.size) attrs.Size = variant.size;
    const keys = Object.keys(attrs);
    return entries.every(([group, value]) => {
      const key = keys.find((candidate) => candidate.toLowerCase() === group.toLowerCase());
      return key && String(attrs[key]).trim().toLowerCase() === String(value).trim().toLowerCase();
    });
  }) || null;
};

const stockError = (item, available) => {
  const error = new Error(
    available <= 0
      ? `${item.title || "This product"} is out of stock.`
      : `Only ${available} of ${item.title || "this product"} remain in stock. Reduce the quantity to continue.`,
  );
  error.status = 409;
  error.code = "insufficient_stock";
  return error;
};

async function applyGroupDelta(group, delta, { allowOverselling = false, rollback = false } = {}) {
  if (!delta) return true;
  const productId = new mongoose.Types.ObjectId(group.productId);
  const amount = Math.abs(delta);
  const decrement = delta > 0;
  const query = { _id: productId };
  const update = {};
  const increment = decrement ? -amount : amount;

  if (group.variantId) {
    const variantId = new mongoose.Types.ObjectId(group.variantId);
    query.variants = {
      $elemMatch: {
        _id: variantId,
        ...(decrement && !allowOverselling && !rollback
          ? { inventory: { $gte: amount } }
          : {}),
      },
    };
    update.$inc = {
      "variants.$[variant].inventory": increment,
      inventory: increment,
    };
    const result = await Product.updateOne(query, update, {
      arrayFilters: [{ "variant._id": variantId }],
    });
    return result.matchedCount > 0;
  }

  if (decrement && !allowOverselling && !rollback) {
    query.inventory = { $gte: amount };
  }
  update.$inc = { inventory: increment };
  const result = await Product.updateOne(query, update);
  return result.matchedCount > 0;
}

/**
 * Move an order from its current inventory reservation to a new item list and
 * reservation state. Stock deltas are atomic per product/variant; if any
 * delta fails, already-applied deltas are reversed. The caller should save the
 * order after this succeeds and call rollback() if that save fails.
 */
export async function transitionOrderInventory(
  order,
  { items = order.items || [], previousItems = order.items || [], reserve = true } = {},
) {
  const oldReserved = order.inventoryReserved === true;
  const oldItems = (previousItems || []).map(plainItem);
  const nextItems = (items || []).map(plainItem);
  const allProductIds = [...new Set(
    [...oldItems, ...nextItems]
      .map((item) => idOf(item.productId))
      .filter((id) => mongoose.isValidObjectId(id)),
  )];
  const products = await Product.find({ _id: { $in: allProductIds } }).lean();
  const productMap = new Map(products.map((product) => [String(product._id), product]));
  const oldQuantities = new Map();
  const newQuantities = new Map();

  const addQuantity = (map, item) => {
    if (!item.inventoryTracked || item.isPreorder || !mongoose.isValidObjectId(idOf(item.productId))) return;
    const key = `${idOf(item.productId)}:${idOf(item.variantId) || "base"}`;
    const current = map.get(key) || {
      productId: idOf(item.productId),
      variantId: idOf(item.variantId) || null,
      quantity: 0,
      title: item.title,
    };
    current.quantity += Math.max(1, Number(item.quantity) || 1);
    map.set(key, current);
  };

  if (oldReserved) oldItems.forEach((item) => addQuantity(oldQuantities, item));

  if (reserve) {
    for (const item of nextItems) {
      const productId = idOf(item.productId);
      const product = productMap.get(productId);
      if (!mongoose.isValidObjectId(productId)) {
        item.inventoryTracked = false;
        item.variantId = null;
        continue;
      }
      if (!product) throw Object.assign(new Error(`Product not found: ${item.title || item.productId}`), { status: 400 });
      const isPreorder = item.isPreorder === true || product.availability === "pre_order";
      const inventoryTracked = product.trackInventory !== false && !isPreorder;
      item.isPreorder = isPreorder;
      item.inventoryTracked = inventoryTracked;
      if (inventoryTracked && (product.variants || []).length) {
        const requestedVariantId = idOf(item.variantId);
        const variant = product.variants.find((entry) => idOf(entry._id) === requestedVariantId) || resolveVariant(product, item);
        if (!variant) {
          throw Object.assign(
            new Error(`Choose a valid option for ${item.title || product.title} before ordering.`),
            { status: 400, code: "variant_required" },
          );
        }
        item.variantId = String(variant._id);
      } else if (!inventoryTracked) {
        item.variantId = item.variantId ? idOf(item.variantId) : null;
      } else {
        item.variantId = null;
      }
      addQuantity(newQuantities, item);
    }
  } else {
    nextItems.forEach((item) => {
      item.inventoryTracked = false;
    });
  }

  const keys = new Set([...oldQuantities.keys(), ...newQuantities.keys()]);
  const deltas = [];
  for (const key of keys) {
    const oldEntry = oldQuantities.get(key);
    const nextEntry = newQuantities.get(key);
    const entry = nextEntry || oldEntry;
    const delta = (nextEntry?.quantity || 0) - (oldEntry?.quantity || 0);
    if (delta) deltas.push({ ...entry, delta });
  }

  const applied = [];
  try {
    for (const entry of deltas) {
      const product = productMap.get(entry.productId);
      if (!product && entry.delta < 0) continue;
      const ok = await applyGroupDelta(entry, entry.delta, {
        allowOverselling: product?.allowOverselling === true,
      });
      if (!ok && entry.delta < 0) continue;
      if (!ok) {
        let available = 0;
        if (entry.variantId) {
          const variant = product?.variants?.find((v) => idOf(v._id) === entry.variantId);
          available = Math.max(0, Number(variant?.inventory) || 0);
        } else {
          available = Math.max(0, Number(product?.inventory) || 0);
        }
        throw stockError({ title: entry.title || product?.title }, available);
      }
      applied.push(entry);
    }
  } catch (error) {
    for (const entry of applied.reverse()) {
      await applyGroupDelta(entry, -entry.delta, { rollback: true }).catch(() => {});
    }
    throw error;
  }

  const previousReserved = order.inventoryReserved === true;
  const previousReleasedAt = order.inventoryReleasedAt || null;
  order.items = nextItems;
  order.inventoryReserved = reserve;
  order.inventoryReleasedAt = reserve
    ? null
    : oldReserved
      ? new Date()
      : previousReleasedAt;
  const productIdsToClear = new Set(deltas.map((entry) => entry.productId));
  for (const id of productIdsToClear) clearProductCache(id);
  if (productIdsToClear.size) clearProductsCache();

  return {
    async rollback() {
      for (const entry of [...applied].reverse()) {
        await applyGroupDelta(entry, -entry.delta, { rollback: true });
      }
      order.inventoryReserved = previousReserved;
      order.items = oldItems;
      order.inventoryReleasedAt = previousReleasedAt;
      for (const id of productIdsToClear) clearProductCache(id);
      if (productIdsToClear.size) clearProductsCache();
    },
  };
}
