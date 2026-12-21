// Wordwell — local state, sanitising, merging and statistics.
// Everything that syncs lives in one plain JSON document (data.json).
(function () {
  "use strict";

  const WW = (window.WW = window.WW || {});
  const KEY = "wordwell.state.v1";
  const MAX_HISTORY = 1500;
  const LENGTHS = [3, 4, 5];

  function nowIso() {
    return new Date().toISOString();
  }

  function isoOr(value, fallback) {
    if (typeof value === "string" && value.length >= 10 && !Number.isNaN(Date.parse(value))) {
      return new Date(value).toISOString();
    }
    return fallback;
  }

  function maxIso() {
    let best = "";
    for (let i = 0; i < arguments.length; i++) {
      const v = arguments[i];
      if (typeof v === "string" && v > best) best = v;
    }
    return best || nowIso();
  }

  function uid() {
    const t = Date.now().toString(36);
    let r = "";
    try {
      const a = new Uint32Array(2);
      crypto.getRandomValues(a);
      r = a[0].toString(36) + a[1].toString(36);
    } catch (e) {
      r = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    }
    return "g_" + t + "_" + r.slice(0, 10);
  }

  function validLen(n) {
    return n === 3 || n === 4 || n === 5;
  }

  function isWord(w, len) {
    return typeof w === "string" && w.length === len && /^[a-z]+$/.test(w);
  }

  function freshState() {
    const t = nowIso();
    return {
      app: "wordwell",
      version: 1,
      updatedAt: t,
      settings: { length: 4, updatedAt: t },
      current: null,
      history: [],
      duel: null,
      duelHistory: [],
    };
  }

  /* ---------- Sanitising ---------- */

  function sanitizeCurrent(raw) {
    if (!raw || typeof raw !== "object") return null;
    const length = Number(raw.length);
    if (!validLen(length) || !isWord(raw.answer, length) || raw.answer.length !== length) return null;

    const id = typeof raw.id === "string" && raw.id ? raw.id.slice(0, 80) : uid();
    let guesses = [];
    if (Array.isArray(raw.guesses)) {
      for (const g of raw.guesses.slice(0, 6)) {
        if (isWord(g, length)) guesses.push(g);
      }
    }
    const answer = raw.answer;
    const won = guesses.indexOf(answer) !== -1;
    let status;
    if (raw.status === "won" || raw.status === "lost") status = raw.status;
    else if (won) status = "won";
    else if (guesses.length >= 6) status = "lost";
    else status = "playing";
    if (status === "won" && !won) status = "playing";

    const startedAt = isoOr(raw.startedAt, nowIso());
    const updatedAt = isoOr(raw.updatedAt, startedAt);
    return { id, length, answer, guesses, status, startedAt, updatedAt };
  }

  function sanitizeHistoryEntry(raw) {
    if (!raw || typeof raw !== "object") return null;
    const length = Number(raw.length);
    if (!validLen(length) || !isWord(raw.answer, length)) return null;
    const id = typeof raw.id === "string" && raw.id ? raw.id.slice(0, 80) : uid();
    let guesses = [];
    if (Array.isArray(raw.guesses)) {
      for (const g of raw.guesses.slice(0, 6)) {
        if (isWord(g, length)) guesses.push(g);
      }
    }
    if (!guesses.length) return null;
    const won = typeof raw.won === "boolean" ? raw.won : guesses.indexOf(raw.answer) !== -1;
    const startedAt = isoOr(raw.startedAt, nowIso());
    const endedAt = isoOr(raw.endedAt, startedAt);
    return { id, length, answer: raw.answer, guesses, won, startedAt, endedAt };
  }

  function historyFromCurrent(cur) {
    return {
      id: cur.id,
      length: cur.length,
      answer: cur.answer,
      guesses: cur.guesses.slice(),
      won: cur.status === "won",
      startedAt: cur.startedAt,
      endedAt: cur.updatedAt,
    };
  }

  function cmpHistory(a, b) {
    const ea = a.endedAt || "";
    const eb = b.endedAt || "";
    if (ea !== eb) return ea < eb ? -1 : 1;
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  }

  function capHistory(history) {
    const sorted = history.slice().sort(cmpHistory);
    return sorted.length > MAX_HISTORY ? sorted.slice(sorted.length - MAX_HISTORY) : sorted;
  }

  function sanitize(raw) {
    const out = freshState();
    if (!raw || typeof raw !== "object") return out;

    const fallbackTime = isoOr(raw.updatedAt, out.updatedAt);
    const st = raw.settings && typeof raw.settings === "object" ? raw.settings : {};
    const len = Number(st.length);
    out.settings = {
      length: validLen(len) ? len : 4,
      updatedAt: isoOr(st.updatedAt, fallbackTime),
    };

    const map = new Map();
    if (Array.isArray(raw.history)) {
      for (const r of raw.history) {
        const g = sanitizeHistoryEntry(r);
        if (!g) continue;
        const prev = map.get(g.id);
        if (!prev || cmpHistory(g, prev) > 0) map.set(g.id, g);
      }
    }

    const cur = sanitizeCurrent(raw.current);
    if (cur) {
      out.current = cur;
      if (cur.status !== "playing") {
        const entry = historyFromCurrent(cur);
        const prev = map.get(entry.id);
        if (!prev || cmpHistory(entry, prev) > 0) map.set(entry.id, entry);
      }
    }

    out.history = capHistory(Array.from(map.values()));

    // Two-player duels (online ones sync through data.json; pass & play stays local).
    const Duel = WW.Duel;
    if (Duel) {
      const duelMap = new Map();
      for (const h of Duel.sanitizeHistory(raw.duelHistory)) duelMap.set(h.id, h);
      const duel = Duel.sanitizeDuel(raw.duel);
      if (duel) {
        out.duel = duel;
        if (duel.status !== "playing") {
          const entry = Duel.sanitizeHistoryEntry(Duel.historyEntry(duel));
          if (entry) {
            const prev = duelMap.get(entry.id);
            if (!prev || Duel.cmpHistory(entry, prev) > 0) duelMap.set(entry.id, entry);
          }
        }
      }
      out.duelHistory = Duel.sanitizeHistory(Array.from(duelMap.values()));
    }

    out.updatedAt = maxIso(
      fallbackTime,
      out.settings.updatedAt,
      cur ? cur.updatedAt : "",
      out.duel ? out.duel.updatedAt : ""
    );
    return out;
  }

  /* ---------- Merging two synced documents ---------- */

  function pickSettings(a, b) {
    if (!a) return b;
    if (!b) return a;
    if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a : b;
    if (a.length !== b.length) return a.length > b.length ? a : b;
    return a;
  }

  function pickCurrent(a, b) {
    if (!a) return b || null;
    if (!b) return a;
    if (a.id === b.id) {
      if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a : b;
      if (a.guesses.length !== b.guesses.length) return a.guesses.length > b.guesses.length ? a : b;
      return JSON.stringify(a) >= JSON.stringify(b) ? a : b;
    }
    if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a : b;
    return a.id > b.id ? a : b;
  }

  /**
   * Merge two documents. Commutative and idempotent:
   *  - history is the union of games, by id (newest copy wins)
   *  - a finished current game is folded into history
   *  - current is whichever game was touched most recently
   *  - settings are taken from whichever side changed them last
   */
  function merge(a, b) {
    const A = a ? sanitize(a) : null;
    const B = b ? sanitize(b) : null;
    if (!A && !B) return freshState();
    if (!A) return B;
    if (!B) return A;

    const map = new Map();
    for (const list of [A.history, B.history]) {
      for (const g of list) {
        const prev = map.get(g.id);
        if (!prev || cmpHistory(g, prev) > 0) map.set(g.id, g);
      }
    }

    const cur = pickCurrent(A.current, B.current);
    if (cur && cur.status !== "playing") {
      const entry = historyFromCurrent(cur);
      const prev = map.get(entry.id);
      if (!prev || cmpHistory(entry, prev) > 0) map.set(entry.id, entry);
    }

    const settings = pickSettings(A.settings, B.settings);
    const Duel = WW.Duel;
    const duel = Duel ? Duel.mergeDuel(A.duel, B.duel) : null;
    const duelHistory = Duel ? Duel.mergeHistory(A.duelHistory, B.duelHistory) : [];
    return sanitize({
      updatedAt: maxIso(A.updatedAt, B.updatedAt),
      settings: settings,
      current: cur,
      history: Array.from(map.values()),
      duel: duel,
      duelHistory: duelHistory,
    });
  }

  function canonical(state) {
    return JSON.stringify(sanitize(state));
  }

  function sameState(a, b) {
    return canonical(a) === canonical(b);
  }

  /* ---------- Local persistence ---------- */

  function load() {
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) return freshState();
      return sanitize(JSON.parse(raw));
    } catch (e) {
      return freshState();
    }
  }

  function save(state) {
    try {
      localStorage.setItem(KEY, JSON.stringify(state));
      return true;
    } catch (e) {
      return false;
    }
  }

  function exportJSON(state) {
    return JSON.stringify(sanitize(state), null, 2) + "\n";
  }

  /* ---------- Statistics ---------- */

  function emptyStats() {
    return {
      played: 0,
      wins: 0,
      winRate: 0,
      streak: 0,
      maxStreak: 0,
      avgGuesses: 0,
      distribution: [0, 0, 0, 0, 0, 0],
    };
  }

  function computeOne(list) {
    const out = emptyStats();
    if (!list.length) return out;
    const sorted = list.slice().sort(cmpHistory);
    let run = 0;
    for (const g of sorted) {
      out.played++;
      if (g.won) {
        out.wins++;
        run++;
        if (run > out.maxStreak) out.maxStreak = run;
        const idx = Math.max(0, Math.min(5, g.guesses.length - 1));
        out.distribution[idx]++;
      } else {
        run = 0;
      }
    }
    out.streak = run;
    out.winRate = out.played ? Math.round((out.wins / out.played) * 100) : 0;
    out.avgGuesses = out.wins ? out.distribution.reduce((sum, n, i) => sum + n * (i + 1), 0) / out.wins : 0;
    return out;
  }

  function stats(history) {
    const all = Array.isArray(history) ? history : [];
    const byLength = {};
    for (const len of LENGTHS) byLength[len] = computeOne(all.filter((g) => g.length === len));
    return { overall: computeOne(all), byLength };
  }

  function latestWinGuessRow(history, len) {
    const list = (history || []).filter((g) => g.length === len && g.won).sort(cmpHistory);
    if (!list.length) return 0;
    return list[list.length - 1].guesses.length;
  }

  function recentAnswers(history, len, count) {
    const list = (history || [])
      .filter((g) => g.length === len)
      .sort(cmpHistory)
      .slice(-(count || 40));
    return new Set(list.map((g) => g.answer));
  }

  WW.Store = {
    LENGTHS,
    MAX_HISTORY,
    nowIso,
    uid,
    validLen,
    freshState,
    sanitize,
    merge,
    sameState,
    historyFromCurrent,
    cmpHistory,
    load,
    save,
    exportJSON,
    stats,
    latestWinGuessRow,
    recentAnswers,
  };
})();
