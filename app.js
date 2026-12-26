(() => {
  const STORAGE_KEY = 'csat_vocab_srs_v1';
  const DECK_SIZE = 40;
  const ONE_DAY_MS = 24 * 60 * 60 * 1000;
  const LEECH_LAPSES = 3;
  const MASTER_STABILITY_DAYS = 3.0;
  const AUTO_CONTEXT_STABILITY_DAYS = 7.0;
  const REVEAL_DEBOUNCE_MS = 180;

  const FSRS = window.FSRS;
  const WM_WORDS = (window.VOCAB_PACKS && window.VOCAB_PACKS.wordmaster2000) || window.VOCAB_DATA || [];
  const CHUNK_WORDS = (window.VOCAB_PACKS && window.VOCAB_PACKS.csatChunks) || [];
  const ALL_ITEMS = [...WM_WORDS, ...CHUNK_WORDS];
  const WORDS_BY_ID = new Map(ALL_ITEMS.map(w => [w.id, w]));

  const ORDER_BY_DAY = [...WM_WORDS].sort((a, b) => a.day - b.day || a.num - b.num);
  const ORDER_BY_FREQ = [...WM_WORDS].sort((a, b) => b.examCount - a.examCount || b.totalCount - a.totalCount || a.id - b.id);
  const ORDER_CHUNKS = [...CHUNK_WORDS].sort((a, b) => b.examCount - a.examCount || b.totalCount - a.totalCount || a.id - b.id);
  const TOTAL_WM_CSAT_TOKENS = WM_WORDS.reduce((s, w) => s + (w.totalCount || 0), 0) || 1;

  // Register offline Service Worker for subway PWA support
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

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
      cards: {},
      settings: {
        mode: 'smart', // 'smart' | 'deck-freq' | 'chunks' | 'deck-day' | 'due-all' | 'weak-all'
        order: 'freq', // 'freq' | 'day' | 'chunks'
        deckIdx: 0,
        stage: 1,
        quizMode: false,
        audioMode: false,
        sessionSize: 15,
        showPron: true,
        darkMode: false,
        desiredRetention: 0.9,
        testedOnly: false,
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
        trueReviewPass: 0,
        trueReviewTotal: 0,
        daily: {},
      },
      history: [],
    };
  }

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
      for (const [k, v] of Object.entries(parsed.cards || {})) cards[k] = migrateCard(v);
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
  let revealTimestampMs = 0;
  let quizAnswered = false;
  let cardStartMs = 0;
  let lockedElapsedMs = 0;
  let timerPaused = false;
  let rafId = null;
  let toastTimer = null;
  let undoSnapshot = null;
  let soloModifier = null;

  // Hands-free audio mode state
  let audioRunning = false;
  let audioIndex = 0;
  let audioTimeout = null;

  const $ = id => document.getElementById(id);

  function toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2500);
  }

  function getActiveWordPool() {
    return state.settings.testedOnly ? ORDER_BY_FREQ.filter(w => w.examCount > 0) : ORDER_BY_FREQ;
  }

  function getOrderedList(order = state.settings.order) {
    if (order === 'chunks') return ORDER_CHUNKS;
    if (order === 'day') return ORDER_BY_DAY;
    return getActiveWordPool();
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
        graduated: !!r.graduated,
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
      graduated: false,
      stage2Done: false,
      lastTimeMs: null,
      totalTimeMs: 0,
      attempts: 0,
      exIdx: 0,
      memo: '',
    };
  }

  function isLongTermMastered(rec) {
    return !!rec && (rec.graduated || ((rec.s || 0) >= MASTER_STABILITY_DAYS && (rec.reps || 0) >= 1));
  }

  function isShortTermLearning(rec) {
    return !!rec && !isLongTermMastered(rec) && ((rec.attempts || 0) >= 1 || (rec.s || 0) > 0);
  }

  function isLeech(rec) {
    return (rec?.lapses || 0) >= LEECH_LAPSES;
  }

  function getDeckStats(deckIdx, order = state.settings.order) {
    const words = getDeckWords(deckIdx, order);
    let mastered = 0, learning = 0, due = 0;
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
    return ALL_ITEMS
      .map(w => ({ word: w, rec: getCardRecord(w.id) }))
      .filter(x => !x.rec.graduated && (x.rec.lapses > 0 || x.rec.hardCount > 0 || (x.rec.attempts > 0 && x.rec.d >= 6.8)))
      .sort((a, b) =>
        (b.rec.lapses * 3 + b.rec.hardCount + b.rec.d * 0.4) -
        (a.rec.lapses * 3 + a.rec.hardCount + a.rec.d * 0.4) ||
        b.word.examCount - a.word.examCount
      );
  }

  function calcCoverage() {
    let masteredTok = 0, learnTok = 0;
    for (const w of WM_WORDS) {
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

  // Build map of dayOffset -> dueCount for FSRS Load Balancing
  function buildDueLoadMap() {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const t0 = todayStart.getTime();
    const map = {};
    for (const rec of Object.values(state.cards)) {
      if (!rec || !rec.due || rec.due <= t0) continue;
      const offset = Math.floor((rec.due - t0) / ONE_DAY_MS);
      if (offset >= 1 && offset <= 120) {
        map[offset] = (map[offset] || 0) + 1;
      }
    }
    return map;
  }

  function populateDeckSelector() {
    const sel = $('selectDeck');
    const order = state.settings.order;
    const list = getOrderedList(order);
    const totalDecks = Math.max(1, Math.ceil(list.length / DECK_SIZE));
    if (state.settings.deckIdx >= totalDecks) state.settings.deckIdx = 0;
    sel.innerHTML = '';
    for (let i = 0; i < totalDecks; i++) {
      const ds = getDeckStats(i, order);
      const words = getDeckWords(i, order);
      const opt = document.createElement('option');
      opt.value = i;
      if (order === 'chunks') {
        const hi = words[0]?.examCount ?? 0;
        const lo = words[words.length - 1]?.examCount ?? 0;
        opt.textContent = `숙어 ${String(i + 1).padStart(2, '0')} (${hi}–${lo}회) · ${ds.pct}%`;
      } else if (order === 'freq') {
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
    return [...list].sort((a, b) => {
      const ra = FSRS.currentRetrievability(state.cards[a.id], now) ?? 0;
      const rb = FSRS.currentRetrievability(state.cards[b.id], now) ?? 0;
      return ra - rb;
    });
  }

  function buildQueue() {
    stopAudioLoop();
    const mode = state.settings.mode;
    const now = Date.now();
    let candidates = [];

    if (mode === 'smart') {
      const pool = getActiveWordPool();
      const dueAll = sortDueByUrgency(
        ALL_ITEMS.filter(w => {
          const rec = state.cards[w.id];
          return rec && !rec.graduated && rec.due > 0 && rec.due <= now;
        }),
        now
      );
      const unseen = pool.filter(w => !state.cards[w.id] || state.cards[w.id].attempts === 0);
      const newBatch = unseen.slice(0, Math.max(20, state.settings.sessionSize || 40));
      candidates = [...dueAll, ...maybeShuffle(newBatch)];
    } else if (mode === 'due-all') {
      candidates = sortDueByUrgency(
        ALL_ITEMS.filter(w => {
          const rec = state.cards[w.id];
          return rec && !rec.graduated && rec.due > 0 && rec.due <= now;
        }),
        now
      );
    } else if (mode === 'weak-all') {
      candidates = maybeShuffle(getWeakWords().map(x => x.word));
    } else {
      const order = mode === 'chunks' ? 'chunks' : mode === 'deck-day' ? 'day' : 'freq';
      const words = getDeckWords(state.settings.deckIdx, order);
      if (state.settings.stage === 1) {
        const dueList = [], newList = [], learningList = [], masteredList = [];
        for (const w of words) {
          const rec = getCardRecord(w.id);
          if (rec.graduated) continue;
          if (rec.due > 0 && rec.due <= now) dueList.push(w);
          else if (rec.attempts === 0) newList.push(w);
          else if (!isLongTermMastered(rec)) learningList.push(w);
          else masteredList.push(w);
        }
        candidates = [...sortDueByUrgency(dueList, now), ...maybeShuffle(newList), ...maybeShuffle(learningList)];
        if (candidates.length === 0) candidates = maybeShuffle(masteredList);
      } else {
        const withEx = words.filter(w => getExamples(w).length > 0 && !getCardRecord(w.id).graduated);
        const pending = withEx.filter(w => !getCardRecord(w.id).stage2Done);
        candidates = maybeShuffle(pending.length > 0 ? pending : withEx);
      }
    }

    const limit = state.settings.sessionSize;
    queue = limit > 0 ? candidates.slice(0, limit) : [...candidates];
    audioIndex = 0;
    nextCard();
  }

  function highlightWordInSentence(sentence, word) {
    if (word.includes(' ')) {
      const parts = word.split(/\s+/).map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      const re = new RegExp(`\\b(${parts[0]}\\w*(?:\\s+\\w+){0,2}\\s+${parts.slice(1).join('\\s+')})\\b`, 'gi');
      return sentence.replace(re, '<span class="hl-word">$1</span>');
    }
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const stem = word.length > 4 ? word.slice(0, -1) : word;
    const escStem = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`\\b(${escaped}[a-z]*|${escStem}[a-z]{0,4})\\b`, 'gi');
    return sentence.replace(re, '<span class="hl-word">$1</span>');
  }

  function formatPolysemyMeaning(meaning) {
    if (!meaning.includes(';')) return meaning;
    const parts = meaning.split(';').map(s => s.trim()).filter(Boolean);
    if (parts.length <= 1) return meaning;
    return `${parts[0]}<span class="meaning-sub">${parts.slice(1).join(' · ')}</span>`;
  }

  // Timer with Auto-Pause on tab/screen hide & manual pause
  function startPulseTimer() {
    stopPulseTimer();
    timerPaused = false;
    updatePausePill();
    cardStartMs = performance.now();
    lockedElapsedMs = 0;
    const timerEl = $('reflexTimer');
    const fillEl = $('pulseFill');
    const statusEl = $('reflexFeedback');

    function tick() {
      if (timerPaused || revealed || state.settings.audioMode) return;
      const sec = (performance.now() - cardStartMs) / 1000;
      timerEl.textContent = `${sec.toFixed(1)}s`;
      fillEl.style.width = `${Math.min(100, (sec / 3.0) * 100)}%`;
      const cls = sec <= 1.5 ? 'fast' : sec <= 3.0 ? 'warn' : 'slow';
      timerEl.className = `timer mono ${cls}`;
      fillEl.className = `pulse-fill ${cls}`;
      statusEl.className = `reflex-status ${cls}`;
      if (sec <= 1.5) statusEl.textContent = '1.5초 이내 · 1초 컷 통과 구간';
      else if (sec <= 3.0) statusEl.textContent = '1.5초 초과 · 느림 구간 (3초 넘기면 모름)';
      else statusEl.textContent = '3.0초 초과 · 모름 확정 구간';
      rafId = requestAnimationFrame(tick);
    }
    rafId = requestAnimationFrame(tick);
  }

  function stopPulseTimer() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function pauseTimer(reason = '일시정지됨 · 탭하여 0.0s부터 재개') {
    if (revealed || state.settings.audioMode || !currentCard || timerPaused) return;
    timerPaused = true;
    stopPulseTimer();
    updatePausePill();
    $('reflexFeedback').className = 'reflex-status warn';
    $('reflexFeedback').textContent = reason;
    $('reflexTimer').textContent = '0.0s';
    $('pulseFill').style.width = '0%';
  }

  function resumeTimer() {
    if (!timerPaused || revealed || state.settings.audioMode || !currentCard) return;
    startPulseTimer();
  }

  function updatePausePill() {
    const btn = $('btnPauseTimer');
    btn.textContent = timerPaused ? '재개' : '일시정지';
    btn.classList.toggle('paused', timerPaused);
    btn.classList.toggle('hidden', revealed || state.settings.audioMode);
  }

  // Hands-free Dual Coding Audio Loop (English -> silent recall gap -> Korean TTS -> next)
  function speakText(text, lang, rate = 0.94, onEnd = null) {
    if (!('speechSynthesis' in window)) {
      if (onEnd) setTimeout(onEnd, 800);
      return;
    }
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = lang;
    u.rate = rate;
    if (onEnd) {
      let done = false;
      const finish = () => { if (!done) { done = true; onEnd(); } };
      u.onend = finish;
      u.onerror = finish;
      setTimeout(finish, 4500); // Safety fallback for iOS Safari speech quirks
    }
    window.speechSynthesis.speak(u);
  }

  function stopAudioLoop() {
    audioRunning = false;
    clearTimeout(audioTimeout);
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    if ($('btnAudioPlay')) $('btnAudioPlay').textContent = '재생 시작';
  }

  function playCurrentAudioItem() {
    if (!audioRunning || queue.length === 0) return;
    const item = queue[audioIndex % queue.length];
    const gapMs = Number($('selectAudioGap').value) || 2000;

    $('audioWord').textContent = item.word;
    $('audioMeaningPreview').classList.add('hidden');
    $('audioMeaningPreview').textContent = item.meaning;
    $('audioPhase').textContent = `(${(audioIndex % queue.length) + 1}/${queue.length}) 영어 발음 재생 중...`;

    speakText(item.word, 'en-US', 0.9, () => {
      if (!audioRunning) return;
      $('audioPhase').textContent = `${(gapMs / 1000).toFixed(1)}초 정적 — 머릿속으로 뜻을 떠올리세요`;
      audioTimeout = setTimeout(() => {
        if (!audioRunning) return;
        $('audioMeaningPreview').classList.remove('hidden');
        $('audioPhase').textContent = '한국어 뜻 확인 중...';
        const koClean = item.meaning.replace(/\[[^\]]*\]|\([^)]*\)/g, '').split(';')[0].trim();
        speakText(koClean, 'ko-KR', 1.0, () => {
          if (!audioRunning) return;
          audioTimeout = setTimeout(() => {
            if (!audioRunning) return;
            audioIndex = (audioIndex + 1) % queue.length;
            playCurrentAudioItem();
          }, 850);
        });
      }, gapMs);
    });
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
    const pool = card.isChunk ? CHUNK_WORDS : WM_WORDS;
    const distractors = [];
    const used = new Set([card.id]);
    if (Array.isArray(card.confusables)) {
      for (const cf of card.confusables) {
        const found = pool.find(w => w.word.toLowerCase() === cf.w.toLowerCase());
        if (found && !used.has(found.id) && distractors.length < 1) {
          used.add(found.id);
          distractors.push(found);
        }
      }
    }
    while (distractors.length < 3 && used.size < pool.length) {
      const cand = pool[Math.floor(Math.random() * pool.length)];
      if (!used.has(cand.id) && cand.meaning !== card.meaning) {
        used.add(cand.id);
        distractors.push(cand);
      }
    }
    shuffle([card, ...distractors]).forEach((ch, idx) => {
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
    revealTimestampMs = performance.now();
    stopPulseTimer();
    updatePausePill();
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

  function renderCognitiveAids(card, rec, sec, forcedGrade) {
    const isStruggling = isLeech(rec) || rec.lapses > 0 || sec > 1.5 || forcedGrade === 1;
    let anyShown = false;

    // 1. Morphology (shown when struggling or leech)
    const morphRow = $('morphRow');
    if (card.morph && isStruggling) {
      morphRow.classList.remove('hidden');
      $('morphText').textContent = card.morph;
      anyShown = true;
    } else {
      morphRow.classList.add('hidden');
    }

    // 2. CSAT Paraphrasing Synonyms / Antonyms (always helpful compact 1-line)
    const synRow = $('synAntRow');
    const parts = [];
    if (card.syns && card.syns.length) parts.push(`≈ <b>${card.syns.join(' · ')}</b>`);
    if (card.ants && card.ants.length) parts.push(`↔ <b>${card.ants.join(' · ')}</b>`);
    if (parts.length > 0) {
      synRow.classList.remove('hidden');
      $('synAntText').innerHTML = parts.join(' &nbsp;|&nbsp; ');
      anyShown = true;
    } else {
      synRow.classList.add('hidden');
    }

    // 3. Confusable Pairs (shown when struggling / error / leech)
    const confBox = $('confusableBox');
    if (card.confusables && card.confusables.length && isStruggling) {
      confBox.classList.remove('hidden');
      $('confusableList').innerHTML = card.confusables.map(c => `<b>${c.w}</b> ${c.m}`).join(' &nbsp;·&nbsp; ');
      anyShown = true;
    } else {
      confBox.classList.add('hidden');
    }

    $('aidStack').classList.toggle('hidden', !anyShown);
  }

  function showRevealedDetails(sec, forcedGrade = null, isQuiz = false) {
    $('answerBox').classList.remove('hidden');
    $('wordBlock').classList.remove('hidden');
    updatePausePill();

    $('cardPron').textContent = currentCard.pron;
    $('cardPron').classList.toggle('hidden', !state.settings.showPron);
    $('cardMeaning').innerHTML = formatPolysemyMeaning(currentCard.meaning);

    const rec = getCardRecord(currentCard.id);
    const now = Date.now();
    const ret = state.settings.desiredRetention;
    $('leechPill').classList.toggle('hidden', !isLeech(rec));
    $('inputCardMemo').value = rec.memo || '';

    renderCognitiveAids(currentCard, rec, sec, forcedGrade);

    if (!currentIsContext || isQuiz) {
      renderCurrentExample();
    } else {
      $('cardExampleBox').classList.add('hidden');
    }

    const rNow = FSRS.currentRetrievability(rec, now);
    $('cardSrsMeta').textContent = rec.s > 0
      ? `FSRS · R ${Math.round((rNow ?? 1) * 100)}% · 안정성 S ${rec.s.toFixed(1)}일 · 난이도 D ${rec.d.toFixed(1)}/10 · 오답 ${rec.lapses}`
      : `신규 · 목표 기억률 ${Math.round(ret * 100)}%`;

    const fb = $('reflexFeedback');
    if (isQuiz) {
      if (forcedGrade === 4) { fb.className = 'reflex-status fast'; fb.textContent = `${sec.toFixed(1)}s · 초고속 정답 (FSRS Easy)`; }
      else if (forcedGrade === 3) { fb.className = 'reflex-status fast'; fb.textContent = `${sec.toFixed(1)}s · 정답 (FSRS Good)`; }
      else if (forcedGrade === 2) { fb.className = 'reflex-status warn'; fb.textContent = `${sec.toFixed(1)}s · 정답이지만 느림 (FSRS Hard)`; }
      else { fb.className = 'reflex-status slow'; fb.textContent = `${sec.toFixed(1)}s · 오답 (FSRS Again · 재출제)`; }
      return;
    }

    const rtStrict = state.settings.rtWeighted;
    const isSlowZone = rtStrict && sec > 1.5 && sec <= 3.0;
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
        ? `${sec.toFixed(1)}s · 초고속 반사신경 (정답 Space · 틀렸으면 ⌥/⌘)`
        : `${sec.toFixed(1)}s · 1초 컷 통과 (정답 Space · 틀렸으면 ⌥/⌘)`;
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
    timerPaused = false;
    updateGlobalUI();

    if (queue.length === 0) {
      $('flashcard').classList.add('hidden');
      $('sessionComplete').classList.remove('hidden');
      const mode = state.settings.mode;
      if (mode === 'due-all') {
        $('completeTitle').textContent = '오늘 FSRS 복습 대기 항목이 없습니다';
        $('completeDesc').textContent = '오늘의 최적 세션이나 숙어·연어 팩에서 새 항목을 학습해 보세요.';
      } else if (mode === 'weak-all') {
        $('completeTitle').textContent = '취약 · 거머리 복습을 마쳤습니다';
        $('completeDesc').textContent = '오답과 고난도(D) 항목을 모두 점검했습니다.';
      } else {
        $('completeTitle').textContent = '이번 세션을 마쳤습니다';
        $('completeDesc').textContent = 'FSRS가 기억 안정성과 일일 부하 분산에 맞춰 다음 복습을 예약했습니다.';
      }
      return;
    }

    $('sessionComplete').classList.add('hidden');
    $('flashcard').classList.remove('hidden');

    // Audio mode toggle
    if (state.settings.audioMode) {
      $('audioPanel').classList.remove('hidden');
      $('wordBlock').classList.add('hidden');
      $('stage2SentenceBox').classList.add('hidden');
      $('quizGrid').classList.add('hidden');
      $('answerBox').classList.add('hidden');
      $('actionDock').classList.add('hidden');
      $('btnGraduate').classList.add('hidden');
      const item = queue[audioIndex % queue.length];
      $('audioWord').textContent = item.word;
      $('cardQueueInfo').textContent = `오디오 ${queue.length}항목`;
      $('cardCsatBadge').textContent = item.examCount > 0 ? `수능 ${item.examCount}/24회` : `DAY ${item.day}`;
      $('cardStateBadge').className = 'state-tag hidden';
      $('cardDsrBadge').classList.add('hidden');
      return;
    }

    $('audioPanel').classList.add('hidden');
    $('actionDock').classList.remove('hidden');
    $('btnGraduate').classList.remove('hidden');

    currentCard = queue[0];
    const rec = getCardRecord(currentCard.id);
    const now = Date.now();
    const exs = getExamples(currentCard);
    currentExIdx = exs.length > 0 ? (rec.exIdx % exs.length) : 0;

    const autoEvolved =
      state.settings.autoContext &&
      !state.settings.quizMode &&
      state.settings.stage === 1 &&
      rec.s >= AUTO_CONTEXT_STABILITY_DAYS &&
      exs.length > 0;
    currentIsContext = !state.settings.quizMode && exs.length > 0 && (state.settings.stage === 2 || autoEvolved);

    $('cardQueueInfo').textContent = `${queue.length} 남음`;
    const csat = $('cardCsatBadge');
    if (currentCard.examCount > 0) {
      csat.textContent = currentCard.isChunk ? `숙어 · 수능 ${currentCard.examCount}/24회` : `수능 ${currentCard.examCount}/24회`;
      csat.className = currentCard.examCount >= 10 ? 'csat-tag hot' : 'csat-tag';
    } else {
      csat.textContent = currentCard.isChunk ? '필수 숙어·연어' : `DAY ${currentCard.day}`;
      csat.className = 'csat-tag';
    }

    const stTag = $('cardStateBadge');
    if (isLeech(rec)) { stTag.textContent = `거머리 ${rec.lapses}`; stTag.className = 'state-tag leech'; }
    else if (autoEvolved) { stTag.textContent = '장기 문맥 진화'; stTag.className = 'state-tag evolved'; }
    else if (rec.due > 0 && rec.due <= now) { stTag.textContent = 'FSRS 복습'; stTag.className = 'state-tag due'; }
    else if (rec.attempts === 0) { stTag.textContent = '신규'; stTag.className = 'state-tag'; }
    else { stTag.className = 'state-tag hidden'; }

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
      $('shortcutLegend').textContent = '선택 1 · 2 · 3 · 4 · 다음 Space · 이미앎 X · 발음 S · 취소 Z';
    } else {
      $('quizGrid').classList.add('hidden');
      $('revealRow').classList.remove('hidden');
      $('shortcutLegend').textContent = '확인 Space · 모름 ⌥ · 헷갈림/보류 ⌘ · 1초 컷 Space · 이미앎 X · 일시정지 P · 예문 E · 발음 S · 취소 Z';
    }

    startPulseTimer();
  }

  function revealAnswer() {
    if (!currentCard || revealed || state.settings.quizMode || state.settings.audioMode) return;
    if (timerPaused) {
      resumeTimer();
      return;
    }
    revealed = true;
    revealTimestampMs = performance.now();
    stopPulseTimer();
    lockedElapsedMs = Math.max(100, performance.now() - cardStartMs);
    const sec = lockedElapsedMs / 1000;

    $('revealRow').classList.add('hidden');
    $('rateRow').classList.remove('hidden');
    showRevealedDetails(sec, null, false);
  }

  // Graduate ("이미 앎" — X key): immediately master with S = 90d & remove from queue
  function graduateCurrentCard() {
    if (!currentCard || state.settings.audioMode) return;
    undoSnapshot = {
      state: JSON.parse(JSON.stringify(state)),
      queueIds: queue.map(w => w.id),
    };
    $('btnUndo').classList.remove('hidden');

    const card = queue.shift();
    const rec = getCardRecord(card.id);
    const now = Date.now();
    rec.graduated = true;
    rec.s = 90;
    rec.d = 1.5;
    rec.interval = 90;
    rec.reps = Math.max(2, rec.reps + 1);
    rec.due = now + 90 * ONE_DAY_MS;
    rec.lastReview = now;
    rec.attempts += 1;
    state.cards[card.id] = rec;

    saveState();
    populateDeckSelector();
    updateGlobalUI();
    toast(`'${card.word}' 졸업 완료 (90일 제외 · Z로 취소)`);
    nextCard();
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

    // Track True Retention on genuinely spaced reviews (elapsed >= 0.5 days)
    if (rec.lastReview > 0 && (now - rec.lastReview) >= 0.5 * ONE_DAY_MS) {
      state.stats.trueReviewTotal = (state.stats.trueReviewTotal || 0) + 1;
      if (grade >= 2) state.stats.trueReviewPass = (state.stats.trueReviewPass || 0) + 1;
    }

    const fsrsOut = FSRS.review(rec, grade, now, state.settings.desiredRetention);
    // Apply FSRS Load Balancing (+/-1~2 days to least crowded day) for intervals >= 4d
    let finalInterval = fsrsOut.interval;
    if (finalInterval >= 4) {
      finalInterval = FSRS.balanceInterval(finalInterval, buildDueLoadMap());
    }

    rec.s = fsrsOut.s;
    rec.d = fsrsOut.d;
    rec.interval = finalInterval;
    rec.due = finalInterval === 0 ? now : now + finalInterval * ONE_DAY_MS;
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

    const exs = getExamples(card);
    if (exs.length > 1) rec.exIdx = (currentExIdx + 1) % exs.length;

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

    // Gentle backup reminder every 100 cumulative reviews
    const totalReviews = (state.stats.counts.good || 0) + (state.stats.counts.hard || 0) + (state.stats.counts.again || 0);
    if (totalReviews > 0 && totalReviews % 100 === 0) {
      setTimeout(() => toast(`누적 ${totalReviews}회 달성! 설정에서 백업을 권장합니다`), 400);
    }

    saveState();
    populateDeckSelector();
    updateGlobalUI();
    if (advance) nextCard();
  }

  function rateCard(intent) {
    if (!currentCard || !revealed || state.settings.quizMode || state.settings.audioMode) return;
    // 180ms Debounce guard to prevent accidental double-Space skip
    if (performance.now() - revealTimestampMs < REVEAL_DEBOUNCE_MS) return;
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

  function updateGlobalUI() {
    const pool = getActiveWordPool();
    let masteredTotal = 0, learningTotal = 0, dueTotal = 0;
    const now = Date.now();
    for (const w of pool) {
      const rec = state.cards[w.id];
      if (!rec) continue;
      if (isLongTermMastered(rec)) masteredTotal++;
      else if (isShortTermLearning(rec)) learningTotal++;
    }
    for (const w of ALL_ITEMS) {
      const rec = state.cards[w.id];
      if (rec && !rec.graduated && (rec.due || 0) > 0 && rec.due <= now) dueTotal++;
    }

    const cov = calcCoverage();
    $('statToday').textContent = state.stats.todayCount;
    $('statDue').textContent = dueTotal;
    $('statMastered').textContent = masteredTotal;
    $('statTotalDenom').textContent = `/${pool.length}`;
    $('statCoverage').textContent = `${cov.masterPct.toFixed(1)}%`;

    const mode = state.settings.mode;
    const isDeckMode = mode === 'deck-freq' || mode === 'deck-day' || mode === 'chunks';
    $('deckSelectCell').classList.toggle('disabled', !isDeckMode);

    if (mode === 'smart') {
      $('deckProgressLabel').textContent = `오늘의 최적 세션 · FSRS 복습 ${dueTotal} + 빈출 신규`;
      $('deckProgressPct').textContent = `정착 ${masteredTotal} · 학습중 ${learningTotal}`;
      $('deckProgressFill').style.width = `${(masteredTotal / pool.length) * 100}%`;
      $('deckLearningFill').style.width = `${((masteredTotal + learningTotal) / pool.length) * 100}%`;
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
      const order = mode === 'chunks' ? 'chunks' : mode === 'deck-day' ? 'day' : 'freq';
      const ds = getDeckStats(state.settings.deckIdx, order);
      const prefix = order === 'chunks' ? '숙어 세트' : order === 'freq' ? '빈출 세트' : 'DAY';
      $('deckProgressLabel').textContent = `${prefix} ${String(state.settings.deckIdx + 1).padStart(2, '0')} · 기억 정착`;
      $('deckProgressPct').textContent = `장기 ${ds.pct}% (${ds.mastered}/${ds.total}) · 학습중 ${ds.learning}`;
      $('deckProgressFill').style.width = `${ds.pct}%`;
      $('deckLearningFill').style.width = `${ds.learnPct}%`;
    }

    const ds = getDeckStats(state.settings.deckIdx);
    const canStage2 = ds.unlockedStage2 || state.settings.unlockStage2;
    $('btnStage1').classList.toggle('active', !state.settings.quizMode && !state.settings.audioMode && state.settings.stage === 1);
    $('btnStage2').classList.toggle('active', !state.settings.quizMode && !state.settings.audioMode && state.settings.stage === 2);
    $('btnStage2').classList.toggle('locked', !canStage2);
    $('btnStage2').textContent = canStage2 ? '문맥' : '문맥잠금';
    $('btnQuizMode').classList.toggle('active', state.settings.quizMode && !state.settings.audioMode);
    $('btnAudioMode').classList.toggle('active', state.settings.audioMode);

    $('btnPronToggle').classList.toggle('active', state.settings.showPron);
    document.body.classList.toggle('dark', state.settings.darkMode);
    $('btnThemeToggle').textContent = state.settings.darkMode ? '라이트' : '다크';
  }

  function renderDeckGrid() {
    const grid = $('deckGrid');
    const order = $('selectDeckOrderView').value;
    const list = getOrderedList(order);
    const totalDecks = Math.ceil(list.length / DECK_SIZE);
    grid.innerHTML = '';

    for (let i = 0; i < totalDecks; i++) {
      const ds = getDeckStats(i, order);
      const words = getDeckWords(i, order);
      const tile = document.createElement('div');
      tile.className = `deck-tile ${ds.pct === 100 ? 'mastered' : ''}`;
      const title = order === 'chunks'
        ? `숙어 세트 ${String(i + 1).padStart(2, '0')}`
        : order === 'freq'
          ? `빈출 세트 ${String(i + 1).padStart(2, '0')}`
          : `DAY ${String(i + 1).padStart(2, '0')}`;
      const sub = order === 'day'
        ? `${words[0]?.word} – ${words[words.length - 1]?.word}`
        : `수능 ${words[0]?.examCount ?? 0}–${words[words.length - 1]?.examCount ?? 0}회 · 학습중 ${ds.learning}`;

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
        state.settings.mode = order === 'chunks' ? 'chunks' : order === 'freq' ? 'deck-freq' : 'deck-day';
        state.settings.deckIdx = i;
        state.settings.stage = 1;
        state.settings.quizMode = false;
        state.settings.audioMode = false;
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
    if (!q) { box.classList.add('hidden'); box.innerHTML = ''; return; }
    const matches = ALL_ITEMS.filter(w => {
      const memo = (state.cards[w.id]?.memo || '').toLowerCase();
      return w.word.toLowerCase().includes(q) || w.meaning.includes(q) || memo.includes(q);
    }).slice(0, 25);

    box.classList.remove('hidden');
    if (matches.length === 0) { box.innerHTML = '<div class="empty-state">검색 결과가 없습니다.</div>'; return; }
    box.innerHTML = matches.map(w => {
      const rec = getCardRecord(w.id);
      const status = rec.graduated ? '졸업' : rec.s > 0 ? `S ${rec.s.toFixed(1)}d` : '미학습';
      const memoHtml = rec.memo ? `<span class="search-memo">메모: ${rec.memo}</span>` : '';
      const tag = w.isChunk ? '숙어 · ' : '';
      return `
        <div class="search-row">
          <div>
            <span class="search-word">${w.word}</span>
            <span class="search-pron">${tag}${w.pron} · 수능 ${w.examCount}/24회</span>
          </div>
          <div class="search-meaning">${w.meaning}${memoHtml}</div>
          <span class="mono muted-sm">${status}</span>
        </div>
      `;
    }).join('');
  }

  function calcStreak() {
    let streak = 0;
    let offset = (state.stats.daily[todayStr(0)] || 0) === 0 ? -1 : 0;
    while ((state.stats.daily[todayStr(offset)] || 0) > 0) { streak++; offset--; }
    return streak;
  }

  function renderStats() {
    const c = state.stats.counts;
    const total = (c.good || 0) + (c.hard || 0) + (c.again || 0);
    const pct = n => total > 0 ? Math.round((n / total) * 100) : 0;
    const exactPct = n => total > 0 ? `${((n / total) * 100).toFixed(2)}%` : '0%';

    const now = Date.now();
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayStartMs = todayStart.getTime();

    const pool = getActiveWordPool();
    let sLong = 0, sMid = 0, sShort = 0;
    let rSum = 0, rCount = 0;
    const forecast = [0, 0, 0, 0, 0, 0, 0];

    for (const w of pool) {
      const rec = state.cards[w.id];
      if (!rec || (!rec.graduated && (!rec.s || rec.s <= 0))) continue;
      if (rec.graduated || rec.s >= 14) sLong++;
      else if (rec.s >= 3) sMid++;
      else sShort++;
    }

    for (const w of ALL_ITEMS) {
      const rec = state.cards[w.id];
      if (!rec || rec.graduated || !rec.s || rec.s <= 0) continue;
      const r = FSRS.currentRetrievability(rec, now);
      if (r !== null) { rSum += r; rCount++; }
      if (rec.due > 0) {
        const dayDiff = Math.floor((rec.due - todayStartMs) / ONE_DAY_MS);
        if (dayDiff <= 0) forecast[0]++;
        else if (dayDiff < 7) forecast[dayDiff]++;
      }
    }

    const N = pool.length || 1;
    const masteredCnt = sLong + sMid;
    const learnCnt = masteredCnt + sShort;
    const masterPct = (masteredCnt / N) * 100;
    const learnPct = (learnCnt / N) * 100;
    const cov = calcCoverage();
    const CIRC = 2 * Math.PI * 50;

    $('ringMasterPct').textContent = `${masterPct.toFixed(1)}%`;
    $('ringMasterSub').textContent = `${masteredCnt} / ${N} 단어 (학습중 ${sShort})`;
    $('ringMasterArc').style.strokeDashoffset = String(CIRC * (1 - masterPct / 100));
    $('ringLearnArc').style.strokeDashoffset = String(CIRC * (1 - learnPct / 100));

    $('ringCovPct').textContent = `${cov.masterPct.toFixed(1)}%`;
    $('ringCovSub').textContent = `학습중 포함 ${cov.learnPct.toFixed(1)}%`;
    $('ringCovArc').style.strokeDashoffset = String(CIRC * (1 - cov.masterPct / 100));
    $('ringCovLearnArc').style.strokeDashoffset = String(CIRC * (1 - cov.learnPct / 100));

    $('milestoneFill').style.width = `${Math.min(100, masterPct)}%`;
    document.querySelectorAll('.m-dot').forEach(dot => {
      dot.classList.toggle('reached', masterPct >= Number(dot.dataset.at));
    });

    const activeDays = Object.values(state.stats.daily).filter(v => v > 0).length;
    if (learnCnt >= 10 && activeDays >= 1) {
      const pacePerDay = Math.max(5, learnCnt / activeDays);
      const remain = Math.max(0, N - masteredCnt);
      const estDays = Math.ceil(remain / pacePerDay);
      $('etaLabel').textContent = remain === 0
        ? `${N}단어 장기 정착 완료`
        : `현재 페이스 기준 약 ${estDays}일 뒤 완주 (${todayStr(estDays).replace(/-/g, '.')} 예상)`;
    } else {
      $('etaLabel').textContent = '10단어 이상 학습 시 완주 예상일 자동 산출';
    }

    // True Retention Diagnosis
    const trTot = state.stats.trueReviewTotal || 0;
    const trPass = state.stats.trueReviewPass || 0;
    const targetPct = Math.round(state.settings.desiredRetention * 100);
    if (trTot >= 10) {
      const trPct = Math.round((trPass / trTot) * 100);
      $('kpiTrueRetention').textContent = `${trPct}%`;
      if (trPct > targetPct + 4) {
        $('retentionAdviceText').textContent = `실제 복습 기억률(${trPct}%)이 목표(${targetPct}%)보다 높습니다. 목표를 85%로 낮춰 복습 시간을 아낄 수 있습니다.`;
      } else if (trPct < targetPct - 5) {
        $('retentionAdviceText').textContent = `실제 복습 기억률(${trPct}%)이 목표(${targetPct}%)보다 낮습니다. 신규 양을 잠시 줄이거나 목표를 95%로 올려 정착을 다지세요.`;
      } else {
        $('retentionAdviceText').textContent = `실제 복습 기억률(${trPct}%)이 목표(${targetPct}%)와 완벽히 일치하는 최적 구간입니다.`;
      }
    } else {
      $('kpiTrueRetention').textContent = '—';
      $('retentionAdviceText').textContent = `수면 후 복습이 10회 이상 쌓이면(현재 ${trTot}회) 목표(${targetPct}%) 대비 실제 기억률을 자동 진단합니다.`;
    }

    $('kpiStreak').textContent = `${calcStreak()}일`;
    $('kpiTotalReviews').textContent = total.toLocaleString();
    $('kpiGoodRate').textContent = `${pct(c.good || 0)}%`;
    $('kpiAvgSpeed').textContent = state.stats.timedCount > 0
      ? `${(state.stats.totalTimeMs / state.stats.timedCount / 1000).toFixed(1)}s` : '—';
    $('kpiAvgR').textContent = rCount > 0 ? `${Math.round((rSum / rCount) * 100)}%` : '—';

    // 56-day heatmap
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

    // Upcoming 7-day forecast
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
    $('barStabLong').style.width = `${((sLong / N) * 100).toFixed(2)}%`;
    $('barStabMid').style.width = `${((sMid / N) * 100).toFixed(2)}%`;
    $('barStabShort').style.width = `${((sShort / N) * 100).toFixed(2)}%`;

    $('distCounts').textContent = `1초 컷 ${c.good || 0} · 애매 ${c.hard || 0} · 모름 ${c.again || 0}`;
    $('barGood').style.width = exactPct(c.good || 0);
    $('barHard').style.width = exactPct(c.hard || 0);
    $('barAgain').style.width = exactPct(c.again || 0);

    const sb = state.stats.speedBuckets;
    const sbTot = (sb.fast || 0) + (sb.warn || 0) + (sb.slow || 0);
    const sPct = n => sbTot > 0 ? Math.round((n / sbTot) * 100) : 0;
    $('speedAvgLabel').textContent = state.stats.timedCount > 0
      ? `평균 ${(state.stats.totalTimeMs / state.stats.timedCount / 1000).toFixed(1)}s` : '평균 —';
    $('speedFastFill').style.width = `${sPct(sb.fast || 0)}%`;
    $('speedWarnFill').style.width = `${sPct(sb.warn || 0)}%`;
    $('speedSlowFill').style.width = `${sPct(sb.slow || 0)}%`;
    $('speedFastPct').textContent = `${sPct(sb.fast || 0)}%`;
    $('speedWarnPct').textContent = `${sPct(sb.warn || 0)}%`;
    $('speedSlowPct').textContent = `${sPct(sb.slow || 0)}%`;

    const days = [];
    let weekTotal = 0, maxDay = 1;
    const dayNames = ['일', '월', '화', '수', '목', '금', '토'];
    for (let i = -6; i <= 0; i++) {
      const ds = todayStr(i);
      const cnt = state.stats.daily[ds] || 0;
      days.push({ ds, cnt, dow: dayNames[new Date(Date.now() + i * ONE_DAY_MS).getDay()] });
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
    $('weakList').innerHTML = weak.length === 0
      ? '<div class="empty-state">아직 모름 · 애매로 기록된 취약 단어가 없습니다.</div>'
      : weak.slice(0, 20).map(({ word, rec }) => {
          const avg = rec.attempts > 0 ? `${(rec.totalTimeMs / rec.attempts / 1000).toFixed(1)}s` : '—';
          return `
            <div class="data-row">
              <span class="data-word">${word.word}</span>
              <span class="data-meaning">${word.meaning}${rec.memo ? ' · ' + rec.memo : ''}</span>
              <span class="mono accent-red">D ${rec.d.toFixed(1)} · 오답 ${rec.lapses}${isLeech(rec) ? ' · 거머리' : ''}</span>
              <span class="mono muted-sm" style="text-align:right">${avg}</span>
            </div>
          `;
        }).join('');

    const rateLabel = { easy: '초고속', good: '1초 컷', hard: '보류', again: '모름' };
    $('recentLog').innerHTML = state.history.length === 0
      ? '<div class="empty-state">아직 선택한 학습 기록이 없습니다.</div>'
      : state.history.slice(0, 30).map(h => {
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

  function switchView(name) {
    stopAudioLoop();
    document.querySelectorAll('.nav-item').forEach(t => t.classList.toggle('active', t.dataset.view === name));
    document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === `view-${name}`));
    if (name === 'decks') renderDeckGrid();
    if (name === 'stats') renderStats();
  }

  // Compact Base64 Sync Code helpers (PC <-> iPhone clipboard sync)
  function encodeSyncCode(obj) {
    const json = JSON.stringify(obj);
    const bytes = new TextEncoder().encode(json);
    let bin = '';
    bytes.forEach(b => { bin += String.fromCharCode(b); });
    return 'VOCAB1:' + btoa(bin);
  }

  function decodeSyncCode(code) {
    const clean = code.trim();
    if (!clean.startsWith('VOCAB1:')) throw new Error('Invalid prefix');
    const bin = atob(clean.slice(7));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  function bindEvents() {
    document.querySelectorAll('.nav-item').forEach(tab => {
      tab.addEventListener('click', () => switchView(tab.dataset.view));
    });

    // Auto-pause on tab hide or window blur (protects against unfair 3s timeout!)
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) pauseTimer('화면 이탈로 일시정지 · 탭하여 0.0s 재개');
    });
    window.addEventListener('blur', () => {
      soloModifier = null;
      if ($('view-study').classList.contains('active') && $('settingsModal').classList.contains('hidden')) {
        pauseTimer('창 이탈로 일시정지 · 탭하여 0.0s 재개');
      }
    });

    $('btnPauseTimer').addEventListener('click', e => {
      e.stopPropagation();
      if (timerPaused) resumeTimer();
      else pauseTimer('일시정지됨 · 재개 누르면 0.0s부터 측정');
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
      if (m === 'deck-freq') { state.settings.order = 'freq'; $('selectDeckOrderView').value = 'freq'; }
      else if (m === 'deck-day') { state.settings.order = 'day'; $('selectDeckOrderView').value = 'day'; }
      else if (m === 'chunks') { state.settings.order = 'chunks'; state.settings.deckIdx = 0; $('selectDeckOrderView').value = 'chunks'; }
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
    $('btnGraduate').addEventListener('click', e => { e.stopPropagation(); graduateCurrentCard(); });

    $('btnStage1').addEventListener('click', () => {
      state.settings.stage = 1;
      state.settings.quizMode = false;
      state.settings.audioMode = false;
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
      state.settings.audioMode = false;
      saveState();
      buildQueue();
    });

    $('btnQuizMode').addEventListener('click', () => {
      state.settings.quizMode = !state.settings.quizMode;
      state.settings.audioMode = false;
      saveState();
      buildQueue();
    });

    $('btnAudioMode').addEventListener('click', () => {
      state.settings.audioMode = !state.settings.audioMode;
      if (state.settings.audioMode) state.settings.quizMode = false;
      saveState();
      buildQueue();
    });

    $('btnAudioPlay').addEventListener('click', () => {
      if (audioRunning) {
        stopAudioLoop();
        $('audioPhase').textContent = '일시정지됨';
      } else {
        audioRunning = true;
        $('btnAudioPlay').textContent = '일시정지';
        playCurrentAudioItem();
      }
    });

    $('btnAudioSkip').addEventListener('click', () => {
      clearTimeout(audioTimeout);
      if ('speechSynthesis' in window) window.speechSynthesis.cancel();
      audioIndex = (audioIndex + 1) % Math.max(1, queue.length);
      if (audioRunning) playCurrentAudioItem();
      else if (queue.length) {
        $('audioWord').textContent = queue[audioIndex].word;
        $('audioMeaningPreview').classList.add('hidden');
      }
    });

    $('btnReveal').addEventListener('click', revealAnswer);
    $('cardTapArea').addEventListener('click', e => {
      if (e.target.closest('#btnSpeak') || e.target.closest('.quiz-opt') || e.target.closest('#inputCardMemo') || e.target.closest('.ex-cycle-btn') || e.target.closest('#audioPanel')) return;
      if (timerPaused) { resumeTimer(); return; }
      if (!revealed && !state.settings.quizMode && !state.settings.audioMode) revealAnswer();
    });

    $('btnSpeak').addEventListener('click', e => {
      e.stopPropagation();
      if (currentCard) speakText(currentCard.word, 'en-US', 0.92);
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
      const list = getOrderedList();
      const totalDecks = Math.max(1, Math.ceil(list.length / DECK_SIZE));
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
      if (getWeakWords().length === 0) { toast('아직 취약 단어가 없습니다'); return; }
      state.settings.mode = 'weak-all';
      state.settings.quizMode = false;
      state.settings.audioMode = false;
      saveState();
      $('selectMode').value = 'weak-all';
      switchView('study');
      buildQueue();
    });

    // Settings Modal
    $('btnSettings').addEventListener('click', () => {
      pauseTimer('설정 확인 중 일시정지');
      $('settingRetention').value = String(state.settings.desiredRetention);
      $('settingTestedOnly').checked = state.settings.testedOnly;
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

    $('settingTestedOnly').addEventListener('change', e => {
      state.settings.testedOnly = e.target.checked;
      state.settings.deckIdx = 0;
      saveState();
      populateDeckSelector();
      buildQueue();
      toast(e.target.checked ? '최근 8년 기출 출제 1,477단어 우선 모드 ON' : '전체 2,000단어 모드');
    });

    $('settingRtWeighted').addEventListener('change', e => {
      state.settings.rtWeighted = e.target.checked;
      saveState();
      toast(e.target.checked ? '3단계 반사신경 잠금 ON' : '반사신경 잠금 OFF');
    });

    $('settingAutoContext').addEventListener('change', e => {
      state.settings.autoContext = e.target.checked;
      saveState();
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

    // 1-Click Clipboard Sync Code (PC <-> iPhone)
    $('btnCopySyncCode').addEventListener('click', async () => {
      try {
        const code = encodeSyncCode(state);
        await navigator.clipboard.writeText(code);
        toast('동기화 코드를 클립보드에 복사했습니다 (다른 기기에 붙여넣기)');
      } catch {
        prompt('아래 동기화 코드를 복사하세요:', encodeSyncCode(state));
      }
    });

    $('btnPasteSyncCode').addEventListener('click', async () => {
      let code = '';
      try { code = await navigator.clipboard.readText(); } catch {}
      if (!code || !code.trim().startsWith('VOCAB1:')) {
        code = prompt('동기화 코드(VOCAB1:...)를 붙여넣으세요:') || '';
      }
      if (!code.trim()) return;
      try {
        const parsed = decodeSyncCode(code);
        if (!parsed.cards) throw new Error('Invalid');
        const cards = {};
        for (const [k, v] of Object.entries(parsed.cards)) cards[k] = migrateCard(v);
        state = { ...defaultState(), ...parsed, cards };
        saveState();
        populateDeckSelector();
        buildQueue();
        $('settingsModal').classList.add('hidden');
        toast('동기화 코드로 학습 기록을 불러왔습니다');
      } catch {
        toast('올바른 동기화 코드가 아닙니다');
      }
    });

    $('btnExportBackup').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `vocab-fsrs-backup-${todayStr()}.json`;
      a.click();
      URL.revokeObjectURL(url);
      toast('학습 기록 JSON을 백업했습니다');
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

    // Keyboard Controls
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

      if (e.code === 'KeyZ' && !e.shiftKey) { e.preventDefault(); undoLast(); return; }
      if (e.code === 'KeyP' && !revealed && !state.settings.audioMode) {
        e.preventDefault();
        if (timerPaused) resumeTimer(); else pauseTimer();
        return;
      }
      if (e.code === 'KeyX' && currentCard && !state.settings.audioMode) {
        e.preventDefault();
        graduateCurrentCard();
        return;
      }
      if (e.code === 'KeyS' && currentCard) {
        e.preventDefault();
        speakText(currentCard.word, 'en-US', 0.92);
        return;
      }
      if (e.code === 'KeyE' && currentCard && (revealed || currentIsContext)) {
        e.preventDefault();
        cycleExample();
        return;
      }

      if (state.settings.audioMode) {
        if (e.code === 'Space') { e.preventDefault(); $('btnAudioPlay').click(); }
        return;
      }

      if (state.settings.quizMode) {
        if (!quizAnswered && ['1', '2', '3', '4'].includes(e.key)) {
          const target = document.querySelectorAll('.quiz-opt')[Number(e.key) - 1];
          if (target) target.click();
        } else if (quizAnswered && (e.code === 'Space' || e.code === 'Enter')) {
          e.preventDefault();
          nextCard();
        }
        return;
      }

      if (e.code === 'Space' || e.code === 'Enter') {
        e.preventDefault();
        if (timerPaused) { resumeTimer(); return; }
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
      if (state.settings.quizMode || state.settings.audioMode || !revealed) return;

      if (mod === 'Alt') { e.preventDefault(); rateCard('again'); }
      else if (mod === 'Meta') { e.preventDefault(); rateCard('hard'); }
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
