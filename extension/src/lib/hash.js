// Perceptual average-hash (aHash) for slide-screenshot dedupe. Pure logic:
// the caller (service worker) downscales the screenshot to a small grayscale
// grid and passes the pixel values here.

export const HASH_W = 16;
export const HASH_H = 16;
// 16x16 = 256 bits. Two captures of the same slide (cursor moves, clock,
// small video inset) typically differ in only a few bits; a real slide
// change differs in far more. <=12 bits (~5%) counts as "same slide".
export const DUPLICATE_MAX_DISTANCE = 12;

/** Mean grayscale value (0-255) of the first w*h pixels. Throws on bad input. */
export function meanLuminance(gray, w = HASH_W, h = HASH_H) {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
    throw new Error(`aHash dimensions must be positive integers, got ${w}x${h}`);
  }
  const n = w * h;
  if (!gray || gray.length < n) {
    throw new Error(`aHash needs ${n} pixels, got ${gray?.length ?? 0}`);
  }
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = gray[i];
    if (!Number.isFinite(v)) {
      throw new Error(`aHash pixel ${i} is not finite (${v}); refusing to hash corrupt input`);
    }
    sum += v;
  }
  return sum / n;
}

/**
 * @param {ArrayLike<number>} gray grayscale values 0-255, length w*h
 * @returns {string} hex hash, ceil(w*h/4) chars
 *
 * Threshold is (mean + 128) / 2, not the bare mean: a purely mean-relative
 * hash gives uniform black and uniform white the identical all-ones hash,
 * so a blank/black screen would dedupe against a blank white slide and be
 * lost. Blending the mean toward mid-gray folds absolute brightness into
 * the bits (black -> all 0, white -> all 1) while keeping the hash format
 * and near-duplicate behaviour for real slides. Callers also store the
 * mean luminance alongside the hash (see isDuplicateSlide).
 */
export function aHash(gray, w = HASH_W, h = HASH_H) {
  const mean = meanLuminance(gray, w, h); // validates dims + finite pixels
  const n = w * h;
  const threshold = (mean + 128) / 2;
  let hex = '';
  for (let i = 0; i < n; i += 4) {
    let nibble = 0;
    for (let b = 0; b < 4 && i + b < n; b++) {
      if (gray[i + b] >= threshold) nibble |= 1 << (3 - b);
    }
    hex += nibble.toString(16);
  }
  return hex;
}

const POPCOUNT = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];

/** Hamming distance between two hex hashes. Infinity if incomparable. */
export function hammingDistance(a, b) {
  if (!a || !b || a.length !== b.length) return Infinity;
  let dist = 0;
  for (let i = 0; i < a.length; i++) {
    const av = parseInt(a[i], 16);
    const bv = parseInt(b[i], 16);
    if (Number.isNaN(av) || Number.isNaN(bv)) return Infinity;
    const x = av ^ bv;
    dist += POPCOUNT[x];
  }
  return dist;
}

// A large brightness jump is a different slide even if the bit pattern is
// close (blank white -> blank black, lights off, screen share stops).
export const DUPLICATE_MAX_MEAN_DIFF = 32;

/**
 * @param {number} [mean] mean luminance of the candidate slide, if known
 * @param {number} [lastMean] mean luminance of the last kept slide, if known
 */
export function isDuplicateSlide(hash, lastHash, maxDistance = DUPLICATE_MAX_DISTANCE, mean, lastMean) {
  if (!hash || !lastHash) return false;
  if (
    Number.isFinite(mean) &&
    Number.isFinite(lastMean) &&
    Math.abs(mean - lastMean) > DUPLICATE_MAX_MEAN_DIFF
  ) {
    return false;
  }
  return hammingDistance(hash, lastHash) <= maxDistance;
}
