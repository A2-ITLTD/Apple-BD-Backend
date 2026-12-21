const BN_DIGITS = "০১২৩৪৫৬৭৮৯";

/**
 * Convert Bengali digits (০-৯) to ASCII English digits (0-9).
 * Safe for typing, pasting, and API payloads.
 */
export function normalizePhoneDigits(value) {
  if (value === null || value === undefined) return "";
  return String(value).replace(/[০-৯]/g, (d) => String(BN_DIGITS.indexOf(d)));
}
