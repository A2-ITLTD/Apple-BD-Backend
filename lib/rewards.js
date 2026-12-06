import Order from '../models/Order.js';
import Product from '../models/Product.js';
import User from '../models/User.js';
import Setting from '../models/Setting.js';
import RewardLedger from '../models/RewardLedger.js';
import mongoose from 'mongoose';

export const POINTS_PER_TK = 100;

export async function getRewardProgram() {
  const settings = await Setting.findOne().select("rewardProgram").lean();
  return {
    enabled: settings?.rewardProgram?.enabled !== false,
    signupBonusPoints: Math.max(0, Number(settings?.rewardProgram?.signupBonusPoints) || 0),
    purchaseMode: settings?.rewardProgram?.purchaseMode === "spend" ? "spend" : "product",
    spendRewardPercent: Math.max(0, Number(
      settings?.rewardProgram?.spendRewardPercent ?? settings?.rewardProgram?.pointsPer100Tk,
    ) || 0),
    pointsPerTk: Math.max(1, Math.floor(Number(settings?.rewardProgram?.pointsPerTk) || POINTS_PER_TK)),
    expiryDays: Math.max(0, Number(settings?.rewardProgram?.expiryDays) || 0),
    quantityRules: Array.isArray(settings?.rewardProgram?.quantityRules) ? settings.rewardProgram.quantityRules : [],
    spendRules: Array.isArray(settings?.rewardProgram?.spendRules) ? settings.rewardProgram.spendRules : [],
  };
}

function expiryDate(days) {
  const n = Math.max(0, Number(days) || 0);
  return n ? new Date(Date.now() + n * 86400000) : null;
}

// Keep pre-ledger balances as a non-expiring lot the first time a customer's
// balance is touched by the new ledger. Existing points therefore remain usable.
export async function ensureLegacyRewardLot(userId) {
  const user = await User.findById(userId).select("rewardPointsBalance").lean();
  if (!user) return;
  const legacyKey = `legacy:${userId}`;
  if (await RewardLedger.exists({ sourceKey: legacyKey })) return;
  const lots = await RewardLedger.aggregate([
    { $match: { userId: user._id, remainingPoints: { $gt: 0 } } },
    { $group: { _id: null, points: { $sum: "$remainingPoints" } } },
  ]);
  const difference = Math.max(0, (Number(user.rewardPointsBalance) || 0) - (lots[0]?.points || 0));
  try {
    await RewardLedger.create({
      userId: user._id, kind: "legacy", points: difference,
      remainingPoints: difference, sourceKey: legacyKey,
      note: "Existing balance carried into the rewards ledger",
    });
  } catch (error) {
    if (error?.code !== 11000) throw error;
  }
}

export async function grantRewardPoints(userId, points, { kind = "admin_adjustment", sourceKey, orderId = null, note = "", expiryDays } = {}) {
  const amount = Math.max(0, Math.floor(Number(points) || 0));
  if (!userId || amount <= 0 || !sourceKey) return false;
  await ensureLegacyRewardLot(userId);
  const program = expiryDays === undefined ? await getRewardProgram() : null;
  const days = expiryDays === undefined ? program.expiryDays : expiryDays;
  try {
    await RewardLedger.create({
      userId, kind, points: amount, remainingPoints: amount,
      expiresAt: expiryDate(days), orderId, sourceKey, note,
    });
  } catch (error) {
    if (error?.code !== 11000) throw error;
  }
  const applied = await User.updateOne(
    { _id: userId, rewardPointsAppliedSources: { $ne: sourceKey } },
    { $inc: { rewardPointsBalance: amount }, $addToSet: { rewardPointsAppliedSources: sourceKey } },
  );
  return applied.modifiedCount > 0;
}

async function consumeRewardLots(userId, amount, sourceKey) {
  let remaining = amount;
  const lots = await RewardLedger.aggregate([
    { $match: { userId: new mongoose.Types.ObjectId(String(userId)), remainingPoints: { $gt: 0 } } },
    { $addFields: { expirySort: { $ifNull: ["$expiresAt", new Date("9999-12-31T00:00:00.000Z")] } } },
    { $sort: { expirySort: 1, createdAt: 1 } },
  ]);
  for (const lot of lots) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, lot.remainingPoints);
    const changed = await RewardLedger.updateOne(
      { _id: lot._id, remainingPoints: { $gte: take } },
      { $inc: { remainingPoints: -take } },
    );
    if (changed.modifiedCount) remaining -= take;
  }
  if (remaining > 0) {
    // A balance predating the ledger or a partially migrated account may not
    // have a matching lot. Preserve correctness by recording the remainder as
    // consumed from its non-expiring legacy balance.
    await RewardLedger.create({
      userId, kind: "legacy", points: remaining, remainingPoints: 0,
      sourceKey: `legacy-spend:${sourceKey}`, note: "Legacy balance used at checkout",
    });
  }
  await RewardLedger.create({
    userId, kind: "redemption", points: -amount, remainingPoints: 0,
    sourceKey: `redemption:${sourceKey}`, note: "Reward points used at checkout",
  }).catch((error) => { if (error?.code !== 11000) throw error; });
}

export function pointsToTk(points, pointsPerTk = POINTS_PER_TK) {
  const rate = Math.max(1, Math.floor(Number(pointsPerTk) || POINTS_PER_TK));
  return Math.floor(Math.max(0, Number(points)) / rate);
}

export function calcLineRewardPoints(rewardPoints, quantity) {
  return Math.max(0, Number(rewardPoints) || 0) * Math.max(1, Number(quantity) || 1);
}

export function calcItemsRewardPoints(items) {
  return (items || []).reduce(
    (sum, item) => sum + calcLineRewardPoints(item.rewardPoints, item.quantity),
    0,
  );
}

export function resolveRedeemablePoints(requested, available, maxTkDiscount, pointsPerTk = POINTS_PER_TK) {
  const rate = Math.max(1, Math.floor(Number(pointsPerTk) || POINTS_PER_TK));
  const req = Math.max(0, Math.floor(Number(requested) || 0));
  const avail = Math.max(0, Math.floor(Number(available) || 0));
  const capped = Math.min(req, avail);
  const maxPoints = Math.floor(Math.max(0, Number(maxTkDiscount) || 0) * rate);
  const redeemable = Math.min(capped, maxPoints);
  const pointsRedeemed = Math.floor(redeemable / rate) * rate;
  return {
    pointsRedeemed,
    pointsDiscount: pointsToTk(pointsRedeemed, rate),
  };
}

export async function deductUserRewardPoints(userId, points, sourceRef = null) {
  const amount = Math.max(0, Math.floor(Number(points) || 0));
  if (!userId || amount <= 0) return;
  await ensureLegacyRewardLot(userId);
  const sourceKey = sourceRef ? `order:${sourceRef}` : `manual-deduction:${Date.now()}:${Math.random()}`;
  const user = await User.findOneAndUpdate(
    {
      _id: userId,
      rewardPointsBalance: { $gte: amount },
      ...(sourceRef ? { rewardPointsAppliedRedemptions: { $ne: sourceKey } } : {}),
    },
    {
      $inc: { rewardPointsBalance: -amount },
      ...(sourceRef ? { $addToSet: { rewardPointsAppliedRedemptions: sourceKey } } : {}),
    },
    { new: true },
  );
  if (!user) {
    if (sourceRef && await User.exists({ _id: userId, rewardPointsAppliedRedemptions: sourceKey })) return;
    throw new Error("Reward points balance changed. Refresh and try again.");
  }
  await consumeRewardLots(userId, amount, sourceKey);
}

export async function refundUserRewardPoints(userId, points, sourceRef = null) {
  const amount = Math.max(0, Math.floor(Number(points) || 0));
  if (!userId || amount <= 0) return;
  const sourceKey = sourceRef ? `refund:${sourceRef}` : `refund:${userId}:${Date.now()}:${Math.random()}`;
  await grantRewardPoints(userId, amount, { kind: "refund", sourceKey, note: "Points refunded after order cancellation" });
}

export async function expireRewardPoints(userId = null, limit = 500) {
  const now = new Date();
  const filter = { expiresAt: { $ne: null, $lte: now }, remainingPoints: { $gt: 0 } };
  if (userId) filter.userId = userId;
  const lots = await RewardLedger.find(filter).sort({ expiresAt: 1 }).limit(limit).lean();
  let expiredPoints = 0;
  for (const lot of lots) {
    const points = Math.max(0, Number(lot.remainingPoints) || 0);
    if (!points) continue;
    const claimed = await RewardLedger.updateOne(
      { _id: lot._id, remainingPoints: points },
      { $set: { remainingPoints: 0 } },
    );
    if (!claimed.modifiedCount) continue;
    await User.updateOne(
      { _id: lot.userId },
      [{ $set: { rewardPointsBalance: { $max: [0, { $subtract: [{ $ifNull: ["$rewardPointsBalance", 0] }, points] }] } } }],
    );
    await RewardLedger.create({
      userId: lot.userId, kind: "expired", points: -points, remainingPoints: 0,
      sourceKey: `expired:${lot.sourceKey}`, note: "Reward points expired",
    }).catch((error) => { if (error?.code !== 11000) throw error; });
    expiredPoints += points;
  }
  return { processed: lots.length, expiredPoints };
}

export async function creditOrderRewardPoints(order, targetUserId = order?.userId) {
  if (!order?._id || order.rewardPointsCredited) return false;

  let creditUserId = targetUserId ? String(targetUserId) : null;
  const existingUserId = order.userId ? String(order.userId) : null;
  let unlinkedEmailFilters = [];

  if (existingUserId) {
    if (creditUserId && creditUserId !== existingUserId) return false;
    creditUserId = existingUserId;
  } else {
    const orderEmails = [order.userEmail, order.billingDetails?.email]
      .map((email) => String(email || "").trim().toLowerCase())
      .filter(Boolean);
    if (!orderEmails.length) return false;

    const targetUser = creditUserId
      ? await User.findById(creditUserId).select("email").lean()
      : await User.findOne({ email: { $in: orderEmails } })
          .select("email")
          .lean();
    const targetEmail = String(targetUser?.email || "")
      .trim()
      .toLowerCase();
    if (!targetUser || !orderEmails.includes(targetEmail)) return false;

    creditUserId = String(targetUser._id);
    if (order.userEmail && orderEmails.includes(String(order.userEmail).trim().toLowerCase())) {
      unlinkedEmailFilters.push({ userEmail: order.userEmail });
    }
    if (order.billingDetails?.email && orderEmails.includes(String(order.billingDetails.email).trim().toLowerCase())) {
      unlinkedEmailFilters.push({ "billingDetails.email": order.billingDetails.email });
    }
  }

  if (!creditUserId) return false;

  let earned = order.rewardPointsEarned;
  if (earned == null) {
    const productIds = (order.items || []).map((i) => i.productId).filter(Boolean);
    const products = await Product.find({ _id: { $in: productIds } })
      .select('rewardPoints')
      .lean();
    const map = Object.fromEntries(products.map((p) => [String(p._id), p]));
    earned = (order.items || []).reduce((sum, item) => {
      const rp = item.rewardPoints ?? map[item.productId]?.rewardPoints ?? 0;
      return sum + calcLineRewardPoints(rp, item.quantity);
    }, 0);
    order.rewardPointsEarned = earned;
  }

  if (earned <= 0) return false;

  // Record and apply by a unique order key before marking the order credited.
  // If a request stops between these steps, a retry completes the order flag
  // without paying the customer's balance twice.
  await grantRewardPoints(creditUserId, earned, {
    kind: "order", sourceKey: `order:${order._id}`, orderId: order._id,
    note: `Points from delivered order ${order.orderNumber || order._id}`,
    expiryDays: order.rewardPointsExpiryDays,
  });

  // Atomically claim this order's reward credit so duplicate or concurrent
  // delivery updates cannot increment the customer's balance more than once.
  const creditedAt = new Date();
  const claimFilter = {
    _id: order._id,
    rewardPointsCredited: { $ne: true },
    ...(existingUserId
      ? { userId: existingUserId }
      : { userId: { $in: [null, ""] }, $or: unlinkedEmailFilters }),
  };
  const claim = await Order.updateOne(
    claimFilter,
    {
      $set: {
        userId: creditUserId,
        rewardPointsEarned: earned,
        rewardPointsCredited: true,
        rewardPointsCreditedAt: creditedAt,
      },
    },
  );
  if (!claim.modifiedCount) return false;
  order.userId = creditUserId;
  order.rewardPointsEarned = earned;
  order.rewardPointsCredited = true;
  order.rewardPointsCreditedAt = creditedAt;
  return true;
}

export async function enrichOrderItemsWithRewardPoints(items) {
  const productIds = (items || []).map((i) => i.productId).filter(Boolean);
  const products = await Product.find({ _id: { $in: productIds } })
    .select('rewardPoints title')
    .lean();
  const map = Object.fromEntries(products.map((p) => [String(p._id), p]));

  return (items || []).map((item) => {
    const prod = map[String(item.productId)];
    const rewardPoints = Number(item.rewardPoints ?? prod?.rewardPoints ?? 0);
    return {
      ...item,
      rewardPoints,
      lineRewardPoints: calcLineRewardPoints(rewardPoints, item.quantity),
    };
  });
}

export async function buildUserRewardsSummary(userId) {
  await ensureLegacyRewardLot(userId);
  await expireRewardPoints(userId);
  const user = await User.findById(userId).select('rewardPointsBalance name email').lean();
  if (!user) return null;

  const userEmail = String(user.email || "").trim().toLowerCase();
  const ownerFilters = [{ userId: String(userId) }];
  if (userEmail) {
    ownerFilters.push(
      { userEmail },
      { "billingDetails.email": userEmail },
    );
  }

  const orders = await Order.find({
    deletedAt: null,
    $or: ownerFilters,
  })
    .sort({ createdAt: -1 })
    .lean();

  let totalPending = 0;
  let totalRedeemed = 0;

  const orderSummaries = [];
  for (const order of orders) {
    if (order.status === 'delivered' && !order.rewardPointsCredited) {
      await creditOrderRewardPoints(order, String(userId));
    }

    const items = await enrichOrderItemsWithRewardPoints(order.items);
    const orderPoints = (order.rewardPointsEarned ?? calcItemsRewardPoints(items)) || 0;
    const redeemed = order.rewardPointsRedeemed || 0;
    totalRedeemed += redeemed;

    const belongsToUser = String(order.userId || "") === String(userId);
    if (belongsToUser && (order.rewardPointsCredited || order.status === 'delivered')) {
    } else if (!['cancelled', 'failed'].includes(order.status)) {
      totalPending += orderPoints;
    }

    orderSummaries.push({
      _id: order._id,
      orderNumber: order.orderNumber || null,
      status: order.status,
      createdAt: order.createdAt,
      items,
      orderPoints,
      rewardPointsBonus: order.rewardPointsBonus || 0,
      rewardPointsSpendBonus: order.rewardPointsSpendBonus || 0,
      rewardPointsRedeemed: redeemed,
      rewardPointsDiscount: order.rewardPointsDiscount || 0,
      credited: Boolean(order.rewardPointsCredited),
    });
  }

  const refreshedUser = await User.findById(userId)
    .select("rewardPointsBalance")
    .lean();

  const [ledger, earnedRows, rewardedOrderIds] = await Promise.all([
    RewardLedger.find({ userId }).sort({ createdAt: -1 }).limit(50).lean(),
    RewardLedger.aggregate([
      { $match: { userId: user._id, points: { $gt: 0 }, kind: { $nin: ["legacy", "refund"] } } },
      { $group: { _id: null, points: { $sum: "$points" } } },
    ]),
    RewardLedger.distinct("orderId", { userId, kind: "order", orderId: { $ne: null } }),
  ]);
  const ledgerEarned = earnedRows[0]?.points || 0;
  const rewardProgram = await getRewardProgram();
  const ledgerOrderIdSet = new Set(rewardedOrderIds.map(String));
  const legacyOrderEarned = orderSummaries.reduce((sum, order) =>
    order.credited && !ledgerOrderIdSet.has(String(order._id))
      ? sum + (Number(order.orderPoints) || 0)
      : sum, 0);
  return {
    balance: refreshedUser?.rewardPointsBalance || 0,
    balanceValueTk: pointsToTk(refreshedUser?.rewardPointsBalance || 0, rewardProgram.pointsPerTk),
    pointsPerTk: rewardProgram.pointsPerTk,
    totals: {
      earned: ledgerEarned + legacyOrderEarned,
      pending: totalPending,
      redeemed: totalRedeemed,
    },
    orders: orderSummaries,
    activity: ledger.map((row) => ({
      _id: row._id, kind: row.kind, points: row.points, note: row.note,
      createdAt: row.createdAt, expiresAt: row.expiresAt,
    })),
  };
}
