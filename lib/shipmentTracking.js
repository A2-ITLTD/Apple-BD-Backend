import Order from '../models/Order.js';
import { fetchCourierTracking } from './couriers/index.js';
import { COURIER_LABELS } from './couriers/constants.js';
import { anyCourierSyncConfigured, isCourierSyncConfigured } from './couriers/syncConfig.js';
import {
  extractTrackingIdFromUrl,
  inferCourierFromUrl,
} from './couriers/trackingUtils.js';
import { applyCourierStatusToOrder } from './courierStatusMap.js';
import { stampOrderWarranty, voidOrderWarranty } from './warranty.js';
import { transitionOrderInventory } from './inventory.js';

function resolveTrackingRef(shipment) {
  if (!shipment) return { courier: null, trackingId: null };

  let courier = shipment.courier || null;
  let trackingId = shipment.trackingId ? String(shipment.trackingId).trim() : null;

  if (shipment.trackingUrl) {
    if (!courier) courier = inferCourierFromUrl(shipment.trackingUrl);
    if (!trackingId) {
      trackingId = extractTrackingIdFromUrl(courier, shipment.trackingUrl);
    }
  }

  return { courier, trackingId };
}

async function canSyncCourier(courier) {
  if (!courier) return false;
  if (courier === 'steadfast') return true;
  return isCourierSyncConfigured(courier);
}

export async function syncOrderShipment(orderDoc, { force = false } = {}) {
  const order = orderDoc?.save ? orderDoc : await Order.findById(orderDoc);
  if (!order) return { ok: false, reason: 'order_not_found' };

  const { courier, trackingId } = resolveTrackingRef(order.shipment);
  if (!courier || !trackingId) {
    return { ok: false, reason: 'missing_courier_or_tracking' };
  }

  if (!(await canSyncCourier(courier))) {
    return { ok: false, reason: 'courier_sync_not_available' };
  }

  if (courier !== order.shipment.courier) order.shipment.courier = courier;
  if (trackingId !== order.shipment.trackingId) order.shipment.trackingId = trackingId;

  const lastSyncAt = order.shipment.lastSyncAt ? new Date(order.shipment.lastSyncAt) : null;
  if (!force && lastSyncAt && Date.now() - lastSyncAt.getTime() < 2 * 60 * 1000) {
    return { ok: true, skipped: true, order };
  }

  const result = await fetchCourierTracking(courier, trackingId);

  if (result.configured === false && courier !== 'steadfast') {
    return { ok: false, reason: 'courier_api_not_configured' };
  }

  const previousStatus = order.status;
  if (result.courierStatus) {
    order.shipment.courierStatus = result.courierStatus;
    await applyCourierStatusToOrder(order, result.courierStatus, courier);
    // Automatic warranty tracking based on courier status
    const rawLower = String(result.courierStatus).toLowerCase();
    if (rawLower.includes('delivered') && !rawLower.includes('not delivered')) {
      stampOrderWarranty(order, order.shipment.deliveredAt || new Date());
    } else if (rawLower.includes('return') || rawLower.includes('cancel')) {
      voidOrderWarranty(order, `Courier: ${result.courierStatus}`);
    }
  }

  if (result.events?.length) {
    order.shipment.trackingEvents = result.events.map((e) => ({
      status: e.status,
      message: e.message,
      at: e.at ? new Date(e.at) : new Date(),
      source: 'courier',
    }));
  }

  order.shipment.lastSyncAt = new Date();

  // The raw courier phrase is kept verbatim in shipment.courierStatus. It is
  // also translated into an internal status only when it exactly matches a
  // known courier status (see courierStatusMap.js), so phrases like
  // "At Delivery Hub" can never be mistaken for "Delivered". Changes are
  // recorded in statusHistory with changedBy "courier:<slug>".

  // handedToCourierAt is a metadata timestamp (when courier events first
  // appeared), not the order status — safe to record without touching status.
  if (result.events?.length && !order.shipment.handedToCourierAt) {
    order.shipment.handedToCourierAt = new Date();
  }

  order.updatedAt = new Date();
  const inventoryChange =
    order.status !== previousStatus && ['cancelled', 'failed'].includes(order.status)
      ? await transitionOrderInventory(order, { reserve: false })
      : null;
  try {
    await order.save();
  } catch (saveError) {
    await inventoryChange?.rollback();
    throw saveError;
  }
  return { ok: true, order, sync: result };
}

export async function syncActiveShipments(limit = 20) {
  const orders = await Order.find({
    status: { $nin: ['delivered', 'cancelled', 'failed'] },
    $or: [
      {
        'shipment.courier': { $ne: null },
        'shipment.trackingId': { $ne: null },
      },
      { 'shipment.trackingUrl': { $ne: null } },
    ],
  })
    .sort({ 'shipment.lastSyncAt': 1, updatedAt: -1 })
    .limit(limit);

  const results = [];
  for (const order of orders) {
    try {
      const { courier } = resolveTrackingRef(order.shipment);
      if (courier === 'steadfast' || (await anyCourierSyncConfigured())) {
        results.push(await syncOrderShipment(order, { force: false }));
      }
    } catch (err) {
      results.push({ ok: false, orderId: order._id, error: err.message });
    }
  }
  return results;
}

export function appendAdminTrackingEvent(order, message, status = 'handed_to_courier') {
  const courierLabel = COURIER_LABELS[order.shipment?.courier] || order.shipment?.courier;
  if (!order.shipment) order.shipment = { trackingEvents: [] };
  order.shipment.trackingEvents = [
    ...(order.shipment.trackingEvents || []),
    {
      status,
      message: message || `Parcel handed over to ${courierLabel || 'courier'}`,
      at: new Date(),
      source: 'admin',
    },
  ];
}

export function appendManualTrackingEvent(order, { status, message }) {
  if (!order.shipment) order.shipment = { trackingEvents: [] };
  const label = message || status || 'Update';
  order.shipment.trackingEvents = [
    ...(order.shipment.trackingEvents || []),
    {
      status: status || 'update',
      message: label,
      at: new Date(),
      source: 'admin',
    },
  ];
  order.shipment.courierStatus = label;
}
