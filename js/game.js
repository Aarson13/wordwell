// Wordwell — game rules: scoring, validation and picking words.
(function () {
  "use strict";

  const WW = (window.WW = window.WW || {});
  const DATA = window.WW_WORDS || { answers: {}, valid: {} };
  const validSets = {};

  function validSet(len) {
    if (!validSets[len]) {
      const raw = DATA.valid[len];
      // words.js stores each list as an array; tolerate a whitespace-separated string too.
      const list = Array.isArray(raw) ? raw : String(raw || "").split(/\s+/);
      const set = new Set();
      for (let i = 0; i < list.length; i++) {
        const w = list[i];
        if (typeof w === "string" && w) set.add(w);
      }
      validSets[len] = set;
    }
    return validSets[len];
  }

  function isValid(len, word) {
    return typeof word === "string" && word.length === len && /^[a-z]+$/.test(word) && validSet(len).has(word);
  }

  /**
   * Wordle scoring with duplicate-letter handling.
   * Returns array of 2 (correct), 1 (present), 0 (absent) per letter.
   */
  function score(answer, guess) {
    const n = answer.length;
    const result = new Array(n).fill(0);
    const counts = {};
    for (let i = 0; i < n; i++) {
      if (guess[i] === answer[i]) {
        result[i] = 2;
      } else {
        counts[answer[i]] = (counts[answer[i]] || 0) + 1;
      }
    }
    for (let i = 0; i < n; i++) {
      if (result[i] !== 0) continue;
      const ch = guess[i];
      if (counts[ch] > 0) {
        result[i] = 1;
        counts[ch]--;
      }
    }
    return result;
  }

  function randInt(n) {
    if (n <= 1) return 0;
    try {
      const a = new Uint32Array(1);
      crypto.getRandomValues(a);
      return a[0] % n;
    } catch (e) {
      return Math.floor(Math.random() * n);
    }
  }

  function pickAnswer(len, avoid) {
    const pool = DATA.answers[len] || [];
    if (!pool.length) return "";
    const skip = avoid instanceof Set ? avoid : new Set(avoid || []);
    let fresh = pool.filter((w) => !skip.has(w));
    if (!fresh.length) fresh = pool;
    return fresh[randInt(fresh.length)];
  }

  function newGame(len) {
    const Store = WW.Store;
    const t = Store.nowIso();
    const avoid = Store.recentAnswers(Store.load().history, len, 40);
    return {
      id: Store.uid(),
      length: len,
      answer: pickAnswer(len, avoid),
      guesses: [],
      status: "playing",
      startedAt: t,
      updatedAt: t,
    };
  }

  function newGameFor(len, state) {
    const Store = WW.Store;
    const t = Store.nowIso();
    const avoid = Store.recentAnswers(state && state.history, len, 40);
    const cur = state && state.current;
    if (cur && cur.length === len && cur.answer) avoid.add(cur.answer);
    return {
      id: Store.uid(),
      length: len,
      answer: pickAnswer(len, avoid),
      guesses: [],
      status: "playing",
      startedAt: t,
      updatedAt: t,
    };
  }

  function historyEntry(game) {
    return {
      id: game.id,
      length: game.length,
      answer: game.answer,
      guesses: game.guesses.slice(),
      won: game.status === "won",
      startedAt: game.startedAt,
      endedAt: game.updatedAt,
    };
  }

  WW.Game = {
    score,
    isValid,
    pickAnswer,
    newGame,
    newGameFor,
    historyEntry,
  };
})();
