import SecurityEvent from "../models/SecurityEvent.js";
import VisitorTrack from "../models/VisitorTrack.js";

export function getClientIp(req) {
  const fwd = req?.headers?.["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.trim()) {
    return fwd.split(",")[0].trim();
  }
  const realIp = req?.headers?.["x-real-ip"];
  if (typeof realIp === "string" && realIp.trim()) {
    return realIp.trim();
  }
  return req?.ip || req?.socket?.remoteAddress || "unknown";
}

export function getGeoFromHeaders(req) {
  const country =
    req?.headers?.["cf-ipcountry"] ||
    req?.headers?.["x-vercel-ip-country"] ||
    "";
  const city =
    req?.headers?.["x-vercel-ip-city"] ||
    req?.headers?.["cf-ipcity"] ||
    "";
  return {
    country: String(country || "").slice(0, 64),
    city: String(city || "").slice(0, 64),
  };
}

/**
 * Non-blocking logger for honeypot traps and rate-limit hits.
 */
export function logSecurityEvent(req, { type = "honeypot", reason = "", status = "blocked" } = {}) {
  try {
    const ip = getClientIp(req);
    const { country, city } = getGeoFromHeaders(req);
    SecurityEvent.create({
      ip,
      type,
      route: String(req?.originalUrl || req?.url || "").slice(0, 200),
      method: String(req?.method || "").slice(0, 16),
      reason: String(reason || "").slice(0, 300),
      userAgent: String(req?.headers?.["user-agent"] || "").slice(0, 300),
      country,
      city,
      status,
      createdAt: new Date(),
    }).catch(() => {});
  } catch {
    // never crash request path on logging failure
  }
}

/**
 * Non-blocking upsert for visitor IP tracking & duration heartbeat.
 */
export function trackVisitor(req, { path = "/", seconds = 0, action = "visit", isOrder = false } = {}) {
  try {
    const ip = getClientIp(req);
    if (!ip || ip === "unknown") return;
    const { country, city } = getGeoFromHeaders(req);
    const safeSeconds = Math.min(300, Math.max(0, Number(seconds) || 0));
    const inc = {
      ...(safeSeconds > 0 ? { totalSeconds: safeSeconds } : { visitCount: 1 }),
      ...(isOrder ? { orderCount: 1 } : {}),
    };
    const setFields = {
      lastPath: String(path || "/").slice(0, 200),
      lastAction: String(action || "visit").slice(0, 64),
      lastSeenAt: new Date(),
      userAgent: String(req?.headers?.["user-agent"] || "").slice(0, 300),
    };
    if (country) setFields.country = country;
    if (city) setFields.city = city;

    VisitorTrack.updateOne(
      { ip },
      {
        $set: setFields,
        $inc: inc,
        $setOnInsert: { ip, firstSeenAt: new Date() },
      },
      { upsert: true },
    ).catch(() => {});
  } catch {
    // never crash request path
  }
}
