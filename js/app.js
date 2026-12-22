// Wordwell — app controller: solo and duel flow, input and wiring.
(function () {
  "use strict";

  const WW = window.WW;
  const Store = WW.Store;
  const Game = WW.Game;
  const Duel = WW.Duel;
  const Battle = WW.Battle;
  const Sync = WW.Sync;
  const UI = WW.UI;
  const els = UI.els;

  const THEME_KEY = "wordwell.theme.v1";
  const MODE_KEY = "wordwell.mode.v1";
  const FLAVOR_KEY = "wordwell.duel.flavor.v1";
  const DEVICE_KEY = "wordwell.device.v1";
  const NAME_KEY = "wordwell.name.v1";
  const NAME2_KEY = "wordwell.name2.v1";
  const JOINED_KEY = "wordwell.duel.joined.v1";
  const LOCAL_DUEL_KEY = "wordwell.duel.local.v1";
  const MAX_ROWS = 6;
  const POLL_MS = 4000;

  let state = Store.load();
  let mode = readLS(MODE_KEY, "solo");
  if (mode !== "duel" && mode !== "battle") mode = "solo";
  let flavor = readLS(FLAVOR_KEY, "local") === "online" ? "online" : "local";
  const deviceId = ensureDeviceId();
  let local = loadLocalDuel(); // pass & play duels: { current, history, last }
  let lobbyLen = 0;
  let typed = "";
  let locked = false; // true while a reveal animation plays
  let ready = false; // true once the board is interactive
  let needsRerender = false;
  let statsLen = state.settings.length;
  let lastFocusSync = 0;
  let lastWaitToast = 0;
  let pollTimer = 0;
  let lastConnected = Sync.isConnected();

  /* ---------- Local storage ---------- */

  function readLS(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v === null || v === undefined ? fallback : v;
    } catch (e) {
      return fallback;
    }
  }

  function writeLS(key, value) {
    try {
      if (value === null || value === undefined) localStorage.removeItem(key);
      else localStorage.setItem(key, String(value));
    } catch (e) {
      /* storage unavailable — keep going in memory */
    }
  }

  function ensureDeviceId() {
    let id = readLS(DEVICE_KEY, "");
    if (!id) {
      id = Duel.newId("dev");
      writeLS(DEVICE_KEY, id);
    }
    return id;
  }

  function joinedOnline() {
    return readLS(JOINED_KEY, "") === "1";
  }

  /** Meaning of an answer word, from the offline dictionary in defs.js. */
  function meaningOf(word) {
    const defs = window.WW_DEFS;
    const m = defs && word ? defs[String(word).toLowerCase()] : "";
    return typeof m === "string" ? m : "";
  }

  /* ---------- Pass & play duel storage (local only) ---------- */

  function loadLocalDuel() {
    let raw = null;
    try {
      raw = JSON.parse(readLS(LOCAL_DUEL_KEY, "null"));
    } catch (e) {
      raw = null;
    }
    const out = { current: null, history: [], last: "" };
    if (!raw || typeof raw !== "object") return out;
    const cur = Duel.sanitizeDuel(raw.current);
    out.current = cur;
    out.history = Duel.sanitizeHistory(raw.history);
    if (cur && cur.status !== "playing") {
      const entry = Duel.sanitizeHistoryEntry(Duel.historyEntry(cur));
      if (entry) out.history = Duel.mergeHistory(out.history, [entry]);
    }
    out.last = typeof raw.last === "string" ? raw.last.slice(0, 220) : "";
    return out;
  }

  function saveLocalDuel() {
    writeLS(
      LOCAL_DUEL_KEY,
      JSON.stringify({ current: local.current, history: local.history, last: local.last })
    );
  }

  function setLocalDuel(nd) {
    const prev = local;
    const cur = nd ? Duel.sanitizeDuel(nd) : null;
    let history = Duel.sanitizeHistory(prev.history);
    if (cur && cur.status !== "playing") {
      const entry = Duel.sanitizeHistoryEntry(Duel.historyEntry(cur));
      if (entry) history = Duel.mergeHistory(history, [entry]);
    }
    local = { current: cur, history: history, last: prev.last || "" };
    saveLocalDuel();
  }

  /* ---------- Theme ---------- */

  function readTheme() {
    try {
      return localStorage.getItem(THEME_KEY) || "auto";
    } catch (e) {
      return "auto";
    }
  }

  function applyTheme(pref, persist) {
    const valid = pref === "light" || pref === "dark" || pref === "auto" ? pref : "auto";
    let resolved = valid;
    if (valid === "auto") {
      resolved = window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
    }
    const root = document.documentElement;
    root.dataset.theme = resolved;
    root.dataset.themePref = valid;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", resolved === "light" ? "#f4f5f1" : "#090b0e");
    UI.setThemeSeg(valid);
    if (persist) {
      try {
        localStorage.setItem(THEME_KEY, valid);
      } catch (e) {
        /* ignore */
      }
    }
  }

  /* ---------- Solo rendering ---------- */

  function startNewGame(len, opts) {
    const o = opts || {};
    const t = Store.nowIso();
    const next = Store.sanitize(state);
    next.settings = { length: len, updatedAt: t };
    next.current = Game.newGameFor(len, next);
    next.updatedAt = t;
    state = Store.sanitize(next);
    Store.save(state);
    if (o.sync !== false) Sync.sync(o.reason || "new-game");
  }

  function refreshResult() {
    const g = state.current;
    if (!g) return;
    UI.setNextLabel("Next word");
    if (g.status === "playing") {
      UI.hideResult();
      UI.setKeyboardVisible(true);
      return;
    }
    const s = Store.stats(state.history).byLength[g.length];
    const won = g.status === "won";
    let kicker;
    let meta;
    if (won) {
      kicker = "Solved in " + g.guesses.length + (g.guesses.length === 1 ? " guess" : " guesses");
      meta = "Win rate " + s.winRate + "% · Streak " + s.streak;
    } else {
      kicker = "Out of tries";
      meta = "Win rate " + s.winRate + "% · Best streak " + s.maxStreak;
    }
    UI.showResult({ kicker: kicker, word: g.answer.toUpperCase(), meta: meta, meaning: meaningOf(g.answer), lost: !won });
    UI.setKeyboardVisible(false);
  }

  function renderGame(opts) {
    const o = opts || {};
    const g = state.current;
    if (!g) return;
    typed = "";
    els.duelBar.hidden = true;
    UI.setKeyboardLocked(false);
    UI.setNextLabel("Next word");
    UI.buildBoard(g, { intro: !!o.intro });
    UI.setLengthUI(g.length, { instant: !!o.instantThumb });
    UI.updateKeyboardFromGame(g);
    refreshResult();
  }

  /* ---------- Duel helpers ---------- */

  function seatFor(d) {
    if (!d) return null;
    if (d.owner === deviceId) return "p1";
    if (joinedOnline()) return "p2";
    return null;
  }

  function displayDuel() {
    if (flavor === "online") {
      const d = state.duel;
      if (!d || d.closed) return null;
      return seatFor(d) ? d : null;
    }
    return local.current || null;
  }

  function duelHistory() {
    return flavor === "online" ? state.duelHistory : local.history;
  }

  function opponentJoined(d) {
    return !!d && d.players.p2 !== "Player 2";
  }

  function duelCanPlay() {
    const d = displayDuel();
    if (!d || d.closed) return false;
    const turn = Duel.turnOf(d);
    if (!turn) return false;
    if (flavor === "online") {
      const seat = seatFor(d);
      if (!seat || seat !== turn) return false;
      if (seat === "p1" && !opponentJoined(d)) return false;
    }
    return true;
  }

  function pickDuelAnswer(len) {
    const avoid = Store.recentAnswers(state.history, len, 40);
    const add = function (list) {
      if (!Array.isArray(list)) return;
      for (const h of list) {
        if (h && h.length === len && h.answer) avoid.add(h.answer);
      }
    };
    add(state.duelHistory);
    add(local.history);
    if (state.duel && state.duel.length === len) avoid.add(state.duel.answer);
    if (local.current && local.current.length === len) avoid.add(local.current.answer);
    const cur = state.current;
    if (cur && cur.length === len && cur.answer) avoid.add(cur.answer);
    return Game.pickAnswer(len, avoid);
  }

  function activeSeat(d) {
    if (!d || d.closed) return null;
    if (flavor === "online" && d.status === "playing" && !opponentJoined(d)) return null;
    const t = Duel.turnOf(d);
    if (t) return t;
    return d.status === "won" ? d.winner : null;
  }

  /* ---------- Duel rendering ---------- */

  function updateDuelBar() {
    const d = displayDuel();
    if (!d) return;
    const sc = Duel.score(duelHistory(), d.series);
    const turn = Duel.turnOf(d);
    const seat = flavor === "online" ? seatFor(d) : null;
    let status = "";
    let waiting = false;
    if (flavor === "local") {
      if (turn) status = d.players[turn] + "'s turn";
      else if (d.status === "lost") status = "Out of tries — draw";
      else if (d.winner) status = d.players[d.winner] + " won the round";
      else status = "Duel ended";
    } else if (d.closed) {
      status = "Duel ended";
    } else if (d.status === "playing") {
      if (!opponentJoined(d)) {
        status = "Waiting for Player 2 to join…";
        waiting = true;
      } else if (seat && turn === seat) {
        status = "Your turn — make a guess";
      } else if (seat) {
        status = "Waiting for " + (d.players[turn] || "your opponent") + "…";
        waiting = true;
      } else if (turn) {
        status = d.players[turn] + "'s turn";
      }
    } else if (d.winner) {
      status = d.winner === seat ? "You won the round" : d.players[d.winner] + " won the round";
    } else {
      status = "Out of tries — draw";
    }
    const active = activeSeat(d);
    UI.setDuelBar({
      p1: { name: d.players.p1, score: sc.p1, active: active === "p1", you: seat === "p1" },
      p2: { name: d.players.p2, score: sc.p2, active: active === "p2", you: seat === "p2" },
      status: status,
      round: "Round " + d.round,
      waiting: waiting,
    });
  }

  function refreshDuelResult() {
    const d = displayDuel();
    if (!d) return;
    UI.setNextLabel("Next round");
    if (d.closed) {
      UI.hideResult();
      UI.setKeyboardVisible(false);
      UI.setKeyboardLocked(true);
      return;
    }
    if (d.status === "playing") {
      UI.hideResult();
      UI.setKeyboardVisible(true);
      UI.setKeyboardLocked(!duelCanPlay());
      return;
    }
    const sc = Duel.score(duelHistory(), d.series);
    const seat = flavor === "online" ? seatFor(d) : null;
    let kicker;
    if (d.winner) {
      kicker = seat
        ? d.winner === seat
          ? "You win the round"
          : d.players[d.winner] + " wins the round"
        : d.players[d.winner] + " wins the round";
    } else {
      kicker = "Out of tries — draw";
    }
    const solved = d.winner
      ? "Solved in " + d.guesses.length + (d.guesses.length === 1 ? " guess" : " guesses")
      : "No one found it in 6 guesses";
    const summary = Duel.summaryText(d.players, sc);
    UI.showResult({
      kicker: kicker,
      word: d.answer.toUpperCase(),
      meta: solved + (summary ? " · " + summary : ""),
      meaning: meaningOf(d.answer),
      lost: !d.winner || (!!seat && d.winner !== seat),
    });
    UI.setKeyboardVisible(false);
    UI.setKeyboardLocked(true);
  }

  function renderDuel(opts) {
    const o = opts || {};
    typed = "";
    const d = displayDuel();
    if (!d) {
      UI.setDuelLobby(true);
      UI.hideResult();
      UI.setKeyboardLocked(false);
      if (!Store.validLen(lobbyLen)) lobbyLen = state.settings.length;
      UI.setLengthUI(lobbyLen, { instant: !!o.instantThumb });
      renderLobby();
      refreshDuelDot();
      return;
    }
    UI.setDuelLobby(false);
    lobbyLen = d.length;
    UI.buildBoard(d, { intro: !!o.intro, duel: true });
    UI.setLengthUI(d.length, { instant: !!o.instantThumb });
    UI.updateKeyboardFromGame(d);
    updateDuelBar();
    refreshDuelResult();
    refreshDuelDot();
  }

  function renderLobby() {
    const d = state.duel;
    const connected = Sync.isConnected();
    const joinable = !!(d && !d.closed && !seatFor(d));
    els.duelJoinCard.hidden = !joinable;
    if (joinable) {
      els.duelJoinTitle.textContent = "Join " + d.players.p1 + "'s duel";
      let meta = d.length + "-letter word · Round " + d.round;
      meta += d.guesses.length
        ? " · " + d.guesses.length + (d.guesses.length === 1 ? " guess played" : " guesses played")
        : " · no guesses yet";
      els.duelJoinMeta.textContent = meta;
      if (!els.joinNameInput.value) els.joinNameInput.value = readLS(NAME_KEY, "");
    }
    if (!els.localName1.value) els.localName1.value = readLS(NAME_KEY, "");
    if (!els.localName2.value) els.localName2.value = readLS(NAME2_KEY, "");
    els.onlineCard.classList.toggle("is-offline", !connected);
    els.onlineForm.hidden = !connected;
    els.onlineConnectWrap.hidden = connected;
    if (!els.onlineNameInput.value) els.onlineNameInput.value = readLS(NAME_KEY, "");
    if (connected) {
      const info = Sync.getInfo();
      const repo = info && info.repo ? info.repo.owner + "/" + info.repo.name : "";
      els.onlineMeta.textContent =
        "Connected to " +
        repo +
        ". Start a duel here, then open Wordwell on a second device connected to the same repo and join it.";
    } else {
      els.onlineMeta.textContent =
        "Connect GitHub sync first. Then start a duel here and join from a second device connected to the same repo.";
    }
    const onlineLast = d && d.closed ? Duel.summaryText(d.players, Duel.score(state.duelHistory, d.series)) : "";
    const lastText = flavor === "online" ? onlineLast || local.last || "" : local.last || onlineLast || "";
    els.duelLast.hidden = !lastText;
    els.duelLast.textContent = lastText ? "Last duel: " + lastText : "";
  }

  /** Small accent dot on the Duel tab when an online duel wants attention. */
  function refreshDuelDot() {
    const d = state.duel;
    if (!d || d.closed) {
      UI.setDuelDot(false);
      return;
    }
    const seat = seatFor(d);
    const viewing = mode === "duel" && flavor === "online" && !!seat;
    let show = false;
    if (!viewing) {
      if (!seat) show = true;
      else if (d.status === "playing") {
        show = Duel.turnOf(d) === seat && (seat !== "p1" || opponentJoined(d));
      } else {
        show = true;
      }
    }
    UI.setDuelDot(show);
  }

  /* ---------- Duel transitions ---------- */

  function startLocalDuel(len, namesOpt) {
    const o = namesOpt || {};
    const p1 = Duel.cleanName(o.p1, readLS(NAME_KEY, "") || "Player 1");
    const p2 = Duel.cleanName(o.p2, readLS(NAME2_KEY, "") || "Player 2");
    writeLS(NAME_KEY, p1);
    writeLS(NAME2_KEY, p2);
    const L = Store.validLen(len) ? len : state.settings.length;
    const answer = pickDuelAnswer(L);
    if (!answer) {
      UI.toast("No words available");
      return;
    }
    const d = Duel.createRound({
      length: L,
      answer: answer,
      starter: "p1",
      owner: "local",
      players: { p1: p1, p2: p2 },
      now: Duel.stamp(state.updatedAt, local.current ? local.current.updatedAt : ""),
    });
    if (!d) return;
    local.last = "";
    setLocalDuel(d);
    typed = "";
    lobbyLen = L;
    flavor = "local";
    writeLS(FLAVOR_KEY, flavor);
    renderDuel({ intro: true });
  }

  function startOnlineDuel(len, namesOpt) {
    const o = namesOpt || {};
    const p1 = Duel.cleanName(o.name, readLS(NAME_KEY, "") || "Player 1");
    writeLS(NAME_KEY, p1);
    writeLS(JOINED_KEY, "1");
    flavor = "online";
    writeLS(FLAVOR_KEY, flavor);
    const L = Store.validLen(len) ? len : state.settings.length;
    const answer = pickDuelAnswer(L);
    if (!answer) {
      UI.toast("No words available");
      return;
    }
    const prevDuel = state.duel;
    const now = Duel.stamp(state.updatedAt, prevDuel ? prevDuel.updatedAt : "");
    const d = Duel.createRound({
      length: L,
      answer: answer,
      starter: "p1",
      owner: deviceId,
      players: { p1: p1, p2: "Player 2" },
      now: now,
    });
    if (!d) return;
    const next = Store.sanitize(state);
    next.duel = d;
    next.updatedAt = now;
    state = Store.sanitize(next);
    Store.save(state);
    typed = "";
    lobbyLen = L;
    renderDuel({ intro: true });
    Sync.sync("duel-new");
  }

  function startDuelAt(len) {
    const L = Store.validLen(len) ? len : lobbyLen || state.settings.length;
    lobbyLen = L;
    if (flavor === "online") {
      if (!Sync.isConnected()) {
        openSettings(true);
        return;
      }
      const name = Duel.cleanName(els.onlineNameInput ? els.onlineNameInput.value : "", readLS(NAME_KEY, "") || "Player 1");
      startOnlineDuel(L, { name: name });
      return;
    }
    const p1 = Duel.cleanName(els.localName1 ? els.localName1.value : "", readLS(NAME_KEY, "") || "Player 1");
    const p2 = Duel.cleanName(els.localName2 ? els.localName2.value : "", readLS(NAME2_KEY, "") || "Player 2");
    startLocalDuel(L, { p1: p1, p2: p2 });
  }

  function joinOnlineDuel() {
    if (!ready || locked) return;
    const d = state.duel;
    if (!d || d.closed || seatFor(d)) {
      renderDuel({});
      return;
    }
    if (!Sync.isConnected()) {
      openSettings(true);
      return;
    }
    const raw = els.joinNameInput.value.trim();
    const name = Duel.cleanName(raw, "");
    if (!name) {
      UI.toast("Enter your name to join");
      try {
        els.joinNameInput.focus();
      } catch (e) {
        /* ignore */
      }
      return;
    }
    writeLS(NAME_KEY, name);
    writeLS(JOINED_KEY, "1");
    flavor = "online";
    writeLS(FLAVOR_KEY, flavor);
    lobbyLen = d.length;
    let changed = false;
    if (d.players.p2 !== name) {
      const next = Store.sanitize(state);
      if (next.duel && next.duel.id === d.id) {
        next.duel = Duel.sanitizeDuel(
          Object.assign({}, next.duel, {
            players: { p1: next.duel.players.p1, p2: name },
            updatedAt: Duel.stamp(next.duel.updatedAt),
          })
        );
        next.updatedAt = next.duel.updatedAt;
        state = Store.sanitize(next);
        Store.save(state);
        changed = true;
      }
    }
    typed = "";
    renderDuel({ intro: true });
    if (changed) Sync.sync("duel-join");
  }

  /** A second device that joined before takes its seat in a rematch without re-joining. */
  function claimSeatIfNeeded() {
    const d = state.duel;
    if (!d || d.closed || d.owner === deviceId || !joinedOnline() || d.players.p2 !== "Player 2") return false;
    const name = Duel.cleanName(readLS(NAME_KEY, ""), "");
    if (!name || name === "Player 2") return false;
    const next = Store.sanitize(state);
    if (!next.duel || next.duel.id !== d.id) return false;
    next.duel = Duel.sanitizeDuel(
      Object.assign({}, next.duel, {
        players: { p1: next.duel.players.p1, p2: name },
        updatedAt: Duel.stamp(next.duel.updatedAt),
      })
    );
    next.updatedAt = next.duel.updatedAt;
    state = Store.sanitize(next);
    Store.save(state);
    return true;
  }

  function nextDuelRound() {
    if (!ready || locked) return;
    const d = displayDuel();
    if (!d || d.closed || d.status === "playing") return;
    const answer = pickDuelAnswer(d.length);
    if (!answer) {
      UI.toast("No words available");
      return;
    }
    const nd = Duel.nextRound(d, answer, { now: Duel.stamp(d.updatedAt) });
    if (!nd) return;
    typed = "";
    if (flavor === "online") {
      const next = Store.sanitize(state);
      next.duel = nd;
      next.updatedAt = nd.updatedAt;
      state = Store.sanitize(next);
      Store.save(state);
      renderDuel({ intro: true });
      Sync.sync("duel-next");
    } else {
      setLocalDuel(nd);
      renderDuel({ intro: true });
    }
  }

  function endDuel() {
    if (!ready || locked) return;
    const d = displayDuel();
    if (!d) return;
    if (d.status === "playing" && d.guesses.length > 0) {
      UI.askConfirm(
        {
          title: "End this duel?",
          text:
            "This round will be closed and its progress left behind. " +
            (flavor === "online" ? "Both devices go back to the duel lobby." : "You go back to the duel lobby."),
          ok: "End duel",
        },
        endDuelNow
      );
      return;
    }
    endDuelNow();
  }

  function endDuelNow() {
    const d = displayDuel();
    if (!d) return;
    const summary = Duel.summaryText(d.players, Duel.score(duelHistory(), d.series));
    typed = "";
    if (flavor === "online") {
      const next = Store.sanitize(state);
      if (next.duel && next.duel.id === d.id) {
        const now = Duel.stamp(next.duel.updatedAt);
        next.duel = Duel.sanitizeDuel(Object.assign({}, next.duel, { closed: true, updatedAt: now }));
        next.updatedAt = now;
      }
      state = Store.sanitize(next);
      Store.save(state);
      lobbyLen = d.length;
      renderDuel({});
      Sync.sync("duel-end");
    } else {
      local.last = summary;
      local.current = null;
      saveLocalDuel();
      lobbyLen = d.length;
      renderDuel({});
    }
  }

  /* ---------- Sync hooks ---------- */

  function describeDuelChange(pd, nd, viewing) {
    if (!nd) return "";
    const seat = seatFor(nd);
    if (!pd) {
      if (nd.closed) return "";
      if (seat === "p1") return "";
      return nd.players.p1 + (viewing ? " started a duel" : " started a duel — open Duel to join");
    }
    if (pd.id !== nd.id) {
      if (nd.closed || seat === "p1") return "";
      if (pd.series === nd.series && nd.round > pd.round) {
        return viewing ? "" : "Round " + nd.round + " started — " + nd.length + " letters";
      }
      return nd.players.p1 + (viewing ? " started a new duel" : " started a new duel — open Duel");
    }
    if (!pd.closed && nd.closed) return "Duel ended";
    if (pd.players.p2 === "Player 2" && nd.players.p2 !== "Player 2") return nd.players.p2 + " joined the duel";
    const pg = pd.guesses.length;
    const ng = nd.guesses.length;
    const last = ng ? nd.guesses[ng - 1] : null;
    const mine = !!(seat && last && last.by === seat);
    if (ng > pg && !mine && nd.status !== "playing" && !viewing) {
      return nd.winner ? nd.players[nd.winner] + " won the round" : "Out of tries — draw";
    }
    return "";
  }

  function sameDuelShown(a, b) {
    if (!a && !b) return true;
    if (!a || !b) return false;
    return (
      a.id === b.id &&
      a.round === b.round &&
      a.series === b.series &&
      a.closed === b.closed &&
      a.status === b.status &&
      a.winner === b.winner &&
      a.answer === b.answer &&
      a.length === b.length &&
      a.players.p1 === b.players.p1 &&
      a.players.p2 === b.players.p2 &&
      JSON.stringify(a.guesses) === JSON.stringify(b.guesses)
    );
  }

  function lobbySig(s) {
    const d = (s || state).duel;
    if (!d || d.closed) return "";
    return [d.id, d.round, d.players.p1, d.players.p2, d.length, d.guesses.length, d.status].join("|");
  }

  function applySyncedState(next, meta) {
    const prev = state;
    const reason = meta && meta.reason;
    const quiet = reason === "open" || reason === "connect";
    const beforeShown = displayDuel();
    const beforeLobby = lobbySig(prev);
    state = Store.sanitize(next);
    Store.save(state);
    const claimed = claimSeatIfNeeded();
    if (claimed) Sync.sync("duel-join");
    if (!ready) return;

    const viewingOnline = mode === "duel" && flavor === "online";
    let msg = "";
    if (!quiet) msg = describeDuelChange(prev.duel, state.duel, viewingOnline);

    const a = prev.current;
    const b = state.current;
    const soloChanged =
      !a !== !b ||
      (a && b && (a.id !== b.id || a.guesses.length !== b.guesses.length || a.status !== b.status || a.answer !== b.answer));

    if (mode === "solo") {
      if (soloChanged) {
        if (locked) {
          needsRerender = true;
        } else {
          renderGame({ intro: false });
          if (!quiet && !msg) msg = "Synced changes from another device";
        }
      } else if (b && b.status !== "playing") {
        refreshResult();
      }
    } else if (mode === "duel" && flavor === "online") {
      const afterShown = displayDuel();
      const afterLobby = lobbySig(state);
      const changed = !sameDuelShown(beforeShown, afterShown) || beforeLobby !== afterLobby;
      if (!beforeLobby && afterLobby) lobbyLen = state.duel.length;
      if (changed) {
        if (locked) needsRerender = true;
        else renderDuel({ intro: false });
      } else if (afterShown && !locked) {
        updateDuelBar();
        if (afterShown.status !== "playing") refreshDuelResult();
      }
    }
    refreshDuelDot();
    if (msg) UI.toast(msg);
  }

  function onSyncStatus(info) {
    UI.renderSync(info);
    const connected = !!info.connected;
    if (connected !== lastConnected) {
      lastConnected = connected;
      if (ready && mode === "duel" && flavor === "online" && !displayDuel()) renderLobby();
    }
  }

  /* ---------- Mode + flavor ---------- */

  function renderMode(opts) {
    const o = opts || {};
    if (mode === "solo") {
      UI.setBattlePanel(false);
      UI.setDuelLobby(false);
      els.duelBar.hidden = true;
      renderGame({ intro: !!o.intro });
    } else if (mode === "battle") {
      typed = "";
      UI.setDuelLobby(false);
      els.duelBar.hidden = true;
      Battle.open();
    } else {
      UI.setBattlePanel(false);
      renderDuel(o);
    }
    refreshDuelDot();
  }

  function applyMode() {
    if (mode !== "battle") Battle.exit();
    writeLS(MODE_KEY, mode);
    UI.setModeUI(mode);
    renderMode({ intro: false });
  }

  function setFlavor(next, opts) {
    const f = next === "online" ? "online" : "local";
    flavor = f;
    writeLS(FLAVOR_KEY, flavor);
    if (mode === "duel") renderDuel(opts || {});
    refreshDuelDot();
  }

  function setMode(nextMode) {
    if (!ready || locked) return;
    const m = nextMode === "duel" ? "duel" : nextMode === "battle" ? "battle" : "solo";
    if (m === "duel" && mode === "duel" && flavor === "local" && state.duel && !state.duel.closed) {
      // Tapping Duel again while viewing a pass & play game jumps to the online duel.
      UI.setModeUI("duel");
      setFlavor("online", { intro: false });
      return;
    }
    if (m === mode) {
      UI.setModeUI(mode);
      return;
    }
    if (mode === "battle" && Battle.isActive()) {
      const host = Battle.isHost();
      UI.askConfirm(
        {
          title: host ? "Close the room?" : "Leave the battle?",
          text: host
            ? "Leaving Battle closes your room for everyone in it."
            : "Leaving Battle takes you out of the room. You can rejoin with the code if the host is still running it.",
          ok: host ? "Close room" : "Leave battle",
        },
        function () {
          if (!ready || locked || mode !== "battle") return;
          mode = m;
          applyMode();
        }
      );
      return;
    }
    mode = m;
    applyMode();
  }

  /* ---------- Input ---------- */

  function handleLetter(ch) {
    if (!ready || locked) return;
    if (mode === "battle") {
      Battle.handleLetter(ch);
      return;
    }
    if (mode === "duel") {
      const d = displayDuel();
      if (!d || !duelCanPlay()) return;
      if (typed.length >= d.length) {
        UI.nudgeRow(d.guesses.length);
        return;
      }
      typed += ch;
      UI.setTyped(d.guesses.length, typed, true);
      return;
    }
    const g = state.current;
    if (!g || g.status !== "playing") return;
    if (typed.length >= g.length) {
      UI.nudgeRow(g.guesses.length);
      return;
    }
    typed += ch;
    UI.setTyped(g.guesses.length, typed, true);
  }

  function handleBackspace() {
    if (!ready || locked) return;
    if (mode === "battle") {
      Battle.handleBackspace();
      return;
    }
    if (mode === "duel" && !duelCanPlay()) return;
    const g = mode === "duel" ? displayDuel() : state.current;
    if (!g || g.status !== "playing" || !typed) return;
    typed = typed.slice(0, -1);
    UI.setTyped(g.guesses.length, typed, false);
  }

  function applyFinishedGuess(next, g, won, lost, t) {
    g.guesses.push(typed);
    if (won) g.status = "won";
    else if (lost) g.status = "lost";
    g.updatedAt = t;
    next.updatedAt = t;
    if (g.status !== "playing") {
      const entry = Game.historyEntry(g);
      const idx = next.history.findIndex(function (x) {
        return x.id === entry.id;
      });
      if (idx >= 0) next.history[idx] = entry;
      else next.history.push(entry);
    }
  }

  async function submitSolo() {
    if (!ready || locked) return;
    const g0 = state.current;
    if (!g0) return;
    UI.setNextLabel("Next word");
    if (g0.status !== "playing") {
      nextWord();
      return;
    }
    const row = g0.guesses.length;
    if (typed.length < g0.length) {
      UI.toast("Not enough letters");
      UI.shakeRow(row);
      return;
    }
    const guess = typed;
    if (!Game.isValid(g0.length, guess)) {
      UI.toast("Not in word list");
      UI.shakeRow(row);
      return;
    }

    const marks = Game.score(g0.answer, guess);
    const won = guess === g0.answer;
    const lost = !won && g0.guesses.length + 1 >= MAX_ROWS;
    locked = true;

    // Commit to local state immediately, then animate the reveal.
    const t = Store.nowIso();
    const next = Store.sanitize(state);
    applyFinishedGuess(next, next.current, won, lost, t);
    state = Store.sanitize(next);
    Store.save(state);
    typed = "";
    const cur = state.current;

    await UI.revealRow(row, marks, {});
    UI.updateKeyboardFromGame(cur);

    if (won) {
      UI.winBounce(row);
      UI.confetti(UI.rowEls[row]);
    }
    if (cur.status !== "playing") {
      UI.setKeyboardVisible(false);
      if (!UI.reducedMotion()) await UI.wait(won ? 360 : 220);
    }

    locked = false;
    refreshResult();

    // Sync after every entry (guess or finished game).
    Sync.sync(cur.status === "playing" ? "guess" : "finish");

    if (needsRerender) {
      needsRerender = false;
      renderGame({ intro: false });
    }
  }

  async function submitDuel() {
    if (!ready || locked) return;
    const d0 = displayDuel();
    if (!d0 || d0.closed || d0.status !== "playing") return;
    if (!duelCanPlay()) return;
    const row = d0.guesses.length;
    if (typed.length < d0.length) {
      UI.toast("Not enough letters");
      UI.shakeRow(row);
      return;
    }
    const guess = typed;
    if (!Game.isValid(d0.length, guess)) {
      UI.toast("Not in word list");
      UI.shakeRow(row);
      return;
    }

    const marks = Game.score(d0.answer, guess);
    const won = guess === d0.answer;
    const bySeat = Duel.turnOf(d0);
    locked = true;

    let cur = null;
    if (flavor === "online") {
      const seat = seatFor(d0);
      const next = Store.sanitize(state);
      const r = next.duel && next.duel.id === d0.id ? Duel.applyGuess(next.duel, guess, seat) : { ok: false };
      if (!r.ok) {
        locked = false;
        renderDuel({});
        return;
      }
      next.duel = r.duel;
      next.updatedAt = r.duel.updatedAt;
      state = Store.sanitize(next);
      Store.save(state);
      cur = state.duel;
    } else {
      const r = Duel.applyGuess(local.current, guess, Duel.turnOf(local.current));
      if (!r.ok) {
        locked = false;
        renderDuel({});
        return;
      }
      setLocalDuel(r.duel);
      cur = local.current;
    }
    typed = "";
    if (bySeat && UI.rowEls[row]) UI.rowEls[row].dataset.by = bySeat;

    // Commit to local state immediately, then animate the reveal.
    await UI.revealRow(row, marks, {});
    UI.updateKeyboardFromGame(cur);

    if (won) {
      UI.winBounce(row);
      UI.confetti(UI.rowEls[row]);
    }
    const finished = cur.status !== "playing";
    if (finished) {
      UI.setKeyboardVisible(false);
      if (!UI.reducedMotion()) await UI.wait(won ? 360 : 220);
    }

    locked = false;
    if (flavor === "online") {
      if (needsRerender) {
        needsRerender = false;
        renderDuel({ intro: false });
      } else {
        updateDuelBar();
        refreshDuelResult();
      }
      Sync.sync(finished ? "duel-finish" : "duel-guess");
    } else {
      updateDuelBar();
      refreshDuelResult();
    }
  }

  function handleSubmit() {
    if (!ready || locked) return;
    if (mode === "battle") Battle.handleSubmit();
    else if (mode === "duel") submitDuel();
    else submitSolo();
  }

  function nextWord() {
    if (!ready || locked) return;
    const len = state.settings.length;
    startNewGame(len, { sync: true, reason: "new-game" });
    renderGame({ intro: true });
  }

  function onNext() {
    if (!ready || locked) return;
    if (mode === "battle") return;
    if (mode === "duel") {
      const d = displayDuel();
      if (!d || d.closed || d.status === "playing") return;
      nextDuelRound();
      return;
    }
    if (state.current) nextWord();
  }

  function onLengthClick(len) {
    if (!Store.validLen(len) || !ready || locked) return;
    if (mode === "battle") {
      Battle.onLength(len);
      return;
    }
    if (mode === "duel") {
      const d = displayDuel();
      if (!d) {
        lobbyLen = len;
        UI.setLengthUI(len);
        return;
      }
      if (d.length === len) {
        UI.setLengthUI(d.length);
        return;
      }
      const apply = function () {
        startDuelAt(len);
      };
      const sc = Duel.score(duelHistory(), d.series);
      if (!(d.guesses.length > 0 || sc.rounds > 0)) {
        apply();
        return;
      }
      UI.setLengthUI(d.length);
      const text =
        flavor === "online"
          ? "Switching to " +
            len +
            "-letter words starts a new online duel for both players. This " +
            d.length +
            "-letter duel ends and its progress is left behind."
          : "Switching to " +
            len +
            "-letter words starts a new duel. This " +
            d.length +
            "-letter duel ends and its progress is left behind.";
      UI.askConfirm({ title: "Switch to " + len + "-letter words?", text: text, ok: "New duel" }, apply);
      return;
    }

    const g = state.current;
    if (!g) return;
    if (g.length === len) {
      UI.setLengthUI(g.length);
      return;
    }
    const applySolo = function () {
      startNewGame(len, { sync: true, reason: "new-game" });
      renderGame({ intro: true });
    };
    if (g.status !== "playing" || g.guesses.length === 0) {
      applySolo();
      return;
    }
    UI.setLengthUI(g.length);
    UI.askConfirm(
      {
        title: "Switch to " + len + "-letter words?",
        text: "Your " + g.length + "-letter game is still in progress. A new game will start and this unfinished round will be left behind.",
        ok: "New game",
      },
      applySolo
    );
  }

  function canPlayKeys() {
    if (mode === "duel") return duelCanPlay();
    if (mode === "battle") return Battle.canType();
    return true;
  }

  function handleVirtualKey(key) {
    if (!canPlayKeys()) return;
    if (key === "ENTER") {
      UI.flashKey("ENTER");
      handleSubmit();
    } else if (key === "BACK") {
      UI.flashKey("BACK");
      handleBackspace();
    } else if (/^[a-z]$/.test(key)) {
      UI.flashKey(key);
      handleLetter(key);
    }
  }

  function onKeyDown(ev) {
    if (ev.defaultPrevented || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (UI.isModalOpen()) return;
    const t = ev.target;
    const tag = t && t.tagName ? t.tagName.toLowerCase() : "";
    if (tag === "input" || tag === "textarea" || tag === "select" || (t && t.isContentEditable)) return;

    const playable = canPlayKeys();

    if (ev.key === "Enter") {
      ev.preventDefault();
      if (!playable) return;
      UI.flashKey("ENTER");
      handleSubmit();
    } else if (ev.key === "Backspace") {
      ev.preventDefault();
      if (!playable) return;
      UI.flashKey("BACK");
      handleBackspace();
    } else if (/^[a-zA-Z]$/.test(ev.key)) {
      const ch = ev.key.toLowerCase();
      ev.preventDefault();
      if (!playable) return;
      UI.flashKey(ch);
      handleLetter(ch);
    }
  }

  /* ---------- Share ---------- */

  function shareText(g) {
    const emoji = { 0: "⬛", 1: "🟨", 2: "🟩" };
    const lines = g.guesses.map(function (guess) {
      return Game.score(g.answer, guess)
        .map(function (m) {
          return emoji[m];
        })
        .join("");
    });
    const score = g.status === "won" ? g.guesses.length + "/6" : "X/6";
    return "Wordwell · " + g.length + " letters · " + score + "\n" + lines.join("\n");
  }

  function shareDuelText(d) {
    const emoji = { 0: "⬛", 1: "🟨", 2: "🟩" };
    const initial = function (seat) {
      const n = (d.players && d.players[seat]) || "?";
      return n.trim().charAt(0).toUpperCase() || "?";
    };
    const lines = ["Wordwell Duel · " + d.length + " letters · Round " + d.round];
    for (const g of d.guesses) {
      const marks = Game.score(d.answer, g.word)
        .map(function (m) {
          return emoji[m];
        })
        .join("");
      lines.push(initial(g.by) + " " + marks);
    }
    if (d.status !== "playing") {
      if (d.winner) {
        lines.push(d.players[d.winner] + " won in " + d.guesses.length + (d.guesses.length === 1 ? " guess" : " guesses"));
      } else {
        lines.push("Out of tries — draw");
      }
    }
    const score = Duel.summaryText(d.players, Duel.score(duelHistory(), d.series));
    if (score) lines.push(score);
    return lines.join("\n");
  }

  async function onShare() {
    if (mode === "battle") return;
    let text = "";
    if (mode === "duel") {
      const d = displayDuel();
      if (!d || d.status === "playing") return;
      text = shareDuelText(d);
    } else {
      const g = state.current;
      if (!g) return;
      text = shareText(g);
    }
    let ok = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch (e) {
      ok = false;
    }
    if (!ok) {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand("copy");
        ta.remove();
      } catch (e) {
        ok = false;
      }
    }
    UI.toast(ok ? "Result copied to clipboard" : "Couldn't copy the result");
  }

  /* ---------- Duel lobby actions ---------- */

  function onStartLocal() {
    if (!ready || locked) return;
    flavor = "local";
    writeLS(FLAVOR_KEY, flavor);
    if (local.current) {
      // Resume a pass & play duel that was left while playing online.
      lobbyLen = local.current.length;
      renderDuel({ intro: false });
      UI.toast("Resumed your pass & play duel");
      return;
    }
    const p1 = Duel.cleanName(els.localName1.value, readLS(NAME_KEY, "") || "Player 1");
    const p2 = Duel.cleanName(els.localName2.value, readLS(NAME2_KEY, "") || "Player 2");
    startLocalDuel(lobbyLen, { p1: p1, p2: p2 });
  }

  function onStartOnline() {
    if (!ready || locked) return;
    if (!Sync.isConnected()) {
      openSettings(true);
      return;
    }
    flavor = "online";
    writeLS(FLAVOR_KEY, flavor);
    const name = Duel.cleanName(els.onlineNameInput.value, readLS(NAME_KEY, "") || "Player 1");
    startOnlineDuel(lobbyLen, { name: name });
  }

  function onNewOnlineInstead() {
    if (!ready || locked) return;
    if (!Sync.isConnected()) {
      openSettings(true);
      return;
    }
    flavor = "online";
    writeLS(FLAVOR_KEY, flavor);
    if (state.duel && Store.validLen(state.duel.length)) lobbyLen = state.duel.length;
    const name = Duel.cleanName(els.joinNameInput.value, readLS(NAME_KEY, "") || "Player 1");
    startOnlineDuel(lobbyLen, { name: name });
  }

  /* ---------- Modals: stats, history, settings ---------- */

  function renderStatsNow(instant) {
    UI.renderStats(Store.stats(state.history), statsLen, {
      latestWinRow: Store.latestWinGuessRow(state.history, statsLen),
    });
    if (instant) UI.setStatsSeg(statsLen, true);
  }

  function openStats() {
    const g = state.current;
    statsLen = g ? g.length : state.settings.length;
    UI.openModal("sheetStats");
    renderStatsNow(true);
  }

  function openHistory() {
    UI.renderHistory(state.history);
    UI.openModal("sheetHistory");
  }

  function openSettings(focusSync) {
    UI.clearConnectError();
    const info = Sync.getInfo();
    UI.renderSync(info);
    if (!info.connected) {
      if (!els.repoInput.value) els.repoInput.value = info.repo.owner + "/" + info.repo.name;
      els.tokenInput.value = "";
    }
    UI.openModal("sheetSettings");
    if (focusSync) {
      setTimeout(function () {
        try {
          if (Sync.isConnected()) els.btnSyncNow.focus({ preventScroll: true });
          else els.repoInput.focus({ preventScroll: true });
        } catch (e) {
          /* ignore */
        }
      }, 120);
    }
  }

  async function handleConnect(ev) {
    ev.preventDefault();
    const repoStr = els.repoInput.value.trim();
    const token = els.tokenInput.value.trim();
    if (!repoStr) {
      UI.showConnectError("Enter the repository as owner/name, for example Aarson13/wordwell-data.");
      els.repoInput.focus();
      return;
    }
    if (!token) {
      UI.showConnectError("Paste a GitHub access token to connect.");
      els.tokenInput.focus();
      return;
    }
    UI.setConnectBusy(true);
    try {
      const info = await Sync.connect({ repo: repoStr, token: token });
      els.tokenInput.value = "";
      UI.clearConnectError();
      if (info.status === "synced") UI.toast("Connected — synced with GitHub");
      else UI.toast("Connected, but the first sync failed");
    } catch (e) {
      UI.showConnectError(e && e.message ? e.message : "Could not connect. Check the repository and token.");
      try {
        els.tokenInput.focus();
      } catch (err) {
        /* ignore */
      }
    } finally {
      UI.setConnectBusy(false);
    }
  }

  async function handleDisconnect() {
    const info = await Sync.disconnect();
    UI.clearConnectError();
    UI.renderSync(info);
    els.repoInput.value = info.repo.owner + "/" + info.repo.name;
    els.tokenInput.value = "";
    UI.toast("Disconnected — this device is local only now");
  }

  function exportBackup() {
    const blob = new Blob([Store.exportJSON(state)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const d = new Date();
    const pad = function (n) {
      return String(n).padStart(2, "0");
    };
    const name = "wordwell-backup-" + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + ".json";
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      a.remove();
      URL.revokeObjectURL(url);
    }, 800);
    UI.toast("Backup downloaded");
  }

  /* ---------- Wiring ---------- */

  function bind() {
    els.btnStats.addEventListener("click", openStats);
    els.btnHistory.addEventListener("click", openHistory);
    els.btnSettings.addEventListener("click", function () {
      openSettings(false);
    });
    els.syncChip.addEventListener("click", function () {
      openSettings(true);
    });

    els.modeSeg.addEventListener("click", function (ev) {
      const btn = ev.target.closest ? ev.target.closest(".seg-btn[data-mode]") : null;
      if (!btn) return;
      setMode(btn.dataset.mode);
    });

    els.lengthSeg.addEventListener("click", function (ev) {
      const btn = ev.target.closest ? ev.target.closest(".seg-btn[data-len]") : null;
      if (!btn) return;
      onLengthClick(Number(btn.dataset.len));
    });

    // Duel lobby
    els.btnStartLocal.addEventListener("click", onStartLocal);
    els.btnStartOnline.addEventListener("click", onStartOnline);
    els.btnNewOnlineInstead.addEventListener("click", onNewOnlineInstead);
    els.btnJoinOnline.addEventListener("click", joinOnlineDuel);
    els.btnOnlineSettings.addEventListener("click", function () {
      openSettings(true);
    });
    els.btnDuelEnd.addEventListener("click", endDuel);
    els.joinNameInput.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") {
        ev.preventDefault();
        joinOnlineDuel();
      }
    });
    els.localName1.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") {
        ev.preventDefault();
        onStartLocal();
      }
    });
    els.localName2.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") {
        ev.preventDefault();
        onStartLocal();
      }
    });
    els.onlineNameInput.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") {
        ev.preventDefault();
        onStartOnline();
      }
    });

    els.statsSeg.addEventListener("click", function (ev) {
      const btn = ev.target.closest ? ev.target.closest(".seg-btn[data-len]") : null;
      if (!btn) return;
      const len = Number(btn.dataset.len);
      if (!Store.validLen(len) || len === statsLen) return;
      statsLen = len;
      UI.setStatsSeg(len, false);
      renderStatsNow(false);
    });

    els.themeSeg.addEventListener("click", function (ev) {
      const btn = ev.target.closest ? ev.target.closest(".seg-btn[data-theme]") : null;
      if (!btn) return;
      applyTheme(btn.dataset.theme, true);
    });

    els.btnNext.addEventListener("click", onNext);
    els.btnShare.addEventListener("click", onShare);
    els.btnExport.addEventListener("click", exportBackup);

    els.syncForm.addEventListener("submit", handleConnect);
    els.btnDisconnect.addEventListener("click", handleDisconnect);
    els.btnSyncNow.addEventListener("click", function () {
      Sync.sync("manual");
    });
    els.tokenInput.addEventListener("input", function () {
      if (!els.syncError.hidden) UI.clearConnectError();
    });

    window.addEventListener("keydown", onKeyDown);

    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState !== "visible" || !ready || !Sync.isConnected()) return;
      const now = Date.now();
      if (now - lastFocusSync > 20000) {
        lastFocusSync = now;
        Sync.sync("focus");
      }
    });

    try {
      const mq = window.matchMedia("(prefers-color-scheme: light)");
      const onChange = function () {
        if (readTheme() === "auto") applyTheme("auto", false);
      };
      if (mq.addEventListener) mq.addEventListener("change", onChange);
      else if (mq.addListener) mq.addListener(onChange);
    } catch (e) {
      /* ignore */
    }
  }

  /* ---------- Duel polling ---------- */

  function pollTick() {
    if (!ready || !Sync.isConnected() || Sync.isBusy()) return;
    if (document.visibilityState && document.visibilityState === "hidden") return;
    let want = mode === "duel" && flavor === "online";
    if (!want) {
      const d = state.duel;
      want = !!(d && !d.closed && seatFor(d));
    }
    if (want) Sync.sync("duel-poll", { quiet: true });
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(pollTick, POLL_MS);
  }

  /* ---------- Boot ---------- */

  async function boot() {
    UI.init({ onVirtualKey: handleVirtualKey });
    Battle.init();
    Sync.init({
      getState: function () {
        return state;
      },
      setState: applySyncedState,
      onStatus: onSyncStatus,
    });
    bind();
    applyTheme(readTheme(), false);
    UI.setModeUI(mode);
    lobbyLen = (local.current && local.current.length) || (state.duel && state.duel.length) || state.settings.length;

    const connected = Sync.isConnected();
    if (!state.current) {
      if (connected) {
        // Connected with no local solo game: pull first so in-progress games from another device are resumed.
        if (mode === "duel") {
          renderDuel({ intro: false, instantThumb: true });
        } else if (mode === "battle") {
          UI.setDuelLobby(false);
          els.duelBar.hidden = true;
          Battle.open();
        } else {
          UI.buildBoard(null, { length: state.settings.length });
          UI.setLengthUI(state.settings.length, { instant: true });
          UI.updateKeyboardFromGame(null);
          UI.hideResult();
          UI.setKeyboardVisible(true);
        }
        refreshDuelDot();
        await Sync.sync("open");
        if (!state.current) startNewGame(state.settings.length, { sync: false });
        ready = true;
        if (mode === "duel") renderDuel({ intro: true, instantThumb: true });
        else if (mode === "battle") Battle.open();
        else renderGame({ intro: true, instantThumb: true });
        startPolling();
        return;
      }
      if (!state.current) startNewGame(state.settings.length, { sync: false });
      ready = true;
      if (mode === "duel") renderDuel({ intro: true, instantThumb: true });
      else if (mode === "battle") renderMode({ intro: false, instantThumb: true });
      else renderGame({ intro: true, instantThumb: true });
      startPolling();
      return;
    }

    ready = true;
    renderMode({ intro: true, instantThumb: true });
    Sync.sync("open");
    startPolling();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
