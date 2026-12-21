// Wordwell — duel rules: two players alternate guesses on one shared board.
// A duel round is a plain JSON object so it can live in data.json (online) or localStorage (pass & play).
(function () {
  "use strict";

  const WW = (window.WW = window.WW || {});
  const MAX_GUESSES = 6;
  const MAX_HISTORY = 200;

  function isSeat(x) {
    return x === "p1" || x === "p2";
  }

  function other(seat) {
    return seat === "p1" ? "p2" : "p1";
  }

  function validLen(n) {
    return n === 3 || n === 4 || n === 5;
  }

  function isWord(w, len) {
    return typeof w === "string" && w.length === len && /^[a-z]+$/.test(w);
  }

  function nowIso() {
    return new Date().toISOString();
  }

  function isoOr(value, fallback) {
    if (typeof value === "string" && value.length >= 10 && !Number.isNaN(Date.parse(value))) {
      return new Date(value).toISOString();
    }
    return fallback;
  }

  function cmpStr(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
  }

  /** ISO timestamp strictly newer than every given timestamp (clock-skew safe ordering). */
  function stamp() {
    let ms = Date.now();
    for (let i = 0; i < arguments.length; i++) {
      const v = arguments[i];
      const t = typeof v === "string" ? Date.parse(v) : NaN;
      if (!Number.isNaN(t) && t >= ms) ms = t + 1;
    }
    return new Date(ms).toISOString();
  }

  function newId(prefix) {
    const t = Date.now().toString(36);
    let r = "";
    try {
      const a = new Uint32Array(2);
      crypto.getRandomValues(a);
      r = a[0].toString(36) + a[1].toString(36);
    } catch (e) {
      r = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    }
    return (prefix || "d") + "_" + t + "_" + r.slice(0, 8);
  }

  function cleanName(value, fallback) {
    if (typeof value !== "string") return fallback;
    const s = value.replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 18);
    return s || fallback;
  }

  function expectedBy(starter, index) {
    const st = isSeat(starter) ? starter : "p1";
    return index % 2 === 0 ? st : other(st);
  }

  /** Keep the valid alternating prefix of the guesses, stopping at a solve or six guesses. */
  function cleanGuesses(raw, length, answer, starter) {
    const out = [];
    if (!Array.isArray(raw)) return out;
    for (let i = 0; i < raw.length && out.length < MAX_GUESSES; i++) {
      const g = raw[i];
      if (!g || typeof g !== "object") break;
      const want = expectedBy(starter, out.length);
      const by = g.by === undefined ? want : g.by;
      if (by !== want) break;
      const word = typeof g.word === "string" ? g.word.toLowerCase() : "";
      if (!isWord(word, length)) break;
      out.push({ by: by, word: word });
      if (word === answer) break;
    }
    return out;
  }

  function resultOf(duel) {
    const guesses = duel.guesses || [];
    const last = guesses.length ? guesses[guesses.length - 1] : null;
    const winner = last && last.word === duel.answer ? last.by : null;
    const status = winner ? "won" : guesses.length >= MAX_GUESSES ? "lost" : "playing";
    return { status: status, winner: winner };
  }

  function finishFields(duel) {
    const d = resultOf(duel);
    duel.status = d.status;
    duel.winner = d.winner;
    return duel;
  }

  function sanitizeDuel(raw) {
    if (!raw || typeof raw !== "object") return null;
    const length = Number(raw.length);
    if (!validLen(length)) return null;
    const answer = typeof raw.answer === "string" ? raw.answer.toLowerCase() : "";
    if (!isWord(answer, length)) return null;
    const starter = isSeat(raw.starter) ? raw.starter : "p1";
    const playersRaw = raw.players && typeof raw.players === "object" ? raw.players : {};
    const startedAt = isoOr(raw.startedAt, nowIso());
    const round = Math.max(1, Math.min(99999, Math.floor(Number(raw.round) || 1)));
    const duel = {
      id: typeof raw.id === "string" && raw.id ? raw.id.slice(0, 80) : newId("r"),
      series: typeof raw.series === "string" && raw.series ? raw.series.slice(0, 80) : newId("s"),
      round: round,
      owner: typeof raw.owner === "string" && raw.owner ? raw.owner.slice(0, 80) : "local",
      length: length,
      answer: answer,
      guesses: cleanGuesses(raw.guesses, length, answer, starter),
      starter: starter,
      players: {
        p1: cleanName(playersRaw.p1, "Player 1"),
        p2: cleanName(playersRaw.p2, "Player 2"),
      },
      closed: raw.closed === true,
      startedAt: startedAt,
      updatedAt: isoOr(raw.updatedAt, startedAt),
    };
    return finishFields(duel);
  }

  function historyEntry(duel) {
    return {
      id: duel.id,
      series: duel.series,
      round: duel.round,
      owner: duel.owner,
      length: duel.length,
      answer: duel.answer,
      guesses: duel.guesses.map(function (g) {
        return { by: g.by, word: g.word };
      }),
      starter: duel.starter,
      won: duel.status === "won",
      winner: duel.winner || null,
      players: { p1: duel.players.p1, p2: duel.players.p2 },
      startedAt: duel.startedAt,
      endedAt: duel.updatedAt,
    };
  }

  function sanitizeHistoryEntry(raw) {
    if (!raw || typeof raw !== "object") return null;
    const d = sanitizeDuel(raw);
    if (!d || d.status === "playing") return null;
    return {
      id: d.id,
      series: d.series,
      round: d.round,
      owner: d.owner,
      length: d.length,
      answer: d.answer,
      guesses: d.guesses,
      starter: d.starter,
      won: d.status === "won",
      winner: d.winner,
      players: d.players,
      startedAt: d.startedAt,
      endedAt: isoOr(raw.endedAt, d.updatedAt),
    };
  }

  function cmpHistory(a, b) {
    const ea = a.endedAt || "";
    const eb = b.endedAt || "";
    if (ea !== eb) return ea < eb ? -1 : 1;
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  }

  function capHistory(list) {
    const sorted = list.slice().sort(cmpHistory);
    return sorted.length > MAX_HISTORY ? sorted.slice(sorted.length - MAX_HISTORY) : sorted;
  }

  function sanitizeHistory(raw) {
    const map = new Map();
    if (Array.isArray(raw)) {
      for (const r of raw) {
        const g = sanitizeHistoryEntry(r);
        if (!g) continue;
        const prev = map.get(g.id);
        if (!prev || cmpHistory(g, prev) > 0) map.set(g.id, g);
      }
    }
    return capHistory(Array.from(map.values()));
  }

  function mergeHistory(a, b) {
    const map = new Map();
    for (const list of [a, b]) {
      if (!Array.isArray(list)) continue;
      for (const r of list) {
        const g = sanitizeHistoryEntry(r);
        if (!g) continue;
        const prev = map.get(g.id);
        if (!prev || cmpHistory(g, prev) > 0) map.set(g.id, g);
      }
    }
    return capHistory(Array.from(map.values()));
  }

  /* ---------- Queries ---------- */

  function turnOf(duel) {
    if (!duel || duel.closed) return null;
    if (resultOf(duel).status !== "playing") return null;
    return expectedBy(duel.starter, duel.guesses.length);
  }

  function score(history, series) {
    const out = { p1: 0, p2: 0, draws: 0, rounds: 0 };
    if (!Array.isArray(history)) return out;
    for (const h of history) {
      if (!h || h.series !== series) continue;
      out.rounds++;
      if (h.winner === "p1") out.p1++;
      else if (h.winner === "p2") out.p2++;
      else out.draws++;
    }
    return out;
  }

  function summaryText(players, sc) {
    if (!sc || !sc.rounds) return "";
    let s = players.p1 + " " + sc.p1 + " — " + sc.p2 + " " + players.p2;
    if (sc.draws) s += " · " + sc.draws + (sc.draws === 1 ? " draw" : " draws");
    return s;
  }

  /* ---------- Transitions ---------- */

  function createRound(opts) {
    const o = opts || {};
    const length = validLen(Number(o.length)) ? Number(o.length) : 4;
    const answer = typeof o.answer === "string" ? o.answer.toLowerCase() : "";
    const t = typeof o.now === "string" ? o.now : nowIso();
    const raw = {
      id: o.id || newId("r"),
      series: o.series || newId("s"),
      round: o.round || 1,
      owner: o.owner || "local",
      length: length,
      answer: answer,
      guesses: [],
      starter: isSeat(o.starter) ? o.starter : "p1",
      players: o.players || null,
      closed: false,
      startedAt: t,
      updatedAt: t,
    };
    return sanitizeDuel(raw);
  }

  function nextRound(prev, answer, opts) {
    const o = opts || {};
    const p = sanitizeDuel(prev);
    if (!p) return null;
    return createRound({
      series: p.series,
      round: p.round + 1,
      owner: p.owner,
      length: p.length,
      answer: answer,
      starter: other(p.starter),
      players: p.players,
      now: o.now || stamp(p.updatedAt),
    });
  }

  function applyGuess(duel, word, by) {
    if (!duel || duel.closed) return { ok: false, error: "closed" };
    const turn = turnOf(duel);
    if (!turn) return { ok: false, error: "finished" };
    if (by && by !== turn) return { ok: false, error: "turn", turn: turn };
    const w = String(word || "").toLowerCase();
    if (!isWord(w, duel.length)) return { ok: false, error: "length" };
    const next = Object.assign({}, duel, {
      guesses: duel.guesses.concat([{ by: turn, word: w }]),
      updatedAt: stamp(duel.updatedAt),
    });
    return { ok: true, duel: finishFields(next) };
  }

  function onRound(duel, fn) {
    return Object.assign({}, duel, {
      guesses: duel.guesses.map(function (g) {
        return { by: g.by, word: g.word };
      }),
      players: { p1: duel.players.p1, p2: duel.players.p2 },
    });
  }

  /* ---------- Merging (commutative + idempotent) ---------- */

  function pickNames(a, b) {
    const an = JSON.stringify(a.players);
    const bn = JSON.stringify(b.players);
    if (an === bn) return a.players;
    // A real name for player 2 is never lost to the default placeholder.
    const aDefault = a.players.p2 === "Player 2";
    const bDefault = b.players.p2 === "Player 2";
    if (aDefault !== bDefault) return aDefault ? b.players : a.players;
    if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a.players : b.players;
    return an >= bn ? a.players : b.players;
  }

  function mergeGuesses(a, b) {
    const n = Math.min(a.length, b.length);
    let prefix = true;
    for (let i = 0; i < n; i++) {
      if (a[i].word !== b[i].word || a[i].by !== b[i].by) {
        prefix = false;
        break;
      }
    }
    if (prefix) return a.length >= b.length ? a : b;
    if (a.length !== b.length) return a.length > b.length ? a : b;
    return JSON.stringify(a) >= JSON.stringify(b) ? a : b;
  }

  function mergeSame(a, b) {
    if (a.answer !== b.answer || a.length !== b.length || a.starter !== b.starter) {
      if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a : b;
      return JSON.stringify(a) >= JSON.stringify(b) ? a : b;
    }
    const merged = onRound(a, null);
    merged.guesses = mergeGuesses(a.guesses, b.guesses);
    merged.players = pickNames(a, b);
    merged.closed = a.closed || b.closed;
    merged.startedAt = a.startedAt < b.startedAt ? a.startedAt : b.startedAt;
    merged.updatedAt = a.updatedAt > b.updatedAt ? a.updatedAt : b.updatedAt;
    return finishFields(merged);
  }

  function pickNewerRound(a, b) {
    if (a.startedAt !== b.startedAt) return a.startedAt > b.startedAt ? a : b;
    if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a : b;
    return cmpStr(a.id, b.id) >= 0 ? a : b;
  }

  function mergeDuel(a, b) {
    const A = sanitizeDuel(a);
    const B = sanitizeDuel(b);
    if (!A) return B;
    if (!B) return A;
    if (A.id === B.id) return mergeSame(A, B);
    if (A.series === B.series && A.round !== B.round) return A.round > B.round ? A : B;
    return pickNewerRound(A, B);
  }

  WW.Duel = {
    MAX_GUESSES: MAX_GUESSES,
    MAX_HISTORY: MAX_HISTORY,
    isSeat: isSeat,
    other: other,
    expectedBy: expectedBy,
    stamp: stamp,
    newId: newId,
    cleanName: cleanName,
    resultOf: resultOf,
    sanitizeDuel: sanitizeDuel,
    historyEntry: historyEntry,
    sanitizeHistoryEntry: sanitizeHistoryEntry,
    sanitizeHistory: sanitizeHistory,
    mergeHistory: mergeHistory,
    cmpHistory: cmpHistory,
    turnOf: turnOf,
    score: score,
    summaryText: summaryText,
    createRound: createRound,
    nextRound: nextRound,
    applyGuess: applyGuess,
    mergeDuel: mergeDuel,
  };
})();
