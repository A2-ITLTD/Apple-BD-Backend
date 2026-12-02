import Order from '../models/Order.js';
import Product from '../models/Product.js';
import User from '../models/User.js';

export const POINTS_PER_TK = 100;

export function pointsToTk(points) {
  return Math.floor(Math.max(0, Number(points)) / POINTS_PER_TK);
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

export function resolveRedeemablePoints(requested, available, maxTkDiscount) {
  const req = Math.max(0, Math.floor(Number(requested) || 0));
  const avail = Math.max(0, Math.floor(Number(available) || 0));
  const capped = Math.min(req, avail);
  const maxPoints = Math.floor(Math.max(0, Number(maxTkDiscount) || 0) * POINTS_PER_TK);
  const redeemable = Math.min(capped, maxPoints);
  const pointsRedeemed = Math.floor(redeemable / POINTS_PER_TK) * POINTS_PER_TK;
  return {
    pointsRedeemed,
    pointsDiscount: pointsToTk(pointsRedeemed),
  };
}

export async function deductUserRewardPoints(userId, points) {
  const amount = Math.max(0, Math.floor(Number(points) || 0));
  if (!userId || amount <= 0) return;
  await User.findByIdAndUpdate(userId, { $inc: { rewardPointsBalance: -amount } });
}

export async function refundUserRewardPoints(userId, points) {
  const amount = Math.max(0, Math.floor(Number(points) || 0));
  if (!userId || amount <= 0) return;
  await User.findByIdAndUpdate(userId, { $inc: { rewardPointsBalance: amount } });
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

  await User.findByIdAndUpdate(creditUserId, { $inc: { rewardPointsBalance: earned } });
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

  let totalEarned = 0;
  let totalPending = 0;
  let totalRedeemed = 0;

  const orderSummaries = [];
  for (const order of orders) {
    if (order.status === 'delivered' && !order.rewardPointsCredited) {
      await creditOrderRewardPoints(order, String(userId));
    }

    const items = await enrichOrderItemsWithRewardPoints(order.items);
    const orderPoints = calcItemsRewardPoints(items);
    const redeemed = order.rewardPointsRedeemed || 0;
    totalRedeemed += redeemed;

    const belongsToUser = String(order.userId || "") === String(userId);
    if (belongsToUser && (order.rewardPointsCredited || order.status === 'delivered')) {
      totalEarned += order.rewardPointsEarned ?? orderPoints;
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
      rewardPointsRedeemed: redeemed,
      rewardPointsDiscount: order.rewardPointsDiscount || 0,
      credited: Boolean(order.rewardPointsCredited),
    });
  }

  const refreshedUser = await User.findById(userId)
    .select("rewardPointsBalance")
    .lean();

  return {
    balance: refreshedUser?.rewardPointsBalance || 0,
    balanceValueTk: pointsToTk(refreshedUser?.rewardPointsBalance || 0),
    pointsPerTk: POINTS_PER_TK,
    totals: {
      earned: totalEarned,
      pending: totalPending,
      redeemed: totalRedeemed,
    },
    orders: orderSummaries,
  };
}
