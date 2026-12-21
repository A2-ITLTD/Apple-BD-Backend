// On-the-fly responsive image variants for locally-stored uploads.
//
// The storefront is a static export, so the Next.js image optimizer can't run
// on a server. Instead the frontend's custom image loader appends `?w=<width>`
// (and optional `&q=<quality>`) to local upload URLs and this middleware
// produces + caches a resized webp variant with sharp. Source files are never
// modified (stored URLs keep working), and the generated variants live in a
// private cache folder outside the public /uploads root.
import path from "path";
import fs from "fs/promises";
import crypto from "crypto";
import sharp from "sharp";
import { PUBLIC_DIR, UPLOADS_ROOT } from "./assetStore.js";

const CACHE_ROOT = path.join(PUBLIC_DIR, ".uploads-cache");
const SKIP_EXTS = new Set([
  ".mp4",
  ".webm",
  ".mov",
  ".ogg",
  ".m4v",
  ".gif",
  ".svg",
]);

function clampWidth(w) {
  const n = Number.parseInt(w, 10);
  if (!Number.isFinite(n)) return null;
  return Math.min(4096, Math.max(32, n));
}

function clampQuality(q) {
  const n = Number.parseInt(q, 10);
  if (!Number.isFinite(n)) return 75;
  return Math.min(95, Math.max(30, n));
}

async function ensureVariant(srcFull, rel, width, quality, trim) {
  const stat = await fs.stat(srcFull);
  const key = `${rel}|${stat.mtimeMs}|${stat.size}|${width}|${quality}|${trim ? 1 : 0}`;
  const hash = crypto.createHash("sha1").update(key).digest("hex");
  const ext = path.extname(rel).toLowerCase() || ".webp";
  const dir = path.join(CACHE_ROOT, path.dirname(rel));
  const outPath = path.join(dir, `${path.basename(rel, ext)}.${hash}.webp`);

  try {
    const cached = await fs.readFile(outPath);
    return cached;
  } catch {
    // not cached yet
  }

  let pipeline = sharp(srcFull).rotate();
  if (trim) pipeline = pipeline.trim({ threshold: 10 });
  const buffer = await pipeline
    .resize({ width, withoutEnlargement: true })
    .webp({ quality, effort: 4 })
    .toBuffer();

  await fs.mkdir(dir, { recursive: true });
  const tmp = `${outPath}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tmp, buffer);
  await fs.rename(tmp, outPath);
  return buffer;
}

export async function imageVariantMiddleware(req, res, next) {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  const width = clampWidth(req.query.w);
  if (!width) return next();

  try {
    let rel;
    try {
      rel = decodeURIComponent(req.path).replace(/^\/+/, "");
    } catch {
      return next();
    }
    const ext = path.extname(rel).toLowerCase();
    if (!ext || SKIP_EXTS.has(ext)) return next();

    const srcFull = path.resolve(UPLOADS_ROOT, rel);
    if (!srcFull.startsWith(UPLOADS_ROOT + path.sep)) return next();

    const quality = clampQuality(req.query.q);
    const trim =
      req.query.trim === "1" || req.query.trim === "true";
    const variant = await ensureVariant(srcFull, rel, width, quality, trim);

    res.setHeader("Content-Type", "image/webp");
    res.setHeader("Cache-Control", "public, max-age=2592000, immutable");
    res.setHeader("X-Image-Variant", `${width}w`);
    return res.send(variant);
  } catch {
    // Missing/unreadable source or unsupported image: let the normal static
    // handler serve the original file.
    return next();
  }
}
