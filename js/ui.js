// Wordwell — DOM rendering, animation and UI helpers.
(function () {
  "use strict";

  const WW = (window.WW = window.WW || {});
  const $ = function (id) {
    return document.getElementById(id);
  };
  const SVG_CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7"/></svg>';
  const SVG_CROSS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>';

  const els = {};
  const rowEls = [];
  let handlers = {};
  let introTimer = null;
  let toastTimer = null;
  let confettiRaf = 0;
  let confettiLast = 0;
  let modalId = null;
  let modalLastFocus = null;
  let modalTimer = null;
  let confirmCb = null;
  let syncInfo = null;

  function reducedMotion() {
    try {
      return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch (e) {
      return false;
    }
  }

  function wait(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  /* ---------- Init ---------- */

  function init(h) {
    handlers = h || {};
    [
      "app", "syncChip", "syncLabel", "btnStats", "btnHistory", "btnSettings",
      "lengthSeg", "lengthThumb", "board", "tray", "keyboard", "result", "resultKicker", "resultWord",
      "resultMeta", "resultMeaning", "battleScreen", "battleBar", "btnShare", "btnNext", "btnNextLabel", "toast", "confetti", "modalLayer", "scrim",
      "stage", "modeSeg", "duelDot", "duelBar", "duelP1", "duelP2", "duelStatusText", "duelRound",
      "btnDuelEnd", "duelLobby", "duelJoinCard", "duelJoinTitle", "duelJoinMeta", "joinNameInput",
      "btnJoinOnline", "btnNewOnlineInstead", "localName1", "localName2", "btnStartLocal",
      "onlineCard", "onlineMeta", "onlineForm", "onlineConnectWrap", "onlineNameInput",
      "btnStartOnline", "btnOnlineSettings", "duelLast", "boardArea",
      "sheetStats", "statsSeg", "statsThumb", "statPlayed", "statWin", "statStreak", "statMax",
      "statAvg", "statDist", "statNote", "sheetHistory", "historySummary", "historyList",
      "sheetSettings", "syncGroup", "settingsSyncPill", "settingsSyncText", "syncConnected",
      "connectedRepo", "connectedMeta", "btnSyncNow", "connectedError", "btnDisconnect",
      "syncForm", "repoInput", "tokenInput", "syncError", "btnConnect", "themeSeg", "btnExport",
      "aboutVersion", "sheetConfirm", "confirmTitle", "confirmText", "confirmOk",
    ].forEach(function (id) {
      els[id] = $(id);
    });

    buildKeyboard();
    bindModal();
    bindCanvas();

    const conf = window.WW_CONFIG || {};
    if (els.aboutVersion && conf.version) els.aboutVersion.textContent = "v" + conf.version;
    if (conf.repo && conf.repo.owner && conf.repo.name) {
      els.repoInput.value = conf.repo.owner + "/" + conf.repo.name;
    }
    els.tray.style.setProperty("--len", "4");

    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(function () {
        moveThumb(els.modeSeg, true);
        moveThumb(els.lengthSeg, true);
        if (modalId) {
          const sheet = $(modalId);
          if (sheet) sheet.querySelectorAll(".seg").forEach(function (s) { moveThumb(s, true); });
        }
      }).catch(function () {});
    }
    window.addEventListener("resize", function () {
      moveThumb(els.modeSeg, true);
      moveThumb(els.lengthSeg, true);
      els.modalLayer.querySelectorAll(".sheet:not([hidden]) .seg").forEach(function (s) { moveThumb(s, true); });
    });
  }

  /* ---------- Keyboard ---------- */

  function buildKeyboard() {
    const rows = [
      ["q", "w", "e", "r", "t", "y", "u", "i", "o", "p"],
      ["a", "s", "d", "f", "g", "h", "j", "k", "l"],
      ["ENTER", "z", "x", "c", "v", "b", "n", "m", "BACK"],
    ];
    const frag = document.createDocumentFragment();
    rows.forEach(function (row, rowIndex) {
      const el = document.createElement("div");
      el.className = "krow";
      if (rowIndex === 1) {
        const sp = document.createElement("span");
        sp.className = "key-spacer";
        el.appendChild(sp);
      }
      row.forEach(function (key) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.dataset.key = key;
        if (key === "ENTER") {
          btn.className = "key key-wide";
          btn.textContent = "Enter";
          btn.setAttribute("aria-label", "Submit guess");
        } else if (key === "BACK") {
          btn.className = "key key-wide";
          btn.setAttribute("aria-label", "Delete letter");
          btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 5.5h10a2.5 2.5 0 0 1 2.5 2.5v8a2.5 2.5 0 0 1-2.5 2.5H9L3.2 12 9 5.5Z"/><path d="m11.5 9.5 5 5M16.5 9.5l-5 5"/></svg>';
        } else {
          btn.className = "key";
          btn.textContent = key;
          btn.setAttribute("aria-label", key.toUpperCase());
        }
        el.appendChild(btn);
      });
      if (rowIndex === 1) {
        const sp = document.createElement("span");
        sp.className = "key-spacer";
        el.appendChild(sp);
      }
      frag.appendChild(el);
    });
    els.keyboard.textContent = "";
    els.keyboard.appendChild(frag);
    els.keyboard.addEventListener("click", function (ev) {
      const btn = ev.target.closest ? ev.target.closest(".key") : null;
      if (!btn) return;
      if (handlers.onVirtualKey) handlers.onVirtualKey(btn.dataset.key);
    });
  }

  function flashKey(key) {
    if (!key) return;
    const btn = els.keyboard.querySelector('.key[data-key="' + key + '"]');
    if (!btn) return;
    btn.classList.add("pressed");
    setTimeout(function () {
      btn.classList.remove("pressed");
    }, 110);
  }

  function updateKeyboardFromGame(game) {
    const best = {};
    if (game && game.guesses) {
      for (const raw of game.guesses) {
        const guess = typeof raw === "string" ? raw : raw && raw.word;
        if (!guess) continue;
        const marks =
          raw && typeof raw === "object" && Array.isArray(raw.marks)
            ? raw.marks
            : WW.Game.score(game.answer, guess);
        for (let i = 0; i < guess.length; i++) {
          const ch = guess[i];
          const m = marks[i];
          if (!(ch in best) || m > best[ch]) best[ch] = m;
        }
      }
    }
    els.keyboard.querySelectorAll(".key[data-key]").forEach(function (btn) {
      const k = btn.dataset.key;
      if (k.length === 1 && k in best) btn.dataset.state = String(best[k]);
      else btn.removeAttribute("data-state");
    });
  }

  function setKeyboardVisible(visible) {
    els.keyboard.classList.toggle("is-hidden", !visible);
  }

  /* ---------- Board ---------- */

  function buildBoard(game, opts) {
    const o = opts || {};
    const len = game ? game.length : o.length || 4;
    els.board.dataset.len = String(len);
    els.board.style.setProperty("--len", String(len));
    els.board.classList.remove("intro");
    els.board.classList.toggle("duel", !!o.duel);
    els.board.classList.toggle("battle", !!o.battle);
    clearTimeout(introTimer);
    rowEls.length = 0;

    const frag = document.createDocumentFragment();
    let k = 0;
    for (let r = 0; r < 6; r++) {
      const row = document.createElement("div");
      row.className = "row";
      row.dataset.row = String(r);
      const rawGuess = game && game.guesses ? game.guesses[r] : null;
      const guess = rawGuess && typeof rawGuess === "object" ? rawGuess.word : rawGuess;
      if (rawGuess && typeof rawGuess === "object" && rawGuess.by) row.dataset.by = rawGuess.by;
      const marks = guess
        ? rawGuess && typeof rawGuess === "object" && Array.isArray(rawGuess.marks)
          ? rawGuess.marks
          : WW.Game.score(game.answer, guess)
        : null;
      for (let c = 0; c < len; c++) {
        const tile = document.createElement("div");
        tile.className = "tile";
        tile.style.setProperty("--k", String(k++));
        tile.style.setProperty("--i", String(c));
        if (guess) {
          tile.textContent = guess[c];
          tile.dataset.mark = String(marks[c]);
          tile.classList.add("filled", "revealed");
        }
        row.appendChild(tile);
      }
      frag.appendChild(row);
      rowEls.push(row);
    }
    els.board.textContent = "";
    els.board.appendChild(frag);
    els.board.setAttribute(
      "aria-label",
      game
        ? o.duel
          ? "Duel board, " + len + " letters"
          : o.battle
            ? "Battle board, " + len + " letters"
            : "Word board for a " + len + " letter game"
        : "Word board"
    );

    if (o.intro && !reducedMotion()) {
      els.board.classList.add("intro");
      const total = 30 + 6 * len * 11 + 560;
      introTimer = setTimeout(function () {
        els.board.classList.remove("intro");
      }, Math.min(total, 1300));
    }
  }

  function setTyped(rowIndex, typed, animate) {
    const row = rowEls[rowIndex];
    if (!row) return;
    for (let i = 0; i < row.children.length; i++) {
      const tile = row.children[i];
      const ch = typed[i] || "";
      if (tile.textContent !== ch) {
        tile.textContent = ch;
        tile.classList.toggle("filled", !!ch);
        if (!ch) tile.classList.remove("pop");
        if (ch && animate) {
          tile.classList.remove("pop");
          void tile.offsetWidth;
          tile.classList.add("pop");
        }
      }
    }
  }

  function shakeRow(rowIndex) {
    const row = rowEls[rowIndex];
    if (!row) return;
    row.classList.remove("shake");
    void row.offsetWidth;
    row.classList.add("shake");
    setTimeout(function () {
      row.classList.remove("shake");
    }, 470);
  }

  function nudgeRow(rowIndex) {
    const row = rowEls[rowIndex];
    if (!row) return;
    row.classList.remove("nudge");
    void row.offsetWidth;
    row.classList.add("nudge");
    setTimeout(function () {
      row.classList.remove("nudge");
    }, 240);
  }

  function revealRow(rowIndex, marks, opts) {
    const o = opts || {};
    const row = rowEls[rowIndex];
    if (!row) return Promise.resolve();
    els.board.classList.remove("intro");
    clearTimeout(introTimer);
    const tiles = Array.prototype.slice.call(row.children);
    if (o.instant || reducedMotion()) {
      tiles.forEach(function (t, i) {
        t.classList.remove("pop", "flip");
        t.dataset.mark = String(marks[i]);
      });
      return Promise.resolve();
    }
    tiles.forEach(function (t) {
      t.classList.remove("pop");
      t.classList.add("flip");
    });
    const half = 230;
    const stagger = 78;
    const flipMs = 460;
    tiles.forEach(function (t, i) {
      setTimeout(function () {
        if (t.isConnected) t.dataset.mark = String(marks[i]);
      }, half + i * stagger);
    });
    const total = flipMs + (tiles.length - 1) * stagger + 30;
    return wait(total).then(function () {
      tiles.forEach(function (t, i) {
        t.classList.remove("flip");
        if (t.isConnected) t.dataset.mark = String(marks[i]);
      });
    });
  }

  function winBounce(rowIndex) {
    const row = rowEls[rowIndex];
    if (!row) return;
    row.classList.add("win");
    setTimeout(function () {
      row.classList.remove("win");
    }, 1300);
  }

  /* ---------- Result card ---------- */

  function showResult(data) {
    els.result.classList.toggle("lost", !!data.lost);
    els.resultKicker.textContent = data.kicker;
    els.resultWord.textContent = data.word;
    els.resultMeta.textContent = data.meta;
    if (els.resultMeaning) {
      const meaning = data.meaning || "";
      els.resultMeaning.textContent = meaning;
      els.resultMeaning.hidden = !meaning;
    }
    els.result.hidden = false;
  }

  function hideResult() {
    els.result.hidden = true;
  }

  /* ---------- Segmented controls ---------- */

  function moveThumb(seg, instant) {
    if (!seg) return;
    const active = seg.querySelector('[aria-selected="true"]');
    const thumb = seg.querySelector(".seg-thumb");
    if (!active || !thumb) return;
    const w = active.offsetWidth;
    if (!w) return;
    if (instant) thumb.classList.add("no-anim");
    thumb.style.width = w + "px";
    thumb.style.transform = "translateX(" + active.offsetLeft + "px)";
    if (instant) {
      void thumb.offsetWidth;
      requestAnimationFrame(function () {
        thumb.classList.remove("no-anim");
      });
    }
  }

  function setLengthUI(len, opts) {
    els.lengthSeg.querySelectorAll(".seg-btn").forEach(function (b) {
      b.setAttribute("aria-selected", String(Number(b.dataset.len) === len));
    });
    moveThumb(els.lengthSeg, !!(opts && opts.instant));
  }

  function setStatsSeg(len, instant) {
    els.statsSeg.querySelectorAll(".seg-btn").forEach(function (b) {
      b.setAttribute("aria-selected", String(Number(b.dataset.len) === len));
    });
    moveThumb(els.statsSeg, !!instant);
  }

  function setThemeSeg(pref) {
    els.themeSeg.querySelectorAll(".seg-btn").forEach(function (b) {
      b.setAttribute("aria-selected", String(b.dataset.theme === pref));
    });
    moveThumb(els.themeSeg, false);
  }

  /* ---------- Stats ---------- */

  function countUp(el, to, fmt) {
    const format = fmt || function (n) { return String(Math.round(n)); };
    const from = Number(el.dataset.value || 0);
    el.dataset.value = String(to);
    cancelAnimationFrame(el._raf);
    if (reducedMotion() || from === to) {
      el.textContent = format(to);
      return;
    }
    const t0 = performance.now();
    const dur = 620;
    function step(t) {
      const p = Math.min(1, (t - t0) / dur);
      const e = 1 - Math.pow(1 - p, 3);
      el.textContent = format(from + (to - from) * e);
      if (p < 1) el._raf = requestAnimationFrame(step);
    }
    el._raf = requestAnimationFrame(step);
  }

  function renderStats(stats, len, opts) {
    const o = opts || {};
    const s = stats && stats.byLength ? stats.byLength[len] : null;
    if (!s) return;
    countUp(els.statPlayed, s.played);
    countUp(els.statWin, s.winRate, function (n) { return Math.round(n) + "%"; });
    countUp(els.statStreak, s.streak);
    countUp(els.statMax, s.maxStreak);
    els.statAvg.textContent = s.wins ? "avg " + s.avgGuesses.toFixed(1) + " guesses" : "no wins yet";

    const max = Math.max.apply(null, [1].concat(s.distribution));
    const latest = o.latestWinRow || 0;
    els.statDist.textContent = "";
    const fills = [];
    for (let i = 0; i < 6; i++) {
      const count = s.distribution[i];
      const pct = count ? Math.max(8, Math.round((count / max) * 100)) : 0;
      const row = document.createElement("div");
      row.className = "dist-row" + (i + 1 === latest && count ? " is-latest" : "");
      const n = document.createElement("span");
      n.className = "dist-n";
      n.textContent = String(i + 1);
      const track = document.createElement("div");
      track.className = "dist-track";
      const fill = document.createElement("div");
      fill.className = "dist-fill";
      fill.dataset.w = String(pct);
      track.appendChild(fill);
      const c = document.createElement("span");
      c.className = "dist-count";
      c.textContent = String(count);
      row.appendChild(n);
      row.appendChild(track);
      row.appendChild(c);
      els.statDist.appendChild(row);
      fills.push(fill);
    }
    const overall = stats.overall || { played: 0 };
    els.statNote.textContent = len + "-letter games · " + overall.played + " played across all lengths";

    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        fills.forEach(function (f) {
          f.style.width = f.dataset.w + "%";
        });
      });
    });
  }

  /* ---------- History ---------- */

  function timeAgo(iso) {
    if (!iso) return "";
    const t = Date.parse(iso);
    if (Number.isNaN(t)) return "";
    const diff = Math.max(0, Date.now() - t);
    const min = Math.floor(diff / 60000);
    if (min < 1) return "just now";
    if (min < 60) return min + "m ago";
    const hrs = Math.floor(min / 60);
    if (hrs < 24) return hrs + "h ago";
    const days = Math.floor(hrs / 24);
    if (days === 1) return "yesterday";
    if (days < 7) return days + "d ago";
    const d = new Date(t);
    const sameYear = d.getFullYear() === new Date().getFullYear();
    const label = d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    return sameYear ? label : label + ", " + d.getFullYear();
  }

  function renderHistory(history) {
    const sorted = (history || []).slice().sort(function (a, b) {
      return -WW.Store.cmpHistory(a, b);
    });
    const wins = sorted.filter(function (g) { return g.won; }).length;

    els.historySummary.textContent = "";
    const s1 = document.createElement("span");
    const b1 = document.createElement("b");
    b1.textContent = String(sorted.length);
    s1.appendChild(b1);
    s1.appendChild(document.createTextNode(" games"));
    const s2 = document.createElement("span");
    const b2 = document.createElement("b");
    b2.textContent = sorted.length ? Math.round((wins / sorted.length) * 100) + "%" : "—";
    s2.appendChild(b2);
    s2.appendChild(document.createTextNode(" solved"));
    const s3 = document.createElement("span");
    s3.textContent = "3 · 4 · 5 letter words";
    els.historySummary.appendChild(s1);
    els.historySummary.appendChild(s2);
    els.historySummary.appendChild(s3);

    els.historyList.textContent = "";
    if (!sorted.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.innerHTML =
        '<span class="empty-mark"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.2"/><path d="M12 7.6V12l3 1.8"/></svg></span><span>No finished games yet. Solve a word and it shows up here.</span>';
      els.historyList.appendChild(empty);
      return;
    }

    const LIMIT = 60;
    const frag = document.createDocumentFragment();
    sorted.slice(0, LIMIT).forEach(function (g, idx) {
      const item = document.createElement("article");
      item.className = "hist-item";
      item.style.setProperty("--k", String(Math.min(idx, 12)));

      const top = document.createElement("div");
      top.className = "hist-top";
      const badge = document.createElement("span");
      badge.className = "hist-badge" + (g.won ? "" : " lost");
      badge.innerHTML = g.won ? SVG_CHECK : SVG_CROSS;
      const word = document.createElement("span");
      word.className = "hist-word";
      word.textContent = g.answer;
      const tag = document.createElement("span");
      tag.className = "hist-tag";
      tag.textContent = g.length + " letters";
      const time = document.createElement("span");
      time.className = "hist-time";
      time.textContent = timeAgo(g.endedAt);
      top.appendChild(badge);
      top.appendChild(word);
      top.appendChild(tag);
      top.appendChild(time);

      const meta = document.createElement("div");
      meta.className = "hist-meta";
      meta.textContent = g.won
        ? "Solved in " + g.guesses.length + (g.guesses.length === 1 ? " guess" : " guesses")
        : "Missed after " + g.guesses.length + " guesses";

      const grid = document.createElement("div");
      grid.className = "hist-grid";
      g.guesses.forEach(function (guess) {
        const marks = WW.Game.score(g.answer, guess);
        const row = document.createElement("div");
        row.className = "hist-row";
        marks.forEach(function (m) {
          const tile = document.createElement("span");
          tile.className = "mini";
          tile.dataset.mark = String(m);
          row.appendChild(tile);
        });
        grid.appendChild(row);
      });

      item.appendChild(top);
      item.appendChild(meta);
      item.appendChild(grid);
      frag.appendChild(item);
    });
    els.historyList.appendChild(frag);

    if (sorted.length > LIMIT) {
      const more = document.createElement("p");
      more.className = "sheet-note";
      more.textContent = "Showing the latest " + LIMIT + " of " + sorted.length + " games";
      els.historyList.appendChild(more);
    }
  }

  /* ---------- Sync representation ---------- */

  function renderSync(info) {
    if (!info) return;
    syncInfo = info;
    const st = !info.connected
      ? "off"
      : info.status === "syncing"
        ? "syncing"
        : info.status === "error"
          ? "error"
          : info.status === "synced"
            ? "synced"
            : "idle";

    els.syncChip.dataset.state = st;
    els.syncLabel.textContent = { off: "Local", idle: "Sync", syncing: "Syncing", synced: "Synced", error: "Issue" }[st] || "Sync";
    const title = st === "off"
      ? "Saved on this device only — click to connect GitHub sync"
      : st === "error"
        ? "Sync issue: " + (info.error || "unknown") + " — click to review"
        : st === "syncing"
          ? "Syncing with GitHub…"
          : "Synced to " + info.repo.owner + "/" + info.repo.name;
    els.syncChip.title = title;
    els.syncChip.setAttribute("aria-label", title);

    els.settingsSyncPill.dataset.state = st;
    els.settingsSyncText.textContent = { off: "Local only", idle: "Ready", syncing: "Syncing", synced: "Synced", error: "Sync issue" }[st] || "Local only";

    els.syncConnected.hidden = !info.connected;
    els.syncForm.hidden = !!info.connected;

    if (info.connected) {
      els.connectedRepo.textContent = info.repo.owner + "/" + info.repo.name;
      let meta;
      if (info.status === "syncing") meta = "Syncing…";
      else if (info.status === "error") meta = info.lastSyncedAt ? "Last synced " + timeAgo(info.lastSyncedAt) : "Not synced yet";
      else if (info.status === "synced") meta = "Synced " + timeAgo(info.lastSyncedAt);
      else meta = "Connected · " + info.repo.branch;
      els.connectedMeta.textContent = meta;

      const showErr = info.status === "error" && !!info.error;
      els.connectedError.hidden = !showErr;
      els.connectedError.textContent = showErr ? info.error : "";
      els.btnSyncNow.disabled = info.status === "syncing";
      els.btnSyncNow.textContent = info.status === "syncing" ? "Syncing…" : "Sync now";
    } else {
      els.connectedError.hidden = true;
      els.btnSyncNow.disabled = false;
      els.btnSyncNow.textContent = "Sync now";
      if (!els.repoInput.value) {
        els.repoInput.value = info.repo.owner + "/" + info.repo.name;
      }
    }
  }

  function setConnectBusy(busy) {
    els.btnConnect.disabled = !!busy;
    els.btnConnect.textContent = busy ? "Connecting…" : "Connect & sync";
    if (busy) {
      els.syncError.hidden = true;
      els.syncError.textContent = "";
    }
  }

  function showConnectError(message) {
    els.syncError.textContent = message || "Could not connect.";
    els.syncError.hidden = false;
  }

  function clearConnectError() {
    els.syncError.hidden = true;
    els.syncError.textContent = "";
  }

  /* ---------- Toast ---------- */

  function toast(text) {
    clearTimeout(toastTimer);
    els.toast.textContent = text;
    els.toast.classList.remove("show");
    void els.toast.offsetWidth;
    els.toast.classList.add("show");
    toastTimer = setTimeout(function () {
      els.toast.classList.remove("show");
    }, 2300);
  }

  /* ---------- Modals ---------- */

  function bindModal() {
    els.scrim.addEventListener("click", function () {
      closeModal();
    });
    els.modalLayer.querySelectorAll("[data-close]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        closeModal();
      });
    });
    els.confirmOk.addEventListener("click", function () {
      const cb = confirmCb;
      confirmCb = null;
      closeModal();
      if (cb) cb();
    });
    document.addEventListener("keydown", function (ev) {
      if (!modalId) return;
      if (ev.key === "Escape") {
        ev.preventDefault();
        closeModal();
        return;
      }
      if (ev.key === "Tab") {
        const sheet = $(modalId);
        if (!sheet) return;
        const nodes = Array.prototype.slice
          .call(sheet.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])'))
          .filter(function (el) {
            return el.offsetParent !== null;
          });
        if (!nodes.length) {
          ev.preventDefault();
          return;
        }
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        const active = document.activeElement;
        if (ev.shiftKey && (active === first || !sheet.contains(active))) {
          ev.preventDefault();
          last.focus();
        } else if (!ev.shiftKey && (active === last || !sheet.contains(active))) {
          ev.preventDefault();
          first.focus();
        }
      }
    });
  }

  function openModal(id) {
    const sheet = $(id);
    if (!sheet) return;
    if (modalId) {
      const prev = $(modalId);
      if (prev) prev.hidden = true;
      modalId = null;
      clearTimeout(modalTimer);
    }
    modalLastFocus = document.activeElement && document.activeElement.focus ? document.activeElement : null;
    modalId = id;
    els.modalLayer.hidden = false;
    els.modalLayer.classList.remove("open");
    els.modalLayer.querySelectorAll(".sheet").forEach(function (s) {
      s.classList.remove("in");
      s.hidden = s !== sheet;
    });
    document.body.classList.add("modal-open");
    sheet.querySelectorAll(".seg").forEach(function (s) {
      moveThumb(s, true);
    });
    void els.modalLayer.offsetWidth;
    els.modalLayer.classList.add("open");
    sheet.classList.add("in");
    sheet.scrollTop = 0;
    const focusTarget = sheet.querySelector("[data-autofocus]") || sheet.querySelector('button:not([disabled]), [href], input:not([disabled]), select, textarea');
    if (focusTarget) {
      setTimeout(function () {
        try {
          focusTarget.focus({ preventScroll: true });
        } catch (e) {
          focusTarget.focus();
        }
      }, 80);
    }
  }

  function closeModal(opts) {
    const o = opts || {};
    if (!modalId) return;
    const id = modalId;
    const sheet = $(id);
    modalId = null;
    confirmCb = null;
    els.modalLayer.classList.remove("open");
    if (sheet) sheet.classList.remove("in");
    document.body.classList.remove("modal-open");
    clearTimeout(modalTimer);
    const finish = function () {
      if (modalId) return;
      if (sheet) sheet.hidden = true;
      els.modalLayer.hidden = true;
    };
    if (o.instant) finish();
    else {
      modalTimer = setTimeout(finish, 250);
    }
    if (o.restoreFocus !== false && modalLastFocus && document.contains(modalLastFocus)) {
      try {
        modalLastFocus.focus({ preventScroll: true });
      } catch (e) {
        /* ignore */
      }
    }
    modalLastFocus = null;
  }

  function isModalOpen() {
    return !!modalId;
  }

  function askConfirm(opts, onOk) {
    els.confirmTitle.textContent = opts.title || "Are you sure?";
    els.confirmText.textContent = opts.text || "";
    els.confirmOk.textContent = opts.ok || "Confirm";
    confirmCb = onOk;
    openModal("sheetConfirm");
  }

  function bindCanvas() {
    els.confetti.addEventListener("contextmenu", function (e) {
      e.preventDefault();
    });
    window.addEventListener("resize", function () {
      if (confettiRaf) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      els.confetti.width = Math.floor(window.innerWidth * dpr);
      els.confetti.height = Math.floor(window.innerHeight * dpr);
      const ctx = els.confetti.getContext("2d");
      if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    });
  }

  /* ---------- Confetti ---------- */

  function confetti(originEl) {
    if (reducedMotion()) return;
    const canvas = els.confetti;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = window.innerWidth;
    const H = window.innerHeight;
    canvas.width = Math.floor(W * dpr);
    canvas.height = Math.floor(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    let ox = W / 2;
    let oy = H * 0.42;
    if (originEl && originEl.getBoundingClientRect) {
      const r = originEl.getBoundingClientRect();
      if (r.width) {
        ox = r.left + r.width / 2;
        oy = r.top + r.height / 2;
      }
    }

    const colors = [cssVar("--accent"), cssVar("--correct"), cssVar("--present"), cssVar("--text")].filter(Boolean);
    if (!colors.length) colors.push("#5fe3ad");

    const parts = [];
    const count = 96;
    for (let i = 0; i < count; i++) {
      const angle = (-90 + (Math.random() - 0.5) * 150) * (Math.PI / 180);
      const speed = 5.5 + Math.random() * 8.5;
      parts.push({
        x: ox + (Math.random() - 0.5) * 46,
        y: oy + (Math.random() - 0.5) * 18,
        vx: Math.cos(angle) * speed * (0.45 + Math.random() * 0.75),
        vy: Math.sin(angle) * speed,
        w: 5 + Math.random() * 6,
        h: 4 + Math.random() * 7,
        rot: Math.random() * Math.PI,
        vr: (Math.random() - 0.5) * 0.34,
        color: colors[i % colors.length],
        life: 1,
        decay: 0.011 + Math.random() * 0.011,
        round: Math.random() < 0.3,
      });
    }

    cancelAnimationFrame(confettiRaf);
    confettiLast = 0;
    const started = performance.now();

    function tick(t) {
      const dt = confettiLast ? Math.min(2.4, (t - confettiLast) / 16.667) : 1;
      confettiLast = t;
      ctx.clearRect(0, 0, W, H);
      let alive = false;
      for (const p of parts) {
        if (p.life <= 0) continue;
        alive = true;
        p.vy += 0.3 * dt;
        p.vx *= Math.pow(0.985, dt);
        p.vy *= Math.pow(0.992, dt);
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.rot += p.vr * dt;
        p.life -= p.decay * dt;
        ctx.save();
        ctx.globalAlpha = Math.max(0, Math.min(1, p.life * 1.5));
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.fillStyle = p.color;
        if (p.round) {
          ctx.beginPath();
          ctx.arc(0, 0, p.w / 2, 0, Math.PI * 2);
          ctx.fill();
        } else {
          const squash = 0.35 + 0.65 * Math.abs(Math.cos(p.rot));
          ctx.fillRect(-p.w / 2, (-p.h * squash) / 2, p.w, p.h * squash);
        }
        ctx.restore();
      }
      if (alive && t - started < 2800) {
        confettiRaf = requestAnimationFrame(tick);
      } else {
        confettiRaf = 0;
        confettiLast = 0;
        ctx.clearRect(0, 0, W, H);
      }
    }
    confettiRaf = requestAnimationFrame(tick);
  }

  /* ---------- Mode + duel chrome ---------- */

  function setModeUI(mode) {
    const m = mode === "duel" ? "duel" : mode === "battle" ? "battle" : "solo";
    els.modeSeg.querySelectorAll(".seg-btn").forEach(function (b) {
      b.setAttribute("aria-selected", String(b.dataset.mode === m));
    });
    if (els.app) els.app.dataset.mode = m;
    moveThumb(els.modeSeg, false);
  }

  /** Battle: full-screen panel (entry, lobby, round results, final standings). */
  function setBattlePanel(show) {
    if (els.battleScreen) els.battleScreen.hidden = !show;
    if (els.battleBar) els.battleBar.hidden = true;
    if (els.boardArea) els.boardArea.hidden = !!show;
    if (els.tray) els.tray.hidden = !!show;
    if (els.stage) els.stage.classList.toggle("is-battle-panel", !!show);
  }

  /** Battle: live round (board + battle bar + keyboard). */
  function setBattlePlay(show) {
    if (els.battleScreen) els.battleScreen.hidden = true;
    if (els.battleBar) els.battleBar.hidden = !show;
    if (els.boardArea) els.boardArea.hidden = !show;
    if (els.tray) els.tray.hidden = !show;
    if (els.stage) els.stage.classList.remove("is-battle-panel");
  }

  function setDuelDot(show) {
    if (els.duelDot) els.duelDot.hidden = !show;
  }

  function setDuelLobby(show) {
    els.duelLobby.hidden = !show;
    els.boardArea.hidden = !!show;
    els.tray.hidden = !!show;
    els.duelBar.hidden = !!show;
    els.stage.classList.toggle("is-lobby", !!show);
  }

  function setDuelPlayer(root, info) {
    if (!root || !info) return;
    const name = info.name || "Player";
    root.classList.toggle("is-active", !!info.active);
    root.classList.toggle("is-you", !!info.you);
    const nameEl = root.querySelector(".duel-name");
    const scoreEl = root.querySelector(".duel-score");
    const av = root.querySelector(".duel-avatar");
    if (nameEl) nameEl.textContent = name;
    if (scoreEl) scoreEl.textContent = String(info.score || 0);
    if (av) av.textContent = name.trim().charAt(0).toUpperCase() || "?";
  }

  function setDuelBar(info) {
    if (!info) return;
    els.duelBar.hidden = false;
    setDuelPlayer(els.duelP1, info.p1);
    setDuelPlayer(els.duelP2, info.p2);
    els.duelBar.classList.toggle("is-waiting", !!info.waiting);
    els.duelStatusText.textContent = info.status || "";
    els.duelRound.textContent = info.round || "";
  }

  function setKeyboardLocked(locked) {
    els.keyboard.classList.toggle("is-locked", !!locked);
    if (locked) els.keyboard.setAttribute("aria-disabled", "true");
    else els.keyboard.removeAttribute("aria-disabled");
  }

  function setNextLabel(text) {
    if (els.btnNextLabel) els.btnNextLabel.textContent = text;
  }

  WW.UI = {
    els: els,
    rowEls: rowEls,
    init: init,
    reducedMotion: reducedMotion,
    wait: wait,
    timeAgo: timeAgo,
    setModeUI: setModeUI,
    setBattlePanel: setBattlePanel,
    setBattlePlay: setBattlePlay,
    setDuelDot: setDuelDot,
    setDuelLobby: setDuelLobby,
    setDuelBar: setDuelBar,
    setKeyboardLocked: setKeyboardLocked,
    setNextLabel: setNextLabel,
    buildBoard: buildBoard,
    setTyped: setTyped,
    flashKey: flashKey,
    updateKeyboardFromGame: updateKeyboardFromGame,
    setKeyboardVisible: setKeyboardVisible,
    shakeRow: shakeRow,
    nudgeRow: nudgeRow,
    revealRow: revealRow,
    winBounce: winBounce,
    showResult: showResult,
    hideResult: hideResult,
    setLengthUI: setLengthUI,
    setStatsSeg: setStatsSeg,
    setThemeSeg: setThemeSeg,
    moveThumb: moveThumb,
    renderStats: renderStats,
    renderHistory: renderHistory,
    renderSync: renderSync,
    setConnectBusy: setConnectBusy,
    showConnectError: showConnectError,
    clearConnectError: clearConnectError,
    getSyncInfo: function () {
      return syncInfo;
    },
    toast: toast,
    openModal: openModal,
    closeModal: closeModal,
    isModalOpen: isModalOpen,
    askConfirm: askConfirm,
    confetti: confetti,
  };
})();
