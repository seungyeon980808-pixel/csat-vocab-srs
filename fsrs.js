/**
 * FSRS-4.5 (Free Spaced Repetition Scheduler — DSR Memory Model)
 * Pure mathematical engine (Difficulty, Stability, Retrievability)
 * Works in browser (window.FSRS) and Node.js (module.exports) for unit testing.
 */
(function (root) {
  const DECAY = -0.5;
  const FACTOR = 19 / 81; // Ensures R(S, S) === 0.90 exactly
  const ONE_DAY_MS = 24 * 60 * 60 * 1000;

  // FSRS-4.5 default benchmark weights (w0..w16)
  const W = [
    0.4872, 1.4003, 3.7145, 13.8206, // w0..w3: initial stability for Again, Hard, Good, Easy
    5.1618, 1.2298,                  // w4..w5: initial difficulty
    0.8975, 0.0310,                  // w6..w7: difficulty delta & mean reversion
    1.6474, 0.1367, 1.0461,          // w8..w10: recall stability growth
    2.1072, 0.0793, 0.3246, 1.5870,  // w11..w14: lapse (forget) stability
    0.2272, 2.8755,                  // w15: hard penalty, w16: easy bonus
  ];

  // Ratings: 1 = Again, 2 = Hard, 3 = Good, 4 = Easy
  function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }

  function retrievability(elapsedDays, stability) {
    if (!stability || stability <= 0) return 0;
    const t = Math.max(0, elapsedDays);
    return Math.pow(1 + FACTOR * (t / stability), DECAY);
  }

  function nextInterval(stability, desiredRetention = 0.9) {
    const r = clamp(desiredRetention, 0.75, 0.98);
    const raw = (stability / FACTOR) * (Math.pow(r, 1 / DECAY) - 1);
    return Math.max(1, Math.round(raw));
  }

  function initStability(grade) {
    return Math.max(0.1, W[clamp(grade, 1, 4) - 1]);
  }

  function initDifficulty(grade) {
    return clamp(W[4] - (grade - 3) * W[5], 1, 10);
  }

  function nextDifficulty(d, grade) {
    const d0Good = initDifficulty(3);
    const nextD = d - W[6] * (grade - 3);
    return clamp(W[7] * d0Good + (1 - W[7]) * nextD, 1, 10);
  }

  function nextRecallStability(d, s, r, grade) {
    const hardPenalty = grade === 2 ? W[15] : 1;
    const easyBonus = grade === 4 ? W[16] : 1;
    const growth =
      Math.exp(W[8]) *
      (11 - d) *
      Math.pow(Math.max(0.1, s), -W[9]) *
      (Math.exp(W[10] * (1 - r)) - 1) *
      hardPenalty *
      easyBonus;
    return Math.max(0.1, s * (1 + growth));
  }

  function nextForgetStability(d, s, r) {
    const sf =
      W[11] *
      Math.pow(d, -W[12]) *
      (Math.pow(s + 1, W[13]) - 1) *
      Math.exp(W[14] * (1 - r));
    return clamp(sf, 0.1, Math.max(0.1, s));
  }

  /**
   * Compute updated FSRS state for a card given a review grade (1..4).
   * @param {Object} card - { s, d, lastReview, reps, lapses, interval }
   * @param {number} grade - 1 (Again), 2 (Hard), 3 (Good), 4 (Easy)
   * @param {number} nowMs - current timestamp in ms
   * @param {number} desiredRetention - e.g. 0.85, 0.90, 0.95
   */
  function review(card, grade, nowMs, desiredRetention = 0.9) {
    const isNew = !card || !card.s || card.s <= 0 || !card.lastReview;
    let newS, newD, newInterval, elapsedDays = 0, currentR = 1;

    if (isNew) {
      newD = initDifficulty(grade);
      newS = initStability(grade);
      if (grade === 1) {
        newInterval = 0; // Immediate re-queue in session
      } else if (grade === 2) {
        newInterval = 1;
      } else if (grade === 3) {
        // Sleep consolidation guard: first Good schedules next-day verification (1~2d)
        newInterval = Math.min(2, nextInterval(newS, desiredRetention));
      } else {
        // Easy (<=1.2s instant reflex): fast skip ahead, capped reasonably for 1st pass
        newInterval = Math.min(10, Math.max(3, nextInterval(newS, desiredRetention)));
      }
    } else {
      elapsedDays = Math.max(0, (nowMs - card.lastReview) / ONE_DAY_MS);
      currentR = retrievability(elapsedDays, card.s);
      newD = nextDifficulty(card.d || initDifficulty(3), grade);

      if (grade === 1) {
        newS = nextForgetStability(newD, card.s, currentR);
        newInterval = 0;
      } else {
        // If reviewed same-day (<0.5d), damp stability jump to respect sleep consolidation
        const effectiveR = elapsedDays < 0.5 ? Math.max(currentR, 0.97) : currentR;
        newS = nextRecallStability(newD, card.s, effectiveR, grade);
        newInterval = nextInterval(newS, desiredRetention);
        if (grade === 2) {
          newInterval = Math.min(newInterval, Math.max(1, Math.round((card.interval || 1) * 1.2)));
        }
      }
    }

    const due = newInterval === 0 ? nowMs : nowMs + newInterval * ONE_DAY_MS;
    return {
      s: Number(newS.toFixed(3)),
      d: Number(newD.toFixed(3)),
      interval: newInterval,
      due,
      lastReview: nowMs,
      elapsedDays: Number(elapsedDays.toFixed(3)),
      rBefore: Number(currentR.toFixed(3)),
    };
  }

  /**
   * Current live retrievability (0..1) for any stored card record.
   */
  function currentRetrievability(card, nowMs = Date.now()) {
    if (!card || !card.s || card.s <= 0 || !card.lastReview) return null;
    const elapsedDays = Math.max(0, (nowMs - card.lastReview) / ONE_DAY_MS);
    return retrievability(elapsedDays, card.s);
  }

  /**
   * Load-balancing fuzzing (Anki FSRS best practice):
   * For intervals >= 4 days, pick the least crowded day within +/- 1 day (or +/- 2 for >= 15d)
   * using a map of existing due counts per dayOffset -> count.
   */
  function balanceInterval(baseInterval, dueCountByOffset) {
    if (!dueCountByOffset || baseInterval < 4) return baseInterval;
    const spread = baseInterval >= 15 ? 2 : 1;
    let bestDay = baseInterval;
    let bestLoad = Infinity;
    for (let d = Math.max(2, baseInterval - spread); d <= baseInterval + spread; d++) {
      const load = dueCountByOffset[d] || 0;
      if (load < bestLoad || (load === bestLoad && Math.abs(d - baseInterval) < Math.abs(bestDay - baseInterval))) {
        bestLoad = load;
        bestDay = d;
      }
    }
    return bestDay;
  }

  /**
   * Map reaction time (seconds) + user intent ('good'|'hard'|'again') to FSRS grade (1..4).
   * 3-Zone Reflex Rule (when rtWeighted === true):
   * - <= 1.5s: good -> Easy (<=1.2s) or Good (1.2~1.5s); hard -> Hard; again -> Again
   * - 1.5s ~ 3.0s: 1-sec pass locked -> good/hard -> Hard (2); again -> Again (1)
   * - > 3.0s: timeout -> forced Again (1)
   */
  function mapRtToGrade(intent, sec, rtWeighted = true) {
    if (intent === 'again') return 1;
    if (!rtWeighted) {
      if (intent === 'hard') return 2;
      return 3;
    }
    if (sec > 3.0) return 1;            // >3.0s: auto-Again (timeout = unknown)
    if (intent === 'hard') return 2;
    if (sec > 1.5) return 2;            // 1.5~3.0s: 1-sec pass locked -> Hard
    if (sec <= 1.2) return 4;           // <=1.2s: instant reflex -> Easy
    return 3;                           // 1.2~1.5s: solid reflex -> Good
  }

  const api = {
    W,
    DECAY,
    FACTOR,
    retrievability,
    nextInterval,
    initStability,
    initDifficulty,
    nextDifficulty,
    nextRecallStability,
    nextForgetStability,
    review,
    balanceInterval,
    currentRetrievability,
    mapRtToGrade,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.FSRS = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
