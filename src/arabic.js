// Combining marks (tashkeel, Quranic marks), tatweel, and invisible direction/joiner characters.
const REMOVED = /[ؐ-ًؚ-ٰٟۖ-ۜ۟-۪ۤۧۨ-ۭـ؜​-‏‪-‮⁠-⁩﻿]/g;

/**
 * Removes tashkeel and unifies spacing. Letters are deliberately NOT folded
 * (أ/ا, ة/ه, ى/ي): the host lists those spellings as accepted variants.
 */
export function normalizeAnswer(text) {
  return String(text).normalize('NFKC').replace(REMOVED, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function matchesAnswer(text, acceptedAnswers) {
  const candidate = normalizeAnswer(text);
  return candidate !== '' && acceptedAnswers.some((answer) => normalizeAnswer(answer) === candidate);
}
