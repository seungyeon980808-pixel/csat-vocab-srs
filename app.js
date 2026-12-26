(() => {
  const STORAGE_KEY = 'csat_vocab_srs_v1';
  const DECK_SIZE = 40;
  const ONE_DAY_MS = 24 * 60 * 60 * 1000;
  const LEECH_LAPSES = 3;
  const MASTER_STABILITY_DAYS = 3.0;
  const AUTO_CONTEXT_STABILITY_DAYS = 7.0;

  const FSRS = window.FSRS;
  // Multi-pack architecture: merges all loaded packs cleanly
  const ALL_WORDS = Object.values(window.VOCAB_PACKS || { default: window.VOCAB_DATA || [] }).flat();
  const WORDS_BY_ID = new Map(ALL_WORDS.map(w => [w.id, w]));
  const ORDER_BY_DAY = [...ALL_WORDS].sort((a, b) => a.day - b.day || a.num - b.num);
  const ORDER_BY_FREQ = [...ALL_WORDS].sort((a, b) => b.examCount - a.examCount || b.totalCount - a.totalCount || a.id - b.id);
  const TOTAL_WM_CSAT_TOKENS = ALL_WORDS.reduce((s, w) => s + (w.totalCount || 0), 0) || 1;

  function todayStr(offsetDays = 0) {
    const d = new Date(Date.now() + offsetDays * ONE_DAY_MS);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function shuffle(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function getExamples(wordObj) {
    if (Array.isArray(wordObj.examples) && wordObj.examples.length > 0) return wordObj.examples;
    if (wordObj.example) return [wordObj.example];
    return [];
  }

  function defaultState() {
    return {
      cards: {}, // id -> { s, d, interval, due, lastReview, reps, lapses, hardCount, goodCount, stage2Done, lastTimeMs, totalTimeMs, attempts, exIdx, memo }
      settings: {
        mode: 'smart',
        order: 'freq',
        deckIdx: 0,
        stage: 1,
        quizMode: false,
        sessionSize: 15,
        showPron: true,
        darkMode: false,
        desiredRetention: 0.9,
        rtWeighted: true,
        autoContext: true,
        shuffle: true,
        unlockStage2: false,
      },
      stats: {
        todayDate: todayStr(),
        todayCount: 0,
        totalTimeMs: 0,
        timedCount: 0,
        counts: { again: 0, hard: 0, good: 0 },
        speedBuckets: { fast: 0, warn: 0, slow: 0 },
        daily: {},
      },
      history: [],
    };
  }

  // Seamless migration from v1 SM-2 records to FSRS DSR records
  function migrateCard(raw) {
    if (!raw) return null;
    if (typeof raw.s === 'number' && typeof raw.d === 'number') return raw;
    const interval = raw.interval || 0;
    const reps = raw.reps || 0;
    const s = interval > 0 ? interval : (reps > 0 ? 1.5 : 0);
    const d = Math.min(10, Math.max(1, 5.2 + (raw.lapses || 0) * 0.8 - reps * 0.25));
    const lastReview = raw.due && interval > 0 ? raw.due - interval * ONE_DAY_MS : (raw.attempts > 0 ? Date.now() - ONE_DAY_MS : 0);
    return { ...raw, s: Number(s.toFixed(2)), d: Number(d.toFixed(2)), lastReview };
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      const parsed = JSON.parse(raw);
      const base = defaultState();
      const cards = {};
      for (const [k, v] of Object.entries(parsed.cards || {})) {
        cards[k] = migrateCard(v);
      }
      const merged = {
        cards,
        settings: { ...base.settings, ...(parsed.settings || {}) },
        stats: {
          ...base.stats,
          ...(parsed.stats || {}),
          counts: { ...base.stats.counts, ...(parsed.stats?.counts || {}) },
          speedBuckets: { ...base.stats.speedBuckets, ...(parsed.stats?.speedBuckets || {}) },
          daily: parsed.stats?.daily || {},
        },
        history: Array.isArray(parsed.history) ? parsed.history : [],
      };
      if (merged.stats.todayDate !== todayStr()) {
        merged.stats.todayDate = todayStr();
        merged.stats.todayCount = 0;
      }
      return merged;
    } catch {
      return defaultState();
    }
  }

  let state = loadState();
  function saveState() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  }

  let queue = [];
  let currentCard = null;
  let currentIsContext = false;
  let currentExIdx = 0;
  let revealed = false;
  let quizAnswered = false;
  let cardStartMs = 0;
  let lockedElapsedMs = 0;
  let rafId = null;
  let toastTimer = null;
  let undoSnapshot = null;
  let soloModifier = null;

  const $ = id => document.getElementById(id);

  function toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
  }

  function getOrderedList(order = state.settings.order) {
    return order === 'freq' ? ORDER_BY_FREQ : ORDER_BY_DAY;
  }

  function getDeckWords(deckIdx = state.settings.deckIdx, order = state.settings.order) {
    const list = getOrderedList(order);
    return list.slice(deckIdx * DECK_SIZE, deckIdx * DECK_SIZE + DECK_SIZE);
  }

  function getCardRecord(id) {
    const r = state.cards[id];
    if (r) {
      return {
        s: r.s || 0,
        d: r.d || FSRS.initDifficulty(3),
        interval: r.interval || 0,
        due: r.due || 0,
        lastReview: r.lastReview || 0,
        reps: r.reps || 0,
        lapses: r.lapses || 0,
        hardCount: r.hardCount || 0,
        goodCount: r.goodCount || 0,
        stage2Done: !!r.stage2Done,
        lastTimeMs: r.lastTimeMs ?? null,
        totalTimeMs: r.totalTimeMs || 0,
        attempts: r.attempts || 0,
        exIdx: r.exIdx || 0,
        memo: r.memo || '',
      };
    }
    return {
      s: 0,
      d: FSRS.initDifficulty(3),
      interval: 0,
      due: 0,
      lastReview: 0,
      reps: 0,
      lapses: 0,
      hardCount: 0,
      goodCount: 0,
      stage2Done: false,
      lastTimeMs: null,
      totalTimeMs: 0,
      attempts: 0,
      exIdx: 0,
      memo: '',
    };
  }

  function isLongTermMastered(rec) {
    return !!rec && (rec.s || 0) >= MASTER_STABILITY_DAYS && (rec.reps || 0) >= 1;
  }

  function isShortTermLearning(rec) {
    return !!rec && !isLongTermMastered(rec) && ((rec.attempts || 0) >= 1 || (rec.s || 0) > 0);
  }

  function isLeech(rec) {
    return (rec?.lapses || 0) >= LEECH_LAPSES;
  }

  function getDeckStats(deckIdx, order = state.settings.order) {
    const words = getDeckWords(deckIdx, order);
    let mastered = 0;
    let learning = 0;
    let due = 0;
    const now = Date.now();
    for (const w of words) {
      const rec = state.cards[w.id];
      if (!rec) continue;
      if (isLongTermMastered(rec)) mastered++;
      else if (isShortTermLearning(rec)) learning++;
      if ((rec.due || 0) > 0 && rec.due <= now) due++;
    }
    const pct = words.length ? Math.round((mastered / words.length) * 100) : 0;
    const learnPct = words.length ? Math.round(((mastered + learning) / words.length) * 100) : 0;
    return { total: words.length, mastered, learning, due, pct, learnPct, unlockedStage2: pct === 100 };
  }

  function getWeakWords() {
    return ALL_WORDS
      .map(w => ({ word: w, rec: getCardRecord(w.id) }))
      .filter(x => x.rec.lapses > 0 || x.rec.hardCount > 0 || (x.rec.attempts > 0 && x.rec.d >= 6.8))
      .sort((a, b) =>
        (b.rec.lapses * 3 + b.rec.hardCount + b.rec.d * 0.4) -
        (a.rec.lapses * 3 + a.rec.hardCount + a.rec.d * 0.4) ||
        b.word.examCount - a.word.examCount
      );
  }

  function calcCoverage() {
    let masteredTok = 0;
    let learnTok = 0;
    for (const w of ALL_WORDS) {
      const rec = state.cards[w.id];
      if (!rec) continue;
      const tc = w.totalCount || 0;
      if (isLongTermMastered(rec)) {
        masteredTok += tc;
        learnTok += tc;
      } else if (isShortTermLearning(rec)) {
        learnTok += tc;
      }
    }
    return {
      masterPct: (masteredTok / TOTAL_WM_CSAT_TOKENS) * 100,
      learnPct: (learnTok / TOTAL_WM_CSAT_TOKENS) * 100,
    };
  }

  function populateDeckSelector() {
    const sel = $('selectDeck');
    const order = state.settings.order;
    const totalDecks = Math.ceil(ALL_WORDS.length / DECK_SIZE);
    sel.innerHTML = '';
    for (let i = 0; i < totalDecks; i++) {
      const ds = getDeckStats(i, order);
      const words = getDeckWords(i, order);
      const opt = document.createElement('option');
      opt.value = i;
      if (order === 'freq') {
        const hi = words[0]?.examCount ?? 0;
        const lo = words[words.length - 1]?.examCount ?? 0;
        opt.textContent = `세트 ${String(i + 1).padStart(2, '0')} (${hi}–${lo}회) · ${ds.pct}%`;
      } else {
        opt.textContent = `DAY ${String(i + 1).padStart(2, '0')} · ${ds.pct}%`;
      }
      if (i === state.settings.deckIdx) opt.selected = true;
      sel.appendChild(opt);
    }
  }

  function maybeShuffle(list) {
    return state.settings.shuffle ? shuffle(list) : list;
  }

  function sortDueByUrgency(list, now) {
    // FSRS optimal queue: lowest current Retrievability (most urgent to save) first, then light shuffle
    return [...list].sort((a, b) => {
      const ra = FSRS.currentRetrievability(state.cards[a.id], now) ?? 0;
      const rb = FSRS.currentRetrievability(state.cards[b.id], now) ?? 0;
      return ra - rb;
    });
  }

  function buildQueue() {
    const mode = state.settings.mode;
    const now = Date.now();
    let candidates = [];

    if (mode === 'smart') {
      const dueAll = sortDueByUrgency(
        ORDER_BY_FREQ.filter(w => {
          const rec = state.cards[w.id];
          return rec && rec.due > 0 && rec.due <= now;
        }),
        now
      );
      const unseen = ORDER_BY_FREQ.filter(w => !state.cards[w.id] || state.cards[w.id].attempts === 0);
      const newBatch = unseen.slice(0, Math.max(20, state.settings.sessionSize || 40));
      candidates = [...dueAll, ...maybeShuffle(newBatch)];
    } else if (mode === 'due-all') {
      candidates = sortDueByUrgency(
        ORDER_BY_FREQ.filter(w => {
          const rec = state.cards[w.id];
          return rec && rec.due > 0 && rec.due <= now;
        }),
        now
      );
    } else if (mode === 'weak-all') {
      candidates = maybeShuffle(getWeakWords().map(x => x.word));
    } else {
      const words = getDeckWords();
      if (state.settings.stage === 1) {
        const dueList = [];
        const newList = [];
        const learningList = [];
        const masteredList = [];
        for (const w of words) {
          const rec = getCardRecord(w.id);
          if (rec.due > 0 && rec.due <= now) dueList.push(w);
          else if (rec.attempts === 0) newList.push(w);
          else if (!isLongTermMastered(rec)) learningList.push(w);
          else masteredList.push(w);
        }
        candidates = [...sortDueByUrgency(dueList, now), ...maybeShuffle(newList), ...maybeShuffle(learningList)];
        if (candidates.length === 0) candidates = maybeShuffle(masteredList);
      } else {
        const withEx = words.filter(w => getExamples(w).length > 0);
        const pending = withEx.filter(w => !getCardRecord(w.id).stage2Done);
        candidates = maybeShuffle(pending.length > 0 ? pending : withEx);
      }
    }

    const limit = state.settings.sessionSize;
    queue = limit > 0 ? candidates.slice(0, limit) : [...candidates];
    nextCard();
  }

  function highlightWordInSentence(sentence, word) {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const stem = word.length > 4 ? word.slice(0, -1) : word;
    const escStem = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`\\b(${escaped}[a-z]*|${escStem}[a-z]{0,4})\\b`, 'gi');
    return sentence.replace(re, '<span class="hl-word">$1</span>');
  }

  function startPulseTimer() {
    stopPulseTimer();
    cardStartMs = performance.now();
    lockedElapsedMs = 0;
    const timerEl = $('reflexTimer');
    const fillEl = $('pulseFill');
    const statusEl = $('reflexFeedback');

    function tick() {
      const sec = (performance.now() - cardStartMs) / 1000;
      timerEl.textContent = `${sec.toFixed(1)}s`;
      fillEl.style.width = `${Math.min(100, (sec / 3.0) * 100)}%`;
      const cls = sec <= 1.5 ? 'fast' : sec <= 3.0 ? 'warn' : 'slow';
      timerEl.className = `timer mono ${cls}`;
      fillEl.className = `pulse-fill ${cls}`;
      statusEl.className = `reflex-status ${cls}`;
      if (sec <= 1.5) statusEl.textContent = '1.5초 이내 · 1초 컷 통과 구간';
      else if (sec <= 3.0) statusEl.textContent = '1.5초 초과 · 느림 구간 (3초 넘기면 모름 처리)';
      else statusEl.textContent = '3.0초 초과 · 모름 확정 구간';
      if (!revealed) rafId = requestAnimationFrame(tick);
    }
    rafId = requestAnimationFrame(tick);
  }

  function stopPulseTimer() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function renderCurrentExample() {
    if (!currentCard) return;
    const exs = getExamples(currentCard);
    if (exs.length === 0) {
      $('cardExampleBox').classList.add('hidden');
      return;
    }
    const idx = currentExIdx % exs.length;
    const html = highlightWordInSentence(exs[idx], currentCard.word);

    if (currentIsContext) {
      $('stage2Sentence').innerHTML = html;
      $('btnCycleExTop').classList.toggle('hidden', exs.length <= 1);
      $('stage2Cap').textContent = `기출 문맥 전이 (${idx + 1}/${exs.length}) — 밑줄 어휘 해석`;
    } else {
      $('cardExampleBox').classList.remove('hidden');
      $('cardExample').innerHTML = html;
      $('exampleCounter').textContent = `기출 예문 ${idx + 1}/${exs.length}`;
      $('btnCycleEx').classList.toggle('hidden', exs.length <= 1);
    }
  }

  function cycleExample(e) {
    if (e) e.stopPropagation();
    if (!currentCard) return;
    const exs = getExamples(currentCard);
    if (exs.length <= 1) return;
    currentExIdx = (currentExIdx + 1) % exs.length;
    renderCurrentExample();
  }

  function buildQuizOptions(card) {
    const grid = $('quizGrid');
    grid.innerHTML = '';
    const distractors = [];
    const used = new Set([card.id]);
    // Cognitive bonus: include a real confusable as a distractor when available!
    if (Array.isArray(card.confusables)) {
      for (const cf of card.confusables) {
        const found = ALL_WORDS.find(w => w.word.toLowerCase() === cf.w.toLowerCase());
        if (found && !used.has(found.id) && distractors.length < 1) {
          used.add(found.id);
          distractors.push(found);
        }
      }
    }
    while (distractors.length < 3 && used.size < ALL_WORDS.length) {
      const cand = ALL_WORDS[Math.floor(Math.random() * ALL_WORDS.length)];
      if (!used.has(cand.id) && cand.meaning !== card.meaning) {
        used.add(cand.id);
        distractors.push(cand);
      }
    }
    const choices = shuffle([card, ...distractors]);
    choices.forEach((ch, idx) => {
      const btn = document.createElement('button');
      btn.className = 'quiz-opt';
      btn.dataset.correct = ch.id === card.id ? '1' : '0';
      btn.innerHTML = `<span class="opt-key">${idx + 1}</span><span>${ch.meaning}</span>`;
      btn.addEventListener('click', e => {
        e.stopPropagation();
        handleQuizChoice(btn, ch.id === card.id);
      });
      grid.appendChild(btn);
    });
  }

  function handleQuizChoice(btn, isCorrect) {
    if (quizAnswered || !currentCard) return;
    quizAnswered = true;
    revealed = true;
    stopPulseTimer();
    lockedElapsedMs = Math.max(100, performance.now() - cardStartMs);
    const sec = lockedElapsedMs / 1000;

    document.querySelectorAll('.quiz-opt').forEach(b => {
      b.disabled = true;
      if (b.dataset.correct === '1') b.classList.add('correct');
    });
    if (!isCorrect) btn.classList.add('wrong');

    const intent = !isCorrect ? 'again' : 'good';
    const grade = FSRS.mapRtToGrade(intent, sec, state.settings.rtWeighted);
    commitRating(intent, false, grade);
    showRevealedDetails(sec, grade, true);
    $('quizNextRow').classList.remove('hidden');
  }

  function renderConfusables(card, shouldShow) {
    const box = $('confusableBox');
    const confs = card.confusables || [];
    if (!shouldShow || confs.length === 0) {
      box.classList.add('hidden');
      return;
    }
    box.classList.remove('hidden');
    $('confusableList').innerHTML = confs
      .map(c => `<span><b>${c.w}</b> ${c.m}</span>`)
      .join('');
  }

  function showRevealedDetails(sec, forcedGrade = null, isQuiz = false) {
    $('answerBox').classList.remove('hidden');
    $('wordBlock').classList.remove('hidden');

    $('cardPron').textContent = currentCard.pron;
    $('cardPron').classList.toggle('hidden', !state.settings.showPron);
    $('cardMeaning').textContent = currentCard.meaning;

    const rec = getCardRecord(currentCard.id);
    const now = Date.now();
    const ret = state.settings.desiredRetention;
    $('leechPill').classList.toggle('hidden', !isLeech(rec));
    $('inputCardMemo').value = rec.memo || '';

    // Show confusable contrastive pairs when slow (>1.5s), leech, prior lapse, or quiz wrong
    const showConf = isLeech(rec) || rec.lapses > 0 || sec > 1.5 || forcedGrade === 1;
    renderConfusables(currentCard, showConf);

    if (!currentIsContext || isQuiz) {
      renderCurrentExample();
    } else {
      $('cardExampleBox').classList.add('hidden');
    }

    const rNow = FSRS.currentRetrievability(rec, now);
    const dsrText = rec.s > 0
      ? `FSRS · R ${Math.round((rNow ?? 1) * 100)}% · 안정성 S ${rec.s.toFixed(1)}일 · 난이도 D ${rec.d.toFixed(1)}/10 · 오답 ${rec.lapses}`
      : `신규 단어 · 목표 기억률 ${Math.round(ret * 100)}%`;
    $('cardSrsMeta').textContent = dsrText;

    const fb = $('reflexFeedback');
    if (isQuiz) {
      if (forcedGrade === 4) {
        fb.className = 'reflex-status fast';
        fb.textContent = `${sec.toFixed(1)}s · 초고속 정답 (FSRS Easy)`;
      } else if (forcedGrade === 3) {
        fb.className = 'reflex-status fast';
        fb.textContent = `${sec.toFixed(1)}s · 정답 (FSRS Good)`;
      } else if (forcedGrade === 2) {
        fb.className = 'reflex-status warn';
        fb.textContent = `${sec.toFixed(1)}s · 정답이지만 느림 (FSRS Hard)`;
      } else {
        fb.className = 'reflex-status slow';
        fb.textContent = `${sec.toFixed(1)}s · 오답 (FSRS Again · 재출제)`;
      }
      return;
    }

    // 3-Zone Honest Reflex Button Logic:
    // Zone 1 (<=1.5s): 모름 / 헷갈림 / 1초 컷 (All 3 open; Space -> 1초 컷)
    // Zone 2 (1.5~3.0s): 모름 / 느림·보류 / [1초 컷 잠김] (Space -> 느림·보류)
    // Zone 3 (>3.0s): 모름 (시간 초과) / [보류 잠김] / [1초 컷 잠김] (Space -> 모름)
    const rtStrict = state.settings.rtWeighted;
    const isSlowZone = rtStrict && sec > 1.5 && sec <= 3.0;
    const isTimeoutZone = rtStrict && sec > 3.0;
    const predGoodGrade = FSRS.mapRtToGrade('good', sec, rtStrict);
    const prevHard = FSRS.review(rec, 2, now, ret);
    const prevGood = FSRS.review(rec, predGoodGrade, now, ret);

    const btnGood = document.querySelector('.rate-cell.good');
    const btnHard = document.querySelector('.rate-cell.hard');
    const btnAgain = document.querySelector('.rate-cell.again');

    btnAgain.disabled = false;
    $('lblAgain').textContent = '3카드 뒤 재출제';

    if (!rtStrict || sec <= 1.5) {
      $('lblAgainTitle').textContent = '모름';
      $('lblHardTitle').textContent = '헷갈림';
      $('lblHard').textContent = `${prevHard.interval}일 뒤`;
      $('lblGoodTitle').textContent = sec <= 1.2 ? '1초 컷 (초고속)' : '1초 컷';
      $('lblGood').textContent = `${prevGood.interval}일 뒤`;
      btnHard.disabled = false;
      btnGood.disabled = false;
    } else if (isSlowZone) {
      $('lblAgainTitle').textContent = '모름';
      $('lblHardTitle').textContent = '느림 · 보류';
      $('lblHard').textContent = `${prevHard.interval}일 뒤`;
      $('lblGoodTitle').textContent = '1초 컷 잠김';
      $('lblGood').textContent = '1.5초 초과';
      btnHard.disabled = false;
      btnGood.disabled = true;
    } else {
      // > 3.0s: timeout -> forced Again (모름)
      $('lblAgainTitle').textContent = '모름 (시간 초과)';
      $('lblHardTitle').textContent = '보류 잠김';
      $('lblHard').textContent = '3.0초 초과';
      $('lblGoodTitle').textContent = '1초 컷 잠김';
      $('lblGood').textContent = '3.0초 초과';
      btnHard.disabled = true;
      btnGood.disabled = true;
    }

    document.querySelectorAll('.rate-cell').forEach(b => b.classList.remove('recommended'));
    if (!rtStrict || sec <= 1.5) {
      fb.className = 'reflex-status fast';
      fb.textContent = sec <= 1.2
        ? `${sec.toFixed(1)}s · 초고속 반사신경 (정답이면 Space, 틀렸으면 ⌥/⌘)`
        : `${sec.toFixed(1)}s · 1초 컷 통과 (정답이면 Space, 틀렸으면 ⌥/⌘)`;
      btnGood.classList.add('recommended');
    } else if (isSlowZone) {
      fb.className = 'reflex-status warn';
      fb.textContent = `${sec.toFixed(1)}s · 1.5초 초과 — 1초 컷 잠김 (Space → 느림·보류)`;
      btnHard.classList.add('recommended');
    } else {
      fb.className = 'reflex-status slow';
      fb.textContent = `${sec.toFixed(1)}s · 3.0초 초과 — 자동 '모름' 처리 (Space / ⌥)`;
      btnAgain.classList.add('recommended');
    }
  }

  function nextCard() {
    stopPulseTimer();
    revealed = false;
    quizAnswered = false;
    updateGlobalUI();

    if (queue.length === 0) {
      $('flashcard').classList.add('hidden');
      $('sessionComplete').classList.remove('hidden');
      const mode = state.settings.mode;
      if (mode === 'due-all') {
        $('completeTitle').textContent = '오늘 FSRS 복습 대기 단어가 없습니다';
        $('completeDesc').textContent = '오늘의 최적 세션이나 빈출 세트에서 새 단어를 학습해 보세요.';
      } else if (mode === 'weak-all') {
        $('completeTitle').textContent = '취약 · 거머리 단어 복습을 마쳤습니다';
        $('completeDesc').textContent = '오답과 고난도(D) 단어를 모두 점검했습니다.';
      } else {
        const ds = getDeckStats(state.settings.deckIdx);
        if (ds.pct === 100 && state.settings.stage === 1) {
          $('completeTitle').textContent = '1단계 장기 정착 100% 달성';
          $('completeDesc').textContent = '이 세트의 모든 단어가 안정성 S ≥ 3일에 도달했습니다.';
        } else {
          $('completeTitle').textContent = '이번 세션을 마쳤습니다';
          $('completeDesc').textContent = 'FSRS가 각 단어의 기억 안정성에 맞춰 최적의 다음 복습 시점을 예약했습니다.';
        }
      }
      return;
    }

    $('sessionComplete').classList.add('hidden');
    $('flashcard').classList.remove('hidden');

    currentCard = queue[0];
    const rec = getCardRecord(currentCard.id);
    const now = Date.now();
    const exs = getExamples(currentCard);

    // Contextual Variability: rotate to next unseen exam sentence every review!
    currentExIdx = exs.length > 0 ? (rec.exIdx % exs.length) : 0;

    // Auto-Context Evolution: long-term review cards (S >= 7d) auto-upgrade to real exam context!
    const autoEvolved =
      state.settings.autoContext &&
      !state.settings.quizMode &&
      state.settings.stage === 1 &&
      rec.s >= AUTO_CONTEXT_STABILITY_DAYS &&
      exs.length > 0;
    currentIsContext =
      !state.settings.quizMode &&
      exs.length > 0 &&
      (state.settings.stage === 2 || autoEvolved);

    $('cardQueueInfo').textContent = `${queue.length} 남음`;
    const csat = $('cardCsatBadge');
    if (currentCard.examCount > 0) {
      csat.textContent = `수능 ${currentCard.examCount}/24회`;
      csat.className = currentCard.examCount >= 10 ? 'csat-tag hot' : 'csat-tag';
    } else {
      csat.textContent = `DAY ${currentCard.day}`;
      csat.className = 'csat-tag';
    }

    // Status tag
    const stTag = $('cardStateBadge');
    if (isLeech(rec)) {
      stTag.textContent = `거머리 ${rec.lapses}`;
      stTag.className = 'state-tag leech';
    } else if (autoEvolved) {
      stTag.textContent = '장기 문맥 진화';
      stTag.className = 'state-tag evolved';
    } else if (rec.due > 0 && rec.due <= now) {
      stTag.textContent = 'FSRS 복습';
      stTag.className = 'state-tag due';
    } else if (rec.attempts === 0) {
      stTag.textContent = '신규';
      stTag.className = 'state-tag';
    } else {
      stTag.className = 'state-tag hidden';
    }

    // Quiet FSRS DSR telemetry in header
    const dsrEl = $('cardDsrBadge');
    if (rec.s > 0) {
      const rNow = FSRS.currentRetrievability(rec, now);
      dsrEl.textContent = `R ${Math.round((rNow ?? 1) * 100)}% · S ${rec.s.toFixed(1)}d`;
      dsrEl.classList.remove('hidden');
    } else {
      dsrEl.classList.add('hidden');
    }

    $('cardWord').textContent = currentCard.word;

    const s2Box = $('stage2SentenceBox');
    if (currentIsContext) {
      $('wordBlock').classList.add('hidden');
      s2Box.classList.remove('hidden');
      renderCurrentExample();
    } else {
      $('wordBlock').classList.remove('hidden');
      s2Box.classList.add('hidden');
    }

    $('answerBox').classList.add('hidden');
    $('rateRow').classList.add('hidden');
    $('quizNextRow').classList.add('hidden');

    if (state.settings.quizMode) {
      $('revealRow').classList.add('hidden');
      $('quizGrid').classList.remove('hidden');
      buildQuizOptions(currentCard);
      $('shortcutLegend').textContent = '선택 1 · 2 · 3 · 4 · 다음 Space · 발음 S · 되돌리기 Z';
    } else {
      $('quizGrid').classList.add('hidden');
      $('revealRow').classList.remove('hidden');
      $('shortcutLegend').textContent = '확인 Space · 모름 ⌥ (1) · 헷갈림/느림 ⌘ (2) · 1초 컷 Space (3) · 다른예문 E · 발음 S · 되돌리기 Z';
    }

    startPulseTimer();
  }

  function revealAnswer() {
    if (!currentCard || revealed || state.settings.quizMode) return;
    revealed = true;
    stopPulseTimer();
    lockedElapsedMs = Math.max(100, performance.now() - cardStartMs);
    const sec = lockedElapsedMs / 1000;

    $('revealRow').classList.add('hidden');
    $('rateRow').classList.remove('hidden');
    showRevealedDetails(sec, null, false);
  }

  function commitRating(intent, advance = true, explicitGrade = null) {
    if (!currentCard) return;

    const sec = lockedElapsedMs / 1000;
    const grade = explicitGrade ?? FSRS.mapRtToGrade(intent, sec, state.settings.rtWeighted);
    const effectiveBucket = grade === 1 ? 'again' : grade === 2 ? 'hard' : 'good';
    const ratingTag = grade === 4 ? 'easy' : effectiveBucket;

    if (intent === 'good' && grade === 1 && !state.settings.quizMode) {
      toast(`${sec.toFixed(1)}s — 3초 초과로 '모름' 처리`);
    } else if (intent === 'good' && grade === 2 && !state.settings.quizMode) {
      toast(`${sec.toFixed(1)}s — 1.5초 초과로 '느림·보류' 처리`);
    }

    undoSnapshot = {
      state: JSON.parse(JSON.stringify(state)),
      queueIds: queue.map(w => w.id),
    };
    $('btnUndo').classList.remove('hidden');

    const card = queue.shift();
    const rec = getCardRecord(card.id);
    const now = Date.now();
    const today = todayStr();

    const fsrsOut = FSRS.review(rec, grade, now, state.settings.desiredRetention);
    rec.s = fsrsOut.s;
    rec.d = fsrsOut.d;
    rec.interval = fsrsOut.interval;
    rec.due = fsrsOut.due;
    rec.lastReview = fsrsOut.lastReview;

    if (grade === 1) {
      rec.reps = 0;
      rec.lapses += 1;
      const insertAt = Math.min(queue.length, 3);
      queue.splice(insertAt, 0, card);
    } else if (grade === 2) {
      rec.hardCount += 1;
      rec.reps = Math.max(1, rec.reps);
    } else {
      rec.reps += 1;
      rec.goodCount += 1;
      if (currentIsContext) rec.stage2Done = true;
    }

    // Advance context rotation pointer so next review shows a DIFFERENT CSAT sentence!
    const exs = getExamples(card);
    if (exs.length > 1) {
      rec.exIdx = (currentExIdx + 1) % exs.length;
    }

    const cappedMs = Math.min(Math.round(lockedElapsedMs), 10000);
    rec.lastTimeMs = cappedMs;
    rec.totalTimeMs += cappedMs;
    rec.attempts += 1;
    state.cards[card.id] = rec;

    if (state.stats.todayDate !== today) {
      state.stats.todayDate = today;
      state.stats.todayCount = 0;
    }
    state.stats.todayCount += 1;
    state.stats.daily[today] = (state.stats.daily[today] || 0) + 1;
    state.stats.totalTimeMs += cappedMs;
    state.stats.timedCount += 1;
    state.stats.counts[effectiveBucket] = (state.stats.counts[effectiveBucket] || 0) + 1;
    if (sec <= 1.5) state.stats.speedBuckets.fast += 1;
    else if (sec <= 3.0) state.stats.speedBuckets.warn += 1;
    else state.stats.speedBuckets.slow += 1;

    state.history.unshift({
      id: card.id,
      word: card.word,
      rating: ratingTag,
      ms: cappedMs,
      s: rec.s,
      ts: now,
    });
    if (state.history.length > 200) state.history.length = 200;

    saveState();
    populateDeckSelector();
    updateGlobalUI();
    if (advance) nextCard();
  }

  function rateCard(intent) {
    if (!currentCard || !revealed || state.settings.quizMode) return;
    commitRating(intent, true);
  }

  function undoLast() {
    if (!undoSnapshot) return;
    state = undoSnapshot.state;
    queue = undoSnapshot.queueIds.map(id => WORDS_BY_ID.get(id)).filter(Boolean);
    undoSnapshot = null;
    $('btnUndo').classList.add('hidden');
    saveState();
    populateDeckSelector();
    nextCard();
    toast('직전 평가를 되돌렸습니다');
  }

  function speakWord(word) {
    if (!('speechSynthesis' in window)) return;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(word);
    u.lang = 'en-US';
    u.rate = 0.92;
    window.speechSynthesis.speak(u);
  }

  function updateGlobalUI() {
    let masteredTotal = 0;
    let learningTotal = 0;
    let dueTotal = 0;
    const now = Date.now();
    for (const w of ALL_WORDS) {
      const rec = state.cards[w.id];
      if (!rec) continue;
      if (isLongTermMastered(rec)) masteredTotal++;
      else if (isShortTermLearning(rec)) learningTotal++;
      if ((rec.due || 0) > 0 && rec.due <= now) dueTotal++;
    }

    const cov = calcCoverage();
    $('statToday').textContent = state.stats.todayCount;
    $('statDue').textContent = dueTotal;
    $('statMastered').textContent = masteredTotal;
    $('statCoverage').textContent = `${cov.masterPct.toFixed(1)}%`;

    const mode = state.settings.mode;
    const isDeckMode = mode === 'deck-freq' || mode === 'deck-day';
    $('deckSelectCell').classList.toggle('disabled', !isDeckMode);

    if (mode === 'smart') {
      $('deckProgressLabel').textContent = `오늘의 최적 세션 · FSRS 복습 ${dueTotal} + 빈출 신규`;
      $('deckProgressPct').textContent = `장기 ${masteredTotal} · 학습중 ${learningTotal}`;
      $('deckProgressFill').style.width = `${(masteredTotal / ALL_WORDS.length) * 100}%`;
      $('deckLearningFill').style.width = `${((masteredTotal + learningTotal) / ALL_WORDS.length) * 100}%`;
    } else if (mode === 'due-all') {
      $('deckProgressLabel').textContent = 'FSRS 복습 대기 큐 (인출확률 낮은 순)';
      $('deckProgressPct').textContent = `${dueTotal}개 대기`;
      $('deckProgressFill').style.width = dueTotal === 0 ? '100%' : '0%';
      $('deckLearningFill').style.width = '0%';
    } else if (mode === 'weak-all') {
      const weakCnt = getWeakWords().length;
      $('deckProgressLabel').textContent = '취약 · 거머리 집중 큐';
      $('deckProgressPct').textContent = `${weakCnt}개`;
      $('deckProgressFill').style.width = weakCnt === 0 ? '100%' : '0%';
      $('deckLearningFill').style.width = '0%';
    } else {
      const ds = getDeckStats(state.settings.deckIdx);
      const label = state.settings.order === 'freq'
        ? `빈출 세트 ${String(state.settings.deckIdx + 1).padStart(2, '0')} · 기억 정착`
        : `DAY ${String(state.settings.deckIdx + 1).padStart(2, '0')} · 기억 정착`;
      $('deckProgressLabel').textContent = label;
      $('deckProgressPct').textContent = `장기 ${ds.pct}% (${ds.mastered}/${ds.total}) · 학습중 ${ds.learning}`;
      $('deckProgressFill').style.width = `${ds.pct}%`;
      $('deckLearningFill').style.width = `${ds.learnPct}%`;
    }

    const ds = getDeckStats(state.settings.deckIdx);
    const canStage2 = ds.unlockedStage2 || state.settings.unlockStage2;
    $('btnStage1').classList.toggle('active', !state.settings.quizMode && state.settings.stage === 1);
    $('btnStage2').classList.toggle('active', !state.settings.quizMode && state.settings.stage === 2);
    $('btnStage2').classList.toggle('locked', !canStage2);
    $('btnStage2').textContent = canStage2 ? '기출문맥' : '문맥 잠금';
    $('btnQuizMode').classList.toggle('active', state.settings.quizMode);

    $('btnPronToggle').classList.toggle('active', state.settings.showPron);
    document.body.classList.toggle('dark', state.settings.darkMode);
    $('btnThemeToggle').textContent = state.settings.darkMode ? '라이트' : '다크';
  }

  function renderDeckGrid() {
    const grid = $('deckGrid');
    const order = $('selectDeckOrderView').value;
    const totalDecks = Math.ceil(ALL_WORDS.length / DECK_SIZE);
    grid.innerHTML = '';

    for (let i = 0; i < totalDecks; i++) {
      const ds = getDeckStats(i, order);
      const words = getDeckWords(i, order);
      const tile = document.createElement('div');
      tile.className = `deck-tile ${ds.pct === 100 ? 'mastered' : ''}`;
      const title = order === 'freq'
        ? `빈출 세트 ${String(i + 1).padStart(2, '0')}`
        : `DAY ${String(i + 1).padStart(2, '0')}`;
      const sub = order === 'freq'
        ? `수능 ${words[0]?.examCount ?? 0}–${words[words.length - 1]?.examCount ?? 0}회 · 학습중 ${ds.learning}`
        : `${words[0]?.word} – ${words[words.length - 1]?.word}`;

      tile.innerHTML = `
        <div class="deck-tile-top">
          <span class="deck-tile-title">${title}</span>
          <span class="deck-tile-pct">${ds.pct}%</span>
        </div>
        <div class="deck-tile-sub">${sub}</div>
        <div class="hairline-track dual">
          <div class="hairline-fill learning" style="width:${ds.learnPct}%"></div>
          <div class="hairline-fill" style="width:${ds.pct}%"></div>
        </div>
      `;
      tile.addEventListener('click', () => {
        state.settings.order = order;
        state.settings.mode = order === 'freq' ? 'deck-freq' : 'deck-day';
        state.settings.deckIdx = i;
        state.settings.stage = 1;
        state.settings.quizMode = false;
        saveState();
        $('selectMode').value = state.settings.mode;
        populateDeckSelector();
        switchView('study');
        buildQueue();
      });
      grid.appendChild(tile);
    }
  }

  function renderSearch(query) {
    const box = $('searchResults');
    const q = query.trim().toLowerCase();
    if (!q) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    const matches = ORDER_BY_FREQ.filter(w => {
      const rec = state.cards[w.id];
      const memo = (rec?.memo || '').toLowerCase();
      return w.word.toLowerCase().includes(q) || w.meaning.includes(q) || memo.includes(q);
    }).slice(0, 25);

    box.classList.remove('hidden');
    if (matches.length === 0) {
      box.innerHTML = '<div class="empty-state">검색 결과가 없습니다.</div>';
      return;
    }
    box.innerHTML = matches.map(w => {
      const rec = getCardRecord(w.id);
      const status = rec.s > 0 ? `S ${rec.s.toFixed(1)}d · D ${rec.d.toFixed(1)}` : '미학습';
      const memoHtml = rec.memo ? `<span class="search-memo">메모: ${rec.memo}</span>` : '';
      return `
        <div class="search-row">
          <div>
            <span class="search-word">${w.word}</span>
            <span class="search-pron">${w.pron} · 수능 ${w.examCount}/24회</span>
          </div>
          <div class="search-meaning">${w.meaning}${memoHtml}</div>
          <span class="mono muted-sm">${status}</span>
        </div>
      `;
    }).join('');
  }

  function calcStreak() {
    let streak = 0;
    let offset = 0;
    if ((state.stats.daily[todayStr(0)] || 0) === 0) {
      offset = -1; // Allow streak to persist if user hasn't studied yet today
    }
    while ((state.stats.daily[todayStr(offset)] || 0) > 0) {
      streak++;
      offset--;
    }
    return streak;
  }

  function renderStats() {
    const c = state.stats.counts;
    const total = (c.good || 0) + (c.hard || 0) + (c.again || 0);
    const pct = n => total > 0 ? Math.round((n / total) * 100) : 0;

    // FSRS stability buckets, average live retrievability & upcoming 7-day forecast
    const now = Date.now();
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayStartMs = todayStart.getTime();

    let sLong = 0, sMid = 0, sShort = 0, sNew = 0;
    let rSum = 0, rCount = 0;
    const forecast = [0, 0, 0, 0, 0, 0, 0];

    for (const w of ALL_WORDS) {
      const rec = state.cards[w.id];
      if (!rec || !rec.s || rec.s <= 0) {
        sNew++;
      } else {
        if (rec.s >= 14) sLong++;
        else if (rec.s >= 3) sMid++;
        else sShort++;
        const r = FSRS.currentRetrievability(rec, now);
        if (r !== null) {
          rSum += r;
          rCount++;
        }
        if (rec.due > 0) {
          const dayDiff = Math.floor((rec.due - todayStartMs) / ONE_DAY_MS);
          if (dayDiff <= 0) forecast[0]++;
          else if (dayDiff < 7) forecast[dayDiff]++;
        }
      }
    }

    const N = ALL_WORDS.length || 1;
    const masteredCnt = sLong + sMid; // S >= 3d
    const learnCnt = masteredCnt + sShort;
    const masterPct = (masteredCnt / N) * 100;
    const learnPct = (learnCnt / N) * 100;
    const cov = calcCoverage();
    const CIRC = 2 * Math.PI * 50; // 314.16

    // Precision SVG Rings
    $('ringMasterPct').textContent = `${masterPct.toFixed(1)}%`;
    $('ringMasterSub').textContent = `${masteredCnt} / ${N} 단어 (학습중 ${sShort})`;
    $('ringMasterArc').style.strokeDashoffset = String(CIRC * (1 - masterPct / 100));
    $('ringLearnArc').style.strokeDashoffset = String(CIRC * (1 - learnPct / 100));

    $('ringCovPct').textContent = `${cov.masterPct.toFixed(1)}%`;
    $('ringCovSub').textContent = `학습중 포함 ${cov.learnPct.toFixed(1)}%`;
    $('ringCovArc').style.strokeDashoffset = String(CIRC * (1 - cov.masterPct / 100));
    $('ringCovLearnArc').style.strokeDashoffset = String(CIRC * (1 - cov.learnPct / 100));

    // 5-Stage Milestone Ruler & ETA Forecast
    $('milestoneFill').style.width = `${Math.min(100, masterPct)}%`;
    document.querySelectorAll('.m-dot').forEach(dot => {
      dot.classList.toggle('reached', masterPct >= Number(dot.dataset.at));
    });

    const activeDays = Object.values(state.stats.daily).filter(v => v > 0).length;
    if (learnCnt >= 10 && activeDays >= 1) {
      const pacePerDay = Math.max(5, learnCnt / activeDays);
      const remain = Math.max(0, N - masteredCnt);
      const estDays = Math.ceil(remain / pacePerDay);
      const etaDate = todayStr(estDays).replace(/-/g, '.');
      $('etaLabel').textContent = remain === 0
        ? '2,000단어 장기 정착 완료'
        : `현재 페이스 기준 약 ${estDays}일 뒤 완주 (${etaDate} 예상)`;
    } else {
      $('etaLabel').textContent = '10단어 이상 학습 시 완주 예상일 자동 산출';
    }

    // KPIs
    $('kpiStreak').textContent = `${calcStreak()}일`;
    $('kpiTotalReviews').textContent = total.toLocaleString();
    $('kpiGoodRate').textContent = `${pct(c.good || 0)}%`;
    $('kpiAvgSpeed').textContent = state.stats.timedCount > 0
      ? `${(state.stats.totalTimeMs / state.stats.timedCount / 1000).toFixed(1)}s`
      : '—';
    $('kpiAvgR').textContent = rCount > 0 ? `${Math.round((rSum / rCount) * 100)}%` : '—';

    // 56-Day Consistency Heatmap
    const hmCells = [];
    let hmTotal = 0;
    for (let i = -55; i <= 0; i++) {
      const ds = todayStr(i);
      const cnt = state.stats.daily[ds] || 0;
      hmTotal += cnt;
      const lvl = cnt === 0 ? 0 : cnt < 15 ? 1 : cnt < 40 ? 2 : cnt < 80 ? 3 : 4;
      hmCells.push(`<span class="hm-cell l${lvl}" title="${ds}: ${cnt}회"></span>`);
    }
    $('heatmapTotalLabel').textContent = `56일 누적 ${hmTotal.toLocaleString()}회`;
    $('heatmapGrid').innerHTML = hmCells.join('');

    // Upcoming 7-Day FSRS Forecast Chart
    const fcTotal = forecast.reduce((a, b) => a + b, 0);
    const maxFc = Math.max(1, ...forecast);
    const fcLabels = ['오늘', '내일', '+2일', '+3일', '+4일', '+5일', '+6일'];
    $('forecastTotalLabel').textContent = `7일간 ${fcTotal}개 예정`;
    $('forecastChart').innerHTML = forecast.map((cnt, idx) => `
      <div class="week-col">
        <span class="week-val mono">${cnt || ''}</span>
        <div class="week-bar-wrap">
          <div class="week-bar forecast-bar" style="height:${Math.max(4, Math.round((cnt / maxFc) * 100))}%"></div>
        </div>
        <span class="week-day">${fcLabels[idx]}</span>
      </div>
    `).join('');

    $('stabilitySummary').textContent = `장기 ${sLong} · 중기 ${sMid} · 단기 ${sShort}`;
    $('barStabLong').style.width = `${(sLong / N) * 100}%`;
    $('barStabMid').style.width = `${(sMid / N) * 100}%`;
    $('barStabShort').style.width = `${(sShort / N) * 100}%`;

    $('distCounts').textContent = `1초 컷 ${c.good || 0} · 애매 ${c.hard || 0} · 모름 ${c.again || 0}`;
    const exactPct = n => total > 0 ? `${((n / total) * 100).toFixed(2)}%` : '0%';
    $('barGood').style.width = exactPct(c.good || 0);
    $('barHard').style.width = exactPct(c.hard || 0);
    $('barAgain').style.width = exactPct(c.again || 0);

    const sb = state.stats.speedBuckets;
    const sbTot = (sb.fast || 0) + (sb.warn || 0) + (sb.slow || 0);
    const sPct = n => sbTot > 0 ? Math.round((n / sbTot) * 100) : 0;
    $('speedAvgLabel').textContent = state.stats.timedCount > 0
      ? `평균 ${(state.stats.totalTimeMs / state.stats.timedCount / 1000).toFixed(1)}s`
      : '평균 —';
    $('speedFastFill').style.width = `${sPct(sb.fast || 0)}%`;
    $('speedWarnFill').style.width = `${sPct(sb.warn || 0)}%`;
    $('speedSlowFill').style.width = `${sPct(sb.slow || 0)}%`;
    $('speedFastPct').textContent = `${sPct(sb.fast || 0)}%`;
    $('speedWarnPct').textContent = `${sPct(sb.warn || 0)}%`;
    $('speedSlowPct').textContent = `${sPct(sb.slow || 0)}%`;

    const days = [];
    let weekTotal = 0;
    let maxDay = 1;
    const dayNames = ['일', '월', '화', '수', '목', '금', '토'];
    for (let i = -6; i <= 0; i++) {
      const ds = todayStr(i);
      const cnt = state.stats.daily[ds] || 0;
      const dow = dayNames[new Date(Date.now() + i * ONE_DAY_MS).getDay()];
      days.push({ ds, cnt, dow });
      weekTotal += cnt;
      if (cnt > maxDay) maxDay = cnt;
    }
    $('weekTotalLabel').textContent = `${weekTotal}회`;
    $('weekChart').innerHTML = days.map(d => `
      <div class="week-col">
        <span class="week-val mono">${d.cnt || ''}</span>
        <div class="week-bar-wrap">
          <div class="week-bar" style="height:${Math.max(4, Math.round((d.cnt / maxDay) * 100))}%"></div>
        </div>
        <span class="week-day">${d.dow}</span>
      </div>
    `).join('');

    const weak = getWeakWords();
    $('weakTotalBadge').textContent = `총 ${weak.length}개`;
    const weakEl = $('weakList');
    if (weak.length === 0) {
      weakEl.innerHTML = '<div class="empty-state">아직 모름 · 애매로 기록된 취약 단어가 없습니다.</div>';
    } else {
      weakEl.innerHTML = weak.slice(0, 20).map(({ word, rec }) => {
        const avg = rec.attempts > 0 ? `${(rec.totalTimeMs / rec.attempts / 1000).toFixed(1)}s` : '—';
        const leechMark = isLeech(rec) ? ' · 거머리' : '';
        return `
          <div class="data-row">
            <span class="data-word">${word.word}</span>
            <span class="data-meaning">${word.meaning}${rec.memo ? ' · ' + rec.memo : ''}</span>
            <span class="mono accent-red">D ${rec.d.toFixed(1)} · 오답 ${rec.lapses}${leechMark}</span>
            <span class="mono muted-sm" style="text-align:right">${avg}</span>
          </div>
        `;
      }).join('');
    }

    const logEl = $('recentLog');
    const rateLabel = { easy: '초고속', good: '1초 컷', hard: '애매', again: '모름' };
    if (state.history.length === 0) {
      logEl.innerHTML = '<div class="empty-state">아직 선택한 학습 기록이 없습니다.</div>';
    } else {
      logEl.innerHTML = state.history.slice(0, 30).map(h => {
        const w = WORDS_BY_ID.get(h.id);
        return `
          <div class="data-row">
            <span class="data-word">${h.word}</span>
            <span class="data-meaning">${w ? w.meaning : ''}</span>
            <span class="tag-rate ${h.rating}">${rateLabel[h.rating] || h.rating}</span>
            <span class="mono muted-sm" style="text-align:right">${(h.ms / 1000).toFixed(1)}s</span>
          </div>
        `;
      }).join('');
    }
  }

  function switchView(name) {
    document.querySelectorAll('.nav-item').forEach(t => t.classList.toggle('active', t.dataset.view === name));
    document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === `view-${name}`));
    if (name === 'decks') renderDeckGrid();
    if (name === 'stats') renderStats();
  }

  function bindEvents() {
    document.querySelectorAll('.nav-item').forEach(tab => {
      tab.addEventListener('click', () => switchView(tab.dataset.view));
    });

    $('btnPronToggle').addEventListener('click', () => {
      state.settings.showPron = !state.settings.showPron;
      saveState();
      updateGlobalUI();
      if (revealed) $('cardPron').classList.toggle('hidden', !state.settings.showPron);
    });

    $('btnThemeToggle').addEventListener('click', () => {
      state.settings.darkMode = !state.settings.darkMode;
      saveState();
      updateGlobalUI();
    });

    $('selectMode').addEventListener('change', e => {
      const m = e.target.value;
      state.settings.mode = m;
      if (m === 'deck-freq') {
        state.settings.order = 'freq';
        $('selectDeckOrderView').value = 'freq';
      } else if (m === 'deck-day') {
        state.settings.order = 'day';
        $('selectDeckOrderView').value = 'day';
      }
      state.settings.stage = 1;
      saveState();
      populateDeckSelector();
      buildQueue();
    });

    $('selectDeck').addEventListener('change', e => {
      state.settings.deckIdx = Number(e.target.value);
      state.settings.stage = 1;
      saveState();
      buildQueue();
    });

    $('selectDeckOrderView').addEventListener('change', renderDeckGrid);
    $('inputWordSearch').addEventListener('input', e => renderSearch(e.target.value));

    $('inputCardMemo').addEventListener('click', e => e.stopPropagation());
    $('inputCardMemo').addEventListener('input', e => {
      if (!currentCard) return;
      const rec = getCardRecord(currentCard.id);
      rec.memo = e.target.value.trim();
      state.cards[currentCard.id] = rec;
      saveState();
    });

    $('btnCycleEx').addEventListener('click', cycleExample);
    $('btnCycleExTop').addEventListener('click', cycleExample);

    $('btnStage1').addEventListener('click', () => {
      state.settings.stage = 1;
      state.settings.quizMode = false;
      saveState();
      buildQueue();
    });

    $('btnStage2').addEventListener('click', () => {
      const ds = getDeckStats(state.settings.deckIdx);
      if (!ds.unlockedStage2 && !state.settings.unlockStage2) {
        toast(`세트 장기 정착 100% 달성 시 열립니다 (현재 ${ds.pct}%)`);
        return;
      }
      if (['smart', 'due-all', 'weak-all'].includes(state.settings.mode)) {
        state.settings.mode = 'deck-freq';
        $('selectMode').value = 'deck-freq';
      }
      state.settings.stage = 2;
      state.settings.quizMode = false;
      saveState();
      buildQueue();
    });

    $('btnQuizMode').addEventListener('click', () => {
      state.settings.quizMode = !state.settings.quizMode;
      saveState();
      buildQueue();
    });

    $('btnReveal').addEventListener('click', revealAnswer);
    $('cardTapArea').addEventListener('click', e => {
      if (e.target.closest('#btnSpeak') || e.target.closest('.quiz-opt') || e.target.closest('#inputCardMemo') || e.target.closest('.ex-cycle-btn')) return;
      if (!revealed && !state.settings.quizMode) revealAnswer();
    });

    $('btnSpeak').addEventListener('click', e => {
      e.stopPropagation();
      if (currentCard) speakWord(currentCard.word);
    });

    document.querySelectorAll('.rate-cell').forEach(btn => {
      btn.addEventListener('click', () => rateCard(btn.dataset.rate));
    });

    $('btnQuizNext').addEventListener('click', nextCard);
    $('btnUndo').addEventListener('click', undoLast);

    document.querySelectorAll('.size-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.size-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        state.settings.sessionSize = Number(btn.dataset.size);
        saveState();
        buildQueue();
      });
    });

    $('btnMoreSession').addEventListener('click', buildQueue);
    $('btnNextDeck').addEventListener('click', () => {
      const totalDecks = Math.ceil(ALL_WORDS.length / DECK_SIZE);
      state.settings.deckIdx = (state.settings.deckIdx + 1) % totalDecks;
      if (state.settings.mode === 'smart') {
        state.settings.mode = 'deck-freq';
        $('selectMode').value = 'deck-freq';
      }
      state.settings.stage = 1;
      saveState();
      populateDeckSelector();
      buildQueue();
    });
    $('btnGoStats').addEventListener('click', () => switchView('stats'));
    $('btnStartWeakFromStats').addEventListener('click', () => {
      if (getWeakWords().length === 0) {
        toast('아직 취약 단어가 없습니다');
        return;
      }
      state.settings.mode = 'weak-all';
      state.settings.quizMode = false;
      saveState();
      $('selectMode').value = 'weak-all';
      switchView('study');
      buildQueue();
    });

    // Settings Modal
    $('btnSettings').addEventListener('click', () => {
      $('settingRetention').value = String(state.settings.desiredRetention);
      $('settingRtWeighted').checked = state.settings.rtWeighted;
      $('settingAutoContext').checked = state.settings.autoContext;
      $('settingShuffle').checked = state.settings.shuffle;
      $('settingUnlockStage2').checked = state.settings.unlockStage2;
      $('settingsModal').classList.remove('hidden');
    });
    $('btnCloseModal').addEventListener('click', () => $('settingsModal').classList.add('hidden'));
    document.querySelector('.modal-backdrop').addEventListener('click', () => $('settingsModal').classList.add('hidden'));

    $('settingRetention').addEventListener('change', e => {
      state.settings.desiredRetention = Number(e.target.value);
      saveState();
      toast(`목표 기억 유지율 ${Math.round(state.settings.desiredRetention * 100)}% 적용`);
    });

    $('settingRtWeighted').addEventListener('change', e => {
      state.settings.rtWeighted = e.target.checked;
      saveState();
      toast(e.target.checked ? '반응속도 자동 가중 ON' : '반응속도 자동 가중 OFF');
    });

    $('settingAutoContext').addEventListener('change', e => {
      state.settings.autoContext = e.target.checked;
      saveState();
      toast(e.target.checked ? '장기 복습 자동 문맥 진화 ON' : '자동 문맥 진화 OFF');
    });

    $('settingShuffle').addEventListener('change', e => {
      state.settings.shuffle = e.target.checked;
      saveState();
      buildQueue();
    });

    $('settingUnlockStage2').addEventListener('change', e => {
      state.settings.unlockStage2 = e.target.checked;
      saveState();
      updateGlobalUI();
    });

    $('btnExportBackup').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `vocab-fsrs-backup-${todayStr()}.json`;
      a.click();
      URL.revokeObjectURL(url);
      toast('학습 기록을 백업했습니다');
    });

    $('inputImportBackup').addEventListener('change', e => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(reader.result);
          if (!parsed.cards) throw new Error('Invalid');
          const cards = {};
          for (const [k, v] of Object.entries(parsed.cards)) cards[k] = migrateCard(v);
          state = { ...defaultState(), ...parsed, cards };
          saveState();
          populateDeckSelector();
          buildQueue();
          $('settingsModal').classList.add('hidden');
          toast('백업을 불러왔습니다');
        } catch {
          toast('올바른 백업 파일이 아닙니다');
        }
      };
      reader.readAsText(file);
    });

    $('btnResetProgress').addEventListener('click', () => {
      if (!confirm('모든 학습 기록과 FSRS 통계를 초기화할까요?')) return;
      state = defaultState();
      undoSnapshot = null;
      $('btnUndo').classList.add('hidden');
      saveState();
      populateDeckSelector();
      buildQueue();
      $('settingsModal').classList.add('hidden');
      toast('기록을 초기화했습니다');
    });

    // Keyboard: Space (Reveal -> 1초 컷), Solo Option (모름), Solo Command (애매), E (Cycle Example), S (Speak), Z (Undo)
    window.addEventListener('blur', () => { soloModifier = null; });

    document.addEventListener('keydown', e => {
      if (!$('view-study').classList.contains('active')) return;
      if (!$('settingsModal').classList.contains('hidden')) return;
      if (e.target.tagName === 'SELECT' || e.target.tagName === 'INPUT') return;

      if ((e.key === 'Alt' || e.key === 'Meta') && !e.repeat) {
        soloModifier = e.key;
        return;
      }
      if (soloModifier && e.key !== soloModifier) {
        if (soloModifier === 'Alt' && e.code === 'Space' && revealed && !state.settings.quizMode) {
          e.preventDefault();
          soloModifier = null;
          rateCard('again');
          return;
        }
        soloModifier = null;
      }

      if (e.metaKey || e.ctrlKey) return;

      if (e.code === 'KeyZ' && !e.shiftKey) {
        e.preventDefault();
        undoLast();
        return;
      }

      if (e.code === 'KeyS' && currentCard) {
        e.preventDefault();
        speakWord(currentCard.word);
        return;
      }

      if (e.code === 'KeyE' && currentCard && (revealed || currentIsContext)) {
        e.preventDefault();
        cycleExample();
        return;
      }

      if (state.settings.quizMode) {
        if (!quizAnswered && ['1', '2', '3', '4'].includes(e.key)) {
          const opts = document.querySelectorAll('.quiz-opt');
          const target = opts[Number(e.key) - 1];
          if (target) target.click();
        } else if (quizAnswered && (e.code === 'Space' || e.code === 'Enter')) {
          e.preventDefault();
          nextCard();
        }
        return;
      }

      if (e.code === 'Space' || e.code === 'Enter') {
        e.preventDefault();
        if (!revealed) revealAnswer();
        else rateCard('good');
      } else if (revealed && e.key === '1') {
        rateCard('again');
      } else if (revealed && e.key === '2') {
        rateCard('hard');
      } else if (revealed && e.key === '3') {
        rateCard('good');
      }
    });

    document.addEventListener('keyup', e => {
      if (!soloModifier || e.key !== soloModifier) return;
      const mod = soloModifier;
      soloModifier = null;

      if (!$('view-study').classList.contains('active')) return;
      if (!$('settingsModal').classList.contains('hidden')) return;
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
      if (state.settings.quizMode || !revealed) return;

      if (mod === 'Alt') {
        e.preventDefault();
        rateCard('again');
      } else if (mod === 'Meta') {
        e.preventDefault();
        rateCard('hard');
      }
    });
  }

  $('selectMode').value = state.settings.mode;
  $('selectDeckOrderView').value = state.settings.order;
  document.querySelectorAll('.size-btn').forEach(b => {
    b.classList.toggle('active', Number(b.dataset.size) === state.settings.sessionSize);
  });
  populateDeckSelector();
  bindEvents();
  buildQueue();
})();
