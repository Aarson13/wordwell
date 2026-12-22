// Wordwell — online Battle: up to 10 players race the same word.
// Transport: public MQTT-over-WebSocket relays with a tiny in-house MQTT 3.1.1 client (no CDN).
// Host-authoritative: the host owns the room, the answer and all scoring; guests only ever receive their own marks.
(function () {
  "use strict";

  const WW = (window.WW = window.WW || {});
  const UI = WW.UI;
  const Store = WW.Store;

  /* ---------- Constants ---------- */

  const RELAYS = ["wss://broker.emqx.io:8084/mqtt", "wss://broker.hivemq.com:8884/mqtt"];
  const TOPIC_BASE = "wordwell/v1/";
  const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const CODE_LEN = 5;
  const MAX_PLAYERS = 10;
  const POINTS = [10, 7, 5, 4, 3, 2, 1, 1, 1, 1];
  const MAX_GUESSES = 6;
  const NAME_KEY = "wordwell.name.v1";
  const ENTRY_NOTE = "Battles run over a public relay — no account or GitHub token needed. Just share the room code.";

  const HEARTBEAT_MS = 2500;
  const PING_MS = 5000;
  const AWAY_MS = 15000;
  const PRUNE_MS = 30000;
  const JOIN_MS = 7000;
  const RELAY_WAIT_MS = 12000;
  const ACK_MS = 6000;
  const FINISH_MS = 900;
  const PROBE_MS = 8000;
  const LOST_MS = 18000;

  /* ---------- Tiny MQTT 3.1.1 client over WebSocket ---------- */

  const enc = new TextEncoder();
  const dec = new TextDecoder();

  function mqttStr(s) {
    const b = enc.encode(s);
    const out = new Uint8Array(2 + b.length);
    out[0] = (b.length >> 8) & 255;
    out[1] = b.length & 255;
    out.set(b, 2);
    return out;
  }

  function joinBytes(parts) {
    let n = 0;
    for (let i = 0; i < parts.length; i++) n += parts[i].length;
    const out = new Uint8Array(n);
    let o = 0;
    for (let i = 0; i < parts.length; i++) {
      out.set(parts[i], o);
      o += parts[i].length;
    }
    return out;
  }

  function varLen(n) {
    const out = [];
    do {
      let d = n % 128;
      n = Math.floor(n / 128);
      if (n > 0) d |= 128;
      out.push(d);
    } while (n > 0);
    return out;
  }

  function mqttPacket(header, parts) {
    const body = joinBytes(parts);
    const head = [header].concat(varLen(body.length));
    return joinBytes([new Uint8Array(head), body]);
  }

  function pktConnect(clientId) {
    // Protocol name "MQTT", level 4 (3.1.1), clean session, keepalive 60s.
    const vh = new Uint8Array([0, 4, 77, 81, 84, 84, 4, 0x02, 0, 60]);
    return mqttPacket(0x10, [vh, mqttStr(clientId)]);
  }

  function pktSubscribe(id, topic) {
    return mqttPacket(0x82, [new Uint8Array([(id >> 8) & 255, id & 255]), mqttStr(topic), new Uint8Array([0])]);
  }

  function pktPublish(topic, payload) {
    // QoS 0, no retain.
    return mqttPacket(0x30, [mqttStr(topic), payload]);
  }

  const PKT_PINGREQ = new Uint8Array([0xc0, 0x00]);
  const PKT_DISCONNECT = new Uint8Array([0xe0, 0x00]);

  const Relay = (function () {
    let handlers = {};
    let wantOnline = false;
    let ws = null;
    let connecting = false;
    let online = false;
    let clientId = "";
    let relayIdx = 0;
    let attempt = 0;
    let failsInRow = 0;
    let topics = new Set();
    let outbox = [];
    let pid = 1;
    let rx = new Uint8Array(0);
    let reconnectTimer = 0;
    let connectTimer = 0;
    let pingTimer = 0;
    let pongTimer = 0;
    let boundOnline = false;

    function emit(name, arg) {
      const fn = handlers[name];
      if (typeof fn !== "function") return;
      try {
        fn(arg);
      } catch (e) {
        if (window.console) console.error("[wordwell battle] " + name, e);
      }
    }

    function detach(sock) {
      if (!sock) return;
      sock.onopen = sock.onmessage = sock.onerror = sock.onclose = null;
      try {
        sock.close();
      } catch (e) {
        /* ignore */
      }
    }

    function clearConnectTimer() {
      clearTimeout(connectTimer);
      connectTimer = 0;
    }

    function stopPing() {
      clearInterval(pingTimer);
      clearTimeout(pongTimer);
      pingTimer = 0;
      pongTimer = 0;
    }

    function scheduleReconnect() {
      if (!wantOnline || reconnectTimer || ws) return;
      const delay = Math.min(5000, Math.round(600 * Math.pow(1.55, Math.min(7, attempt))));
      attempt++;
      reconnectTimer = setTimeout(function () {
        reconnectTimer = 0;
        open();
      }, delay);
    }

    function relayFail(sock) {
      clearConnectTimer();
      const wasWs = sock && sock === ws;
      if (sock) detach(sock);
      if (wasWs) ws = null;
      connecting = false;
      online = false;
      failsInRow++;
      relayIdx++;
      if (failsInRow === RELAYS.length) emit("onFailRound");
      scheduleReconnect();
    }

    function dropOnline() {
      const sock = ws;
      ws = null;
      connecting = false;
      online = false;
      clearConnectTimer();
      stopPing();
      detach(sock);
      emit("onOffline");
      scheduleReconnect();
    }

    function sendSubscribe(topic) {
      if (!online || !ws) return;
      const id = pid++ & 0xffff;
      try {
        ws.send(pktSubscribe(id || 1, topic));
      } catch (e) {
        /* socket is closing; reconnect will resubscribe */
      }
    }

    function flushOutbox() {
      if (!online || !ws) return;
      const list = outbox;
      outbox = [];
      for (let i = 0; i < list.length; i++) {
        try {
          ws.send(pktPublish(list[i].topic, list[i].payload));
        } catch (e) {
          /* ignore */
        }
      }
    }

    function startPing() {
      stopPing();
      pingTimer = setInterval(function () {
        if (!online || !ws) return;
        try {
          ws.send(PKT_PINGREQ);
        } catch (e) {
          return;
        }
        if (pongTimer) return;
        pongTimer = setTimeout(function () {
          pongTimer = 0;
          if (online) dropOnline();
        }, 9000);
      }, 18000);
    }

    function onConnected() {
      clearConnectTimer();
      connecting = false;
      online = true;
      failsInRow = 0;
      attempt = 0;
      topics.forEach(function (t) {
        sendSubscribe(t);
      });
      flushOutbox();
      startPing();
      emit("onOnline");
    }

    function handlePacket(type, flags, body) {
      if (type === 2) {
        // CONNACK
        const rc = body.length >= 2 ? body[1] : 1;
        if (rc === 0) {
          if (!online) onConnected();
        } else {
          relayFail(ws);
        }
        return;
      }
      if (type === 3) {
        // PUBLISH
        const qos = (flags >> 1) & 3;
        if (body.length < 2) return;
        const tlen = (body[0] << 8) | body[1];
        let p = 2 + tlen;
        if (body.length < p) return;
        const topic = dec.decode(body.subarray(2, p));
        if (qos > 0) p += 2;
        if (body.length < p) return;
        const text = dec.decode(body.subarray(p));
        let data;
        try {
          data = JSON.parse(text);
        } catch (e) {
          return;
        }
        emit("onMessage", { topic: topic, data: data });
      }
      // SUBACK, PINGRESP, PUBACK etc. need no action; PINGRESP is handled below.
    }

    function onData(u8) {
      rx = joinBytes([rx, u8]);
      for (;;) {
        if (rx.length < 2) return;
        const header = rx[0];
        const type = header >> 4;
        const flags = header & 15;
        let mult = 1;
        let len = 0;
        let pos = 1;
        let done = false;
        for (let i = 0; i < 4; i++) {
          if (pos >= rx.length) break;
          const b = rx[pos++];
          len += (b & 127) * mult;
          mult *= 128;
          if (!(b & 128)) {
            done = true;
            break;
          }
        }
        if (!done) {
          if (rx.length >= 5) rx = new Uint8Array(0); // malformed
          return;
        }
        if (len > 512 * 1024) {
          rx = new Uint8Array(0);
          return;
        }
        if (rx.length < pos + len) return;
        const body = rx.slice(pos, pos + len);
        rx = rx.slice(pos + len);
        if (type === 3) {
          handlePacket(type, flags, body);
        } else if (type === 13) {
          // PINGRESP
          clearTimeout(pongTimer);
          pongTimer = 0;
        } else {
          handlePacket(type, flags, body);
        }
      }
    }

    function open() {
      if (!wantOnline || ws) return;
      clearTimeout(reconnectTimer);
      reconnectTimer = 0;
      const url = RELAYS[relayIdx % RELAYS.length];
      let sock;
      try {
        sock = new WebSocket(url, "mqtt");
      } catch (e) {
        relayFail(null);
        return;
      }
      ws = sock;
      connecting = true;
      online = false;
      rx = new Uint8Array(0);
      try {
        sock.binaryType = "arraybuffer";
      } catch (e) {
        /* ignore */
      }
      connectTimer = setTimeout(function () {
        if (sock === ws && !online) relayFail(sock);
      }, 5200);
      sock.onopen = function () {
        if (sock !== ws) return;
        try {
          sock.send(pktConnect(clientId));
        } catch (e) {
          relayFail(sock);
          return;
        }
        clearConnectTimer();
        connectTimer = setTimeout(function () {
          if (sock === ws && !online) relayFail(sock);
        }, 4500);
      };
      sock.onmessage = function (ev) {
        if (sock !== ws) return;
        try {
          const data = typeof ev.data === "string" ? enc.encode(ev.data) : new Uint8Array(ev.data);
          onData(data);
        } catch (e) {
          /* ignore malformed frames */
        }
      };
      sock.onerror = function () {
        if (sock === ws && !online) relayFail(sock);
      };
      sock.onclose = function () {
        if (sock !== ws) return;
        if (online) dropOnline();
        else relayFail(sock);
      };
    }

    function setHandlers(h) {
      handlers = h || {};
    }

    function start(id) {
      if (!boundOnline) {
        boundOnline = true;
        window.addEventListener("online", function () {
          if (!wantOnline) return;
          attempt = 0;
          failsInRow = 0;
          clearTimeout(reconnectTimer);
          reconnectTimer = 0;
          if (!ws) open();
        });
      }
      if (id) clientId = id;
      if (wantOnline && ws) return;
      wantOnline = true;
      attempt = 0;
      failsInRow = 0;
      relayIdx = 0;
      open();
    }

    function stop() {
      wantOnline = false;
      clearTimeout(reconnectTimer);
      reconnectTimer = 0;
      clearConnectTimer();
      stopPing();
      const sock = ws;
      if (sock) {
        try {
          if (online && sock.readyState === 1) sock.send(PKT_DISCONNECT);
        } catch (e) {
          /* ignore */
        }
        detach(sock);
      }
      ws = null;
      connecting = false;
      online = false;
      topics = new Set();
      outbox = [];
      rx = new Uint8Array(0);
      failsInRow = 0;
      attempt = 0;
      relayIdx = 0;
    }

    function setTopics(list) {
      const next = new Set(list || []);
      next.forEach(function (t) {
        if (!topics.has(t) && online) sendSubscribe(t);
      });
      topics = next;
    }

    function publish(topic, obj, key) {
      const payload = enc.encode(JSON.stringify(obj));
      if (online && ws && ws.readyState === 1) {
        try {
          ws.send(pktPublish(topic, payload));
          return true;
        } catch (e) {
          /* fall through to the outbox */
        }
      }
      const k = topic + "|" + (key || "");
      outbox = outbox.filter(function (m) {
        return m.k !== k;
      });
      outbox.push({ k: k, topic: topic, payload: payload });
      if (outbox.length > 60) outbox.shift();
      return false;
    }

    return {
      setHandlers: setHandlers,
      start: start,
      stop: stop,
      setTopics: setTopics,
      publish: publish,
      isOnline: function () {
        return online;
      },
      isConnecting: function () {
        return connecting;
      },
    };
  })();

  /* ---------- DOM handles + state ---------- */

  const els = {};

  let role = null; // null | "host" | "guest"
  let joining = false; // guest: hello sent, waiting to appear in the room
  let code = ""; // room code of the current session
  let myId = ""; // player id (also the MQTT client id) for this tab
  let myName = "";
  let hostRoom = null; // host: authoritative room (answer, private guesses, scores)
  let snap = null; // latest public room snapshot (host derives it, guest receives it)
  let lastRev = 0;
  let rows = []; // guest: own guesses this round [{word, marks}]
  let guestStatus = "waiting"; // waiting | playing | solved | failed
  let roundSeen = 0;
  let typed = "";
  let pending = null; // guest: guess awaiting host ack {round, n, word}
  let busy = false; // reveal animation running
  let view = "entry"; // entry | lobby | play | round | final
  let battleLen = 4;
  let entryNoteText = "";
  let entryNoteError = false;
  let deferredRound = false; // roundEnd arrived while a reveal was still playing
  let roundFinishing = false; // host: everyone finished, waiting FINISH_MS before roundEnd
  let finishTimer = 0;
  let lastConfettiKey = "";
  let earlySelf = null;
  let lastHostAt = 0;
  let lastProbeAt = 0;
  let seq = 0;
  let hostTimer = 0;
  let pingTimer = 0;
  let watchTimer = 0;
  let joinTimer = 0;
  let relayGuardTimer = 0;
  let ackTimer = 0;

  /* ---------- Small helpers ---------- */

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
      /* ignore */
    }
  }

  function randHex(n) {
    const bytes = new Uint8Array(Math.ceil(n / 2));
    try {
      crypto.getRandomValues(bytes);
    } catch (e) {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    let s = "";
    for (let i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? "0" : "") + bytes[i].toString(16);
    return s.slice(0, n);
  }

  function randCode() {
    const bytes = new Uint8Array(CODE_LEN);
    try {
      crypto.getRandomValues(bytes);
    } catch (e) {
      for (let i = 0; i < CODE_LEN; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    let s = "";
    for (let i = 0; i < CODE_LEN; i++) s += CODE_ALPHABET.charAt(bytes[i] % CODE_ALPHABET.length);
    return s;
  }

  function normalizeCode(raw) {
    return String(raw || "")
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .slice(0, CODE_LEN);
  }

  function validCode(c) {
    if (typeof c !== "string" || c.length !== CODE_LEN) return false;
    for (let i = 0; i < c.length; i++) if (CODE_ALPHABET.indexOf(c.charAt(i)) === -1) return false;
    return true;
  }

  function uniq() {
    return "x" + ++seq;
  }

  function initial(name) {
    const s = String(name || "").trim();
    return (s.charAt(0) || "?").toUpperCase();
  }

  function meaningOf(word) {
    const defs = window.WW_DEFS;
    const m = defs && word ? defs[String(word).toLowerCase()] : "";
    return typeof m === "string" ? m : "";
  }

  function topicIn(c) {
    return TOPIC_BASE + c + "/in";
  }

  function topicRoom(c) {
    return TOPIC_BASE + c + "/room";
  }

  function topicUser(c, id) {
    return TOPIC_BASE + c + "/u/" + id;
  }

  function hostLabel() {
    return snap && snap.hostName ? snap.hostName : "the host";
  }

  function battleGame() {
    return { length: snap ? snap.length : 4, answer: "", guesses: getRows() };
  }

  function getRows() {
    if (role === "host" && hostRoom) {
      const me = hostMe();
      return me ? me.guesses : [];
    }
    return rows;
  }

  function hostMe() {
    if (!hostRoom) return null;
    for (let i = 0; i < hostRoom.players.length; i++) if (hostRoom.players[i].id === myId) return hostRoom.players[i];
    return null;
  }

  function myRow() {
    return findSnapPlayer(snap, myId);
  }

  function findSnapPlayer(s, id) {
    if (!s || !Array.isArray(s.players)) return null;
    for (let i = 0; i < s.players.length; i++) if (s.players[i].id === id) return s.players[i];
    return null;
  }

  function ownStatus() {
    if (role === "host") {
      const me = hostMe();
      return me ? me.status : "waiting";
    }
    return guestStatus;
  }

  function canType() {
    if (role !== "host" && role !== "guest") return false;
    if (!snap || snap.phase !== "playing" || view !== "play") return false;
    if (busy || pending) return false;
    if (ownStatus() !== "playing") return false;
    if (role === "guest" && snap.round !== roundSeen) return false;
    return true;
  }

  /* ---------- Host authoritative room ---------- */

  function newPlayer(id, name) {
    return {
      id: id,
      name: name,
      joinedAt: Date.now(),
      lastSeen: Date.now(),
      score: 0,
      wins: 0,
      status: "waiting",
      solvedIn: null,
      finishAt: null,
      roundPts: 0,
      roundRank: null,
      guesses: [],
    };
  }

  function createHostRoom(c, hostId, hostName, len) {
    return {
      v: 1,
      code: c,
      hostId: hostId,
      hostName: hostName,
      phase: "lobby",
      length: len,
      round: 1,
      rev: 1,
      startedAt: Date.now(),
      roundStartedAt: 0,
      answer: "",
      usedAnswers: [],
      roundResult: null,
      finishedRounds: 0,
      players: [newPlayer(hostId, hostName)],
    };
  }

  function cloneRoundResult(rr) {
    return {
      round: rr.round,
      length: rr.length,
      answer: rr.answer,
      reason: rr.reason,
      endedAt: rr.endedAt,
      results: rr.results.map(function (r) {
        return {
          id: r.id,
          name: r.name,
          status: r.status,
          guesses: r.guesses,
          solvedIn: r.solvedIn,
          points: r.points,
          rank: r.rank,
        };
      }),
    };
  }

  /** Public snapshot: never includes the answer while a round is running, and only guess counts for others. */
  function buildSnapshot(room) {
    const now = Date.now();
    return {
      v: 1,
      code: room.code,
      hostId: room.hostId,
      hostName: room.hostName,
      phase: room.phase,
      length: room.length,
      round: room.round,
      rev: room.rev,
      max: MAX_PLAYERS,
      finishedRounds: room.finishedRounds,
      players: room.players.map(function (p) {
        return {
          id: p.id,
          name: p.name,
          score: p.score,
          wins: p.wins,
          status: p.status,
          guesses: p.guesses.length,
          solvedIn: p.solvedIn,
          roundPts: p.roundPts,
          roundRank: p.roundRank,
          online: p.id === room.hostId ? true : now - p.lastSeen <= AWAY_MS,
        };
      }),
      roundResult: room.roundResult ? cloneRoundResult(room.roundResult) : null,
    };
  }

  function publishRoom(bump) {
    if (role !== "host" || !hostRoom) return;
    if (bump) hostRoom.rev = (Number(hostRoom.rev) || 0) + 1;
    snap = buildSnapshot(hostRoom);
    lastRev = snap.rev;
    Relay.publish(topicRoom(hostRoom.code), { t: "room", room: snap }, "room");
  }

  function publishPrivate(playerId, msg) {
    if (role !== "host" || !hostRoom) return;
    Relay.publish(topicUser(hostRoom.code, playerId), msg, uniq());
  }

  function publishReject(id, reason) {
    if (role !== "host" || !hostRoom) return;
    Relay.publish(topicRoom(hostRoom.code), { t: "reject", id: id, reason: reason }, uniq());
  }

  function allFinished(room) {
    if (!room || !room.players.length) return false;
    for (let i = 0; i < room.players.length; i++) {
      const s = room.players[i].status;
      if (s !== "solved" && s !== "failed") return false;
    }
    return true;
  }

  function sendSelf(p) {
    if (!p || p.id === myId) return; // the host never needs a private message
    publishPrivate(p.id, {
      t: "self",
      round: hostRoom.round,
      phase: hostRoom.phase,
      status: p.status,
      solvedIn: p.solvedIn,
      rows: p.guesses.map(function (g) {
        return { word: g.word, marks: g.marks.slice() };
      }),
    });
  }

  function sendMarks(p, n, word, marks) {
    publishPrivate(p.id, {
      t: "marks",
      round: hostRoom.round,
      n: n,
      word: word,
      marks: marks.slice(),
      status: p.status,
      solvedIn: p.solvedIn,
    });
  }

  function sendErr(p, round, n, word, reason) {
    publishPrivate(p.id, { t: "err", round: round, n: n, word: word, reason: reason });
  }

  function hostApplyGuess(p, round, word, n) {
    const room = hostRoom;
    if (!room || room.phase !== "playing") return { ok: false, reason: "notplaying" };
    if (!p) return { ok: false, reason: "notplaying" };
    if (round !== room.round) return { ok: false, reason: "stale" };
    if (p.status !== "playing") return { ok: false, reason: "notplaying" };
    const w = String(word || "").toLowerCase();
    if (w.length !== room.length) return { ok: false, reason: "length" };
    if (n !== p.guesses.length) {
      const last = p.guesses.length ? p.guesses[p.guesses.length - 1] : null;
      if (last && n === p.guesses.length - 1 && last.word === w) {
        // Retry of the guess we already scored: resend its marks.
        if (p.id !== myId) sendMarks(p, n, w, last.marks);
        return { ok: true, dup: true, marks: last.marks, status: p.status, n: n };
      }
      return { ok: false, reason: "stale" };
    }
    if (!WW.Game.isValid(room.length, w)) return { ok: false, reason: "invalid" };
    const marks = WW.Game.score(room.answer, w);
    p.guesses.push({ word: w, marks: marks });
    let status = "playing";
    if (w === room.answer) {
      status = "solved";
      p.solvedIn = p.guesses.length;
    } else if (p.guesses.length >= MAX_GUESSES) {
      status = "failed";
    }
    p.status = status;
    p.finishAt = status === "playing" ? null : Date.now();
    p.lastSeen = Date.now();
    const idx = p.guesses.length - 1;
    if (p.id !== myId) sendMarks(p, idx, w, marks);
    publishRoom(true);
    if (view === "play") refreshPlayBar();
    if (status !== "playing") checkAllFinished();
    return { ok: true, marks: marks, status: status, n: idx, solvedIn: p.solvedIn };
  }

  function checkAllFinished() {
    const room = hostRoom;
    if (role !== "host" || !room || room.phase !== "playing" || roundFinishing) return;
    if (!allFinished(room)) return;
    roundFinishing = true;
    clearTimeout(finishTimer);
    finishTimer = setTimeout(function () {
      finishTimer = 0;
      roundFinishing = false;
      if (role === "host" && hostRoom && hostRoom.phase === "playing") finishRoundNow("all-finished");
    }, FINISH_MS);
  }

  function finishRoundNow(reason) {
    const room = hostRoom;
    if (role !== "host" || !room || room.phase !== "playing") return;
    clearTimeout(finishTimer);
    finishTimer = 0;
    roundFinishing = false;
    const now = Date.now();
    room.players.forEach(function (p) {
      if (p.status === "playing") {
        p.status = "failed";
        p.finishAt = now;
      }
    });
    const solvers = room.players
      .filter(function (p) {
        return p.status === "solved";
      })
      .sort(function (a, b) {
        return a.solvedIn - b.solvedIn || (a.finishAt || 0) - (b.finishAt || 0) || a.joinedAt - b.joinedAt || (a.id < b.id ? -1 : 1);
      });
    solvers.forEach(function (p, i) {
      const pts = POINTS[Math.min(i, POINTS.length - 1)];
      p.roundRank = i + 1;
      p.roundPts = pts;
      p.score += pts;
      if (i === 0) p.wins += 1;
    });
    room.players.forEach(function (p) {
      if (p.status !== "solved") {
        p.roundRank = null;
        p.roundPts = 0;
      }
    });
    const ordered = solvers.slice().concat(
      room.players.filter(function (p) {
        return p.status !== "solved";
      })
    );
    room.roundResult = {
      round: room.round,
      length: room.length,
      answer: room.answer,
      reason: reason,
      endedAt: now,
      results: ordered.map(function (p) {
        return {
          id: p.id,
          name: p.name,
          status: p.status,
          guesses: p.guesses.length,
          solvedIn: p.solvedIn,
          points: p.roundPts,
          rank: p.roundRank,
        };
      }),
    };
    room.finishedRounds = Math.max(room.finishedRounds || 0, room.round);
    room.phase = "roundEnd";
    publishRoom(true);
    showRoundOrDefer();
  }

  function findHostPlayer(id) {
    if (!hostRoom || typeof id !== "string") return null;
    for (let i = 0; i < hostRoom.players.length; i++) if (hostRoom.players[i].id === id) return hostRoom.players[i];
    return null;
  }

  /* ---------- Host: incoming guest messages ---------- */

  function onGuestMessage(msg) {
    const room = hostRoom;
    if (role !== "host" || !room || !msg || typeof msg !== "object") return;
    const now = Date.now();
    const t = msg.t;

    if (t === "hello" || t === "sync") {
      const id = typeof msg.id === "string" ? msg.id.slice(0, 40) : "";
      if (!id || id === myId) return;
      const name = WW.Duel.cleanName(msg.name, "Player");
      let p = findHostPlayer(id);
      let bumped = false;
      if (!p) {
        if (room.phase !== "lobby") {
          publishReject(id, "started");
          return;
        }
        if (room.players.length >= MAX_PLAYERS) {
          publishReject(id, "full");
          return;
        }
        p = newPlayer(id, name);
        room.players.push(p);
        bumped = true;
      } else {
        p.lastSeen = now;
        if (p.id !== room.hostId && name && name !== p.name && p.name === "Player") {
          p.name = name;
          bumped = true;
        }
      }
      if (bumped) publishRoom(true);
      else publishRoom(false);
      if (view === "lobby") renderLobby();
      sendSelf(p);
      return;
    }

    if (t === "ping") {
      const p = findHostPlayer(msg.id);
      if (p && p.id !== myId) p.lastSeen = now;
      return;
    }

    if (t === "guess") {
      const id = typeof msg.id === "string" ? msg.id.slice(0, 40) : "";
      const p = findHostPlayer(id);
      const round = Math.floor(Number(msg.round) || 0);
      const n = Math.floor(Number(msg.n) || 0);
      const word = typeof msg.word === "string" ? msg.word.toLowerCase().slice(0, 12) : "";
      if (!p || p.id === myId) {
        if (id && id !== myId) publishReject(id, room.phase === "lobby" ? "closed" : "started");
        return;
      }
      p.lastSeen = now;
      const r = hostApplyGuess(p, round, word, n);
      if (!r.ok) {
        sendErr(p, round, n, word, r.reason);
        if (r.reason === "stale") sendSelf(p);
      }
      return;
    }

    if (t === "leave") {
      const p = findHostPlayer(msg.id);
      if (p && p.id !== myId) hostRemovePlayer(p);
    }
  }

  function hostRemovePlayer(p) {
    const room = hostRoom;
    if (role !== "host" || !room || !p || p.id === room.hostId) return;
    if (room.phase === "lobby") {
      room.players = room.players.filter(function (x) {
        return x.id !== p.id;
      });
      publishRoom(true);
      if (view === "lobby") renderLobby();
      return;
    }
    if (room.phase === "playing" && p.status === "playing") {
      p.status = "failed";
      p.finishAt = Date.now();
    }
    p.lastSeen = 0;
    publishRoom(true);
    if (room.phase === "playing") {
      checkAllFinished();
      if (view === "play") refreshPlayBar();
    }
  }

  function hostTick() {
    const room = hostRoom;
    if (role !== "host" || !room) return;
    if (room.phase === "lobby") {
      const now = Date.now();
      const before = room.players.length;
      room.players = room.players.filter(function (p) {
        return p.id === room.hostId || now - p.lastSeen <= PRUNE_MS;
      });
      if (room.players.length !== before) {
        publishRoom(true);
        if (view === "lobby") renderLobby();
        return;
      }
    }
    publishRoom(false);
  }

  function startHostTimer() {
    clearInterval(hostTimer);
    hostTimer = setInterval(hostTick, HEARTBEAT_MS);
  }

  /* ---------- Host: round + battle transitions ---------- */

  function hostStart() {
    const room = hostRoom;
    if (role !== "host" || !room) return;
    if (room.phase !== "lobby" && room.phase !== "roundEnd") return;
    if (room.players.length < 2) {
      UI.toast("At least 2 players are needed to start");
      return;
    }
    const len = room.length;
    const avoid = new Set(room.usedAnswers || []);
    if (room.roundResult && room.roundResult.answer) avoid.add(room.roundResult.answer);
    const answer = WW.Game.pickAnswer(len, avoid);
    if (!answer) {
      UI.toast("No words available for that length");
      return;
    }
    if (room.phase === "roundEnd") room.round = room.round + 1;
    room.usedAnswers = room.usedAnswers || [];
    room.usedAnswers.push(answer);
    if (room.usedAnswers.length > 80) room.usedAnswers.shift();
    room.answer = answer;
    room.phase = "playing";
    room.roundStartedAt = Date.now();
    room.roundResult = null;
    room.players.forEach(function (p) {
      p.status = "playing";
      p.guesses = [];
      p.solvedIn = null;
      p.finishAt = null;
      p.roundPts = 0;
      p.roundRank = null;
    });
    roundFinishing = false;
    clearTimeout(finishTimer);
    finishTimer = 0;
    deferredRound = false;
    roundSeen = room.round;
    typed = "";
    pending = null;
    busy = false;
    publishRoom(true);
    room.players.forEach(function (p) {
      if (p.id !== myId) sendSelf(p);
    });
    renderPlay({ intro: true });
  }

  function hostNextRound() {
    if (role !== "host" || !hostRoom || hostRoom.phase !== "roundEnd") return;
    hostStart();
  }

  function hostEndBattle() {
    if (role !== "host" || !hostRoom || hostRoom.phase !== "roundEnd") return;
    hostRoom.phase = "final";
    publishRoom(true);
    renderFinal();
  }

  function hostPlayAgain() {
    const room = hostRoom;
    if (role !== "host" || !room || room.phase !== "final") return;
    const now = Date.now();
    room.players = room.players.filter(function (p) {
      return p.id === room.hostId || now - p.lastSeen <= AWAY_MS;
    });
    room.players.forEach(function (p) {
      p.score = 0;
      p.wins = 0;
      p.status = "waiting";
      p.solvedIn = null;
      p.finishAt = null;
      p.roundPts = 0;
      p.roundRank = null;
      p.guesses = [];
    });
    room.round = 1;
    room.phase = "lobby";
    room.answer = "";
    room.roundResult = null;
    room.finishedRounds = 0;
    room.usedAnswers = [];
    roundFinishing = false;
    deferredRound = false;
    typed = "";
    pending = null;
    busy = false;
    publishRoom(true);
    room.players.forEach(function (p) {
      if (p.id !== myId) sendSelf(p);
    });
    renderLobby();
  }

  function hostEndRoundNow() {
    if (role !== "host" || !hostRoom || hostRoom.phase !== "playing") return;
    finishRoundNow("host-ended");
  }

  /* ---------- Session lifecycle ---------- */

  function announceGuest() {
    if (role !== "guest" || !code) return;
    Relay.publish(topicIn(code), { t: "hello", id: myId, name: myName, v: 1 }, uniq());
    if (joining) armJoinTimer();
  }

  function armJoinTimer() {
    clearTimeout(joinTimer);
    joinTimer = setTimeout(function () {
      joinTimer = 0;
      if (role === "guest" && joining) joinFail();
    }, JOIN_MS);
  }

  function armRelayGuard() {
    clearTimeout(relayGuardTimer);
    relayGuardTimer = setTimeout(function () {
      relayGuardTimer = 0;
      if (Relay.isOnline()) return;
      if (role === "host" && hostRoom) {
        Relay.stop();
        resetSession();
        updateJoinButton();
        renderEntry();
        setEntryNote("Couldn't reach the battle relay. Check your internet connection and try again.", true);
        UI.toast("Couldn't reach the battle relay");
      } else if (role === "guest" && joining) {
        joinFail();
      }
    }, RELAY_WAIT_MS);
  }

  function clearJoinTimers() {
    clearTimeout(joinTimer);
    joinTimer = 0;
    clearTimeout(relayGuardTimer);
    relayGuardTimer = 0;
  }

  function clearRoomTimers() {
    clearInterval(hostTimer);
    hostTimer = 0;
    clearInterval(pingTimer);
    pingTimer = 0;
    clearInterval(watchTimer);
    watchTimer = 0;
    clearTimeout(finishTimer);
    finishTimer = 0;
    clearTimeout(ackTimer);
    ackTimer = 0;
    clearJoinTimers();
  }

  function resetSession() {
    clearRoomTimers();
    role = null;
    joining = false;
    code = "";
    myId = "";
    myName = "";
    hostRoom = null;
    snap = null;
    lastRev = 0;
    rows = [];
    guestStatus = "waiting";
    roundSeen = 0;
    typed = "";
    pending = null;
    busy = false;
    deferredRound = false;
    roundFinishing = false;
    earlySelf = null;
    lastHostAt = 0;
    lastProbeAt = 0;
  }

  function hostCreate() {
    if (role) return;
    const name = WW.Duel.cleanName(els.battleHostName.value, readLS(NAME_KEY, "") || "Player 1");
    els.battleHostName.value = name;
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      UI.toast("You're offline — connect to the internet to host");
      return;
    }
    writeLS(NAME_KEY, name);
    setEntryNote("", false);
    Relay.stop();
    resetSession();
    const len = WW.Store.validLen(battleLen) ? battleLen : 4;
    const c = randCode();
    role = "host";
    code = c;
    myId = "ww" + randHex(14);
    myName = name;
    hostRoom = createHostRoom(c, myId, name, len);
    snap = buildSnapshot(hostRoom);
    lastRev = snap.rev;
    Relay.start(myId);
    Relay.setTopics([topicIn(c)]);
    renderLobby();
    armRelayGuard();
  }

  function guestJoin() {
    if (role) return;
    const name = WW.Duel.cleanName(els.battleJoinName.value, readLS(NAME_KEY, "") || "");
    if (!name) {
      UI.toast("Enter your name to join");
      try {
        els.battleJoinName.focus();
      } catch (e) {
        /* ignore */
      }
      return;
    }
    const c = normalizeCode(els.battleJoinCode.value);
    els.battleJoinCode.value = c;
    if (c.length !== CODE_LEN) {
      UI.toast("Enter the 5-character room code");
      try {
        els.battleJoinCode.focus();
      } catch (e) {
        /* ignore */
      }
      return;
    }
    if (!validCode(c)) {
      UI.toast("Room codes never contain I, O, 0 or 1 — check the code");
      try {
        els.battleJoinCode.focus();
      } catch (e) {
        /* ignore */
      }
      return;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      UI.toast("You're offline — connect to the internet to join");
      return;
    }
    writeLS(NAME_KEY, name);
    els.battleJoinName.value = name;
    Relay.stop();
    resetSession();
    role = "guest";
    joining = true;
    code = c;
    myId = "ww" + randHex(14);
    myName = name;
    lastHostAt = Date.now();
    updateJoinButton();
    setEntryNote("Looking for room " + c + "…", false);
    Relay.start(myId);
    Relay.setTopics([topicRoom(c), topicUser(c, myId)]);
    armRelayGuard();
  }

  function joinFail(msg) {
    if (role !== "guest") return;
    const relayOk = Relay.isOnline();
    const roomGone = msg || (relayOk ? "Room " + code + " not found. Check the code, or ask the host to make a new room." : "Couldn't reach the battle relay. Check your internet connection and try again.");
    Relay.stop();
    resetSession();
    updateJoinButton();
    setEntryNote(roomGone, true);
    UI.toast(msg ? roomGone : relayOk ? "Room not found" : "Battle relay unreachable");
  }

  function hostCloseNow() {
    if (role !== "host" || !hostRoom) return;
    const c = code;
    clearRoomTimers();
    Relay.publish(topicRoom(c), { t: "closed" }, uniq());
    Relay.stop();
    resetSession();
  }

  function guestLeaveNow() {
    if (role !== "guest") return;
    const c = code;
    const id = myId;
    clearRoomTimers();
    if (c && id) Relay.publish(topicIn(c), { t: "leave", id: id }, uniq());
    Relay.stop();
    resetSession();
  }

  /** Leave the room (host closes it, guest sends leave) without touching the UI. Used by mode switches. */
  function exit() {
    if (role === "host" && hostRoom) hostCloseNow();
    else if (role === "guest") guestLeaveNow();
    else {
      Relay.stop();
      resetSession();
    }
  }

  function isActive() {
    return !!(role && (joining || snap || hostRoom));
  }

  /* ---------- Relay handlers ---------- */

  function onRelayOnline() {
    clearTimeout(relayGuardTimer);
    relayGuardTimer = 0;
    if (role === "host" && hostRoom) {
      publishRoom(false);
      startHostTimer();
      if (view === "lobby") renderLobbyList();
      else if (view === "play") refreshPlayBar();
    } else if (role === "guest" && code) {
      if (joining) {
        announceGuest();
      } else if (snap) {
        // Reconnected mid-session: re-announce; the host answers with self + snapshot.
        announceGuest();
        if (view === "lobby") renderLobbyList();
        else if (view === "play") refreshPlayBar();
      }
    }
  }

  function onRelayOffline() {
    if (view === "lobby" && role) renderLobbyList();
    else if (view === "play" && snap) refreshPlayBar();
  }

  /* ---------- Guest: timers ---------- */

  function startGuestTimers() {
    clearInterval(pingTimer);
    clearInterval(watchTimer);
    pingTimer = setInterval(function () {
      if (role !== "guest" || !code || !snap) return;
      Relay.publish(topicIn(code), { t: "ping", id: myId }, uniq());
    }, PING_MS);
    watchTimer = setInterval(guestWatch, 1000);
  }

  function guestWatch() {
    if (role !== "guest" || !snap || !code) return;
    const now = Date.now();
    if (now - lastHostAt > LOST_MS) {
      exitGuest(Relay.isOnline() ? "Lost connection to the host — you left the battle." : "Connection lost — you left the battle.");
      return;
    }
    if (Relay.isOnline() && now - lastHostAt > PROBE_MS && now - lastProbeAt > PROBE_MS) {
      lastProbeAt = now;
      announceGuest(); // doubles as a sync, and re-adds us if the lobby pruned us while away
    }
  }

  function exitGuest(msg) {
    if (role !== "guest") return;
    const c = code;
    const id = myId;
    clearRoomTimers();
    if (c && id && Relay.isOnline()) Relay.publish(topicIn(c), { t: "leave", id: id }, uniq());
    Relay.stop();
    resetSession();
    updateJoinButton();
    renderEntry();
    if (msg) {
      setEntryNote(msg, true);
      UI.toast("Disconnected from the battle");
    }
  }

  /* ---------- Guest: incoming room + private messages ---------- */

  function cleanSnapPlayer(p) {
    if (!p || typeof p !== "object") return null;
    const id = typeof p.id === "string" ? p.id.slice(0, 40) : "";
    if (!id) return null;
    const st = p.status === "playing" || p.status === "solved" || p.status === "failed" ? p.status : "waiting";
    return {
      id: id,
      name: WW.Duel.cleanName(p.name, "Player"),
      score: Math.max(0, Math.floor(Number(p.score) || 0)),
      wins: Math.max(0, Math.floor(Number(p.wins) || 0)),
      status: st,
      guesses: Math.max(0, Math.min(MAX_GUESSES, Math.floor(Number(p.guesses) || 0))),
      solvedIn: p.solvedIn ? Math.max(1, Math.min(MAX_GUESSES, Math.floor(Number(p.solvedIn) || 1))) : null,
      roundPts: Math.max(0, Math.floor(Number(p.roundPts) || 0)),
      roundRank: p.roundRank ? Math.max(1, Math.min(MAX_PLAYERS, Math.floor(Number(p.roundRank) || 1))) : null,
      online: p.online !== false,
    };
  }

  function sanitizeSnap(raw) {
    if (!raw || typeof raw !== "object" || raw.v !== 1) return null;
    const ph = raw.phase;
    if (ph !== "lobby" && ph !== "playing" && ph !== "roundEnd" && ph !== "final") return null;
    const c = normalizeCode(raw.code);
    if (!validCode(c)) return null;
    const hostId = typeof raw.hostId === "string" ? raw.hostId.slice(0, 40) : "";
    const length = WW.Store.validLen(Number(raw.length)) ? Number(raw.length) : 4;
    const players = [];
    const rawPlayers = Array.isArray(raw.players) ? raw.players : [];
    for (let i = 0; i < rawPlayers.length && players.length < 24; i++) {
      const p = cleanSnapPlayer(rawPlayers[i]);
      if (!p) continue;
      let dup = false;
      for (let j = 0; j < players.length; j++) {
        if (players[j].id === p.id) {
          dup = true;
          break;
        }
      }
      if (!dup) players.push(p);
    }
    const out = {
      v: 1,
      code: c,
      hostId: hostId,
      hostName: WW.Duel.cleanName(raw.hostName, "Host"),
      phase: ph,
      length: length,
      round: Math.max(1, Math.min(9999, Math.floor(Number(raw.round) || 1))),
      rev: Math.max(0, Math.floor(Number(raw.rev) || 0)),
      max: MAX_PLAYERS,
      finishedRounds: Math.max(0, Math.min(9999, Math.floor(Number(raw.finishedRounds) || 0))),
      players: players,
      roundResult: null,
    };
    const rr = raw.roundResult;
    if (rr && typeof rr === "object" && typeof rr.answer === "string" && /^[a-z]{3,5}$/.test(rr.answer)) {
      const results = [];
      const list = Array.isArray(rr.results) ? rr.results : [];
      for (let i = 0; i < list.length && results.length < 24; i++) {
        const r = list[i];
        if (!r || typeof r !== "object") continue;
        const st = r.status === "solved" ? "solved" : "failed";
        results.push({
          id: typeof r.id === "string" ? r.id.slice(0, 40) : "",
          name: WW.Duel.cleanName(r.name, "Player"),
          status: st,
          guesses: Math.max(0, Math.min(MAX_GUESSES, Math.floor(Number(r.guesses) || 0))),
          solvedIn: st === "solved" ? Math.max(1, Math.min(MAX_GUESSES, Math.floor(Number(r.solvedIn) || 1))) : null,
          points: Math.max(0, Math.floor(Number(r.points) || 0)),
          rank: r.rank ? Math.max(1, Math.min(MAX_PLAYERS, Math.floor(Number(r.rank) || 1))) : null,
        });
      }
      out.roundResult = {
        round: Math.max(1, Math.min(9999, Math.floor(Number(rr.round) || 1))),
        length: rr.answer.length,
        answer: rr.answer,
        reason: rr.reason === "host-ended" ? "host-ended" : "all-finished",
        endedAt: Math.floor(Number(rr.endedAt) || 0),
        results: results,
      };
    }
    return out;
  }

  function onRoomMessage(msg) {
    if (!msg || typeof msg !== "object" || role !== "guest") return;
    const t = msg.t;
    if (t === "reject") {
      if (msg.id !== myId) return;
      const reason = msg.reason;
      const text =
        reason === "full"
          ? "That room is full (10 players)."
          : reason === "started"
            ? "That battle has already started. Ask the host to open a new room."
            : "That room is no longer open.";
      if (joining) joinFail(text);
      else if (snap) exitGuest(text);
      return;
    }
    if (t === "closed") {
      if (joining) joinFail("The host closed that room.");
      else if (snap) exitGuest("The host closed the room.");
      return;
    }
    if (t !== "room") return;
    const room = sanitizeSnap(msg.room);
    if (!room || room.code !== code) return;

    if (joining) {
      if (!findSnapPlayer(room, myId)) return; // wait until the host has added us
      joining = false;
      clearJoinTimers();
      updateJoinButton();
      els.battleJoinCode.value = "";
      snap = room;
      lastRev = room.rev;
      lastHostAt = Date.now();
      lastProbeAt = 0;
      setEntryNote("", false);
      startGuestTimers();
      applyRoom(room, null);
      if (earlySelf) {
        const es = earlySelf;
        earlySelf = null;
        applySelf(es);
      }
      return;
    }

    if (!snap) return;
    if (room.rev < lastRev) return;
    const prev = snap;
    lastRev = room.rev;
    snap = room;
    lastHostAt = Date.now();
    lastProbeAt = 0;
    if (prev.phase === room.phase && prev.round === room.round && prev.rev === room.rev) {
      // Same state, fresh presence flags only.
      if (view === "play") refreshPlayBar();
      else if (view === "lobby") renderLobbyList();
      return;
    }
    applyRoom(room, prev);
  }

  function resetOwnRound(status) {
    rows = [];
    typed = "";
    pending = null;
    busy = false;
    deferredRound = false;
    clearTimeout(ackTimer);
    ackTimer = 0;
    guestStatus = status || "waiting";
  }

  function applyRoom(room, prev) {
    const phase = room.phase;
    const prevPhase = prev ? prev.phase : "";
    const prevRound = prev ? prev.round : 0;
    if (phase === "lobby") {
      if (prevPhase !== "lobby") resetOwnRound("waiting");
      typed = "";
      pending = null;
      clearTimeout(ackTimer);
      ackTimer = 0;
      renderLobby();
      return;
    }
    if (phase === "playing") {
      if (prevPhase !== "playing" || prevRound !== room.round) {
        resetOwnRound("playing");
        roundSeen = room.round;
        renderPlay({ intro: true });
        return;
      }
      if (view === "play") updatePlayUI();
      else renderPlay({ intro: false });
      return;
    }
    if (phase === "roundEnd") {
      if (prevPhase !== "roundEnd" || prevRound !== room.round) {
        const me = findSnapPlayer(room, myId);
        if (me) guestStatus = me.status;
        typed = "";
        pending = null;
        clearTimeout(ackTimer);
        ackTimer = 0;
        if (busy) {
          deferredRound = true;
          return;
        }
        renderRound();
        return;
      }
      if (view === "round" && !busy) renderRound();
      return;
    }
    if (phase === "final") {
      typed = "";
      pending = null;
      clearTimeout(ackTimer);
      ackTimer = 0;
      if (busy) {
        busy = false;
        deferredRound = false;
      }
      if (view !== "final") renderFinal();
    }
  }

  function applySelf(msg) {
    if (role !== "guest" || !msg || typeof msg !== "object") return;
    if (joining || !snap) {
      earlySelf = msg;
      return;
    }
    const phase = msg.phase;
    if (phase === "lobby" || phase === "final") {
      guestStatus = phase === "lobby" ? (guestStatus === "playing" ? "waiting" : guestStatus) : guestStatus;
      return;
    }
    if (phase !== "playing") return;
    const round = Math.floor(Number(msg.round) || 0);
    if (round !== snap.round) return;
    const status = msg.status === "solved" || msg.status === "failed" || msg.status === "playing" ? msg.status : "playing";
    if (!pending) guestStatus = status;
    const list = [];
    const rawRows = Array.isArray(msg.rows) ? msg.rows : [];
    for (let i = 0; i < rawRows.length && list.length < MAX_GUESSES; i++) {
      const r = rawRows[i];
      if (!r || typeof r.word !== "string" || !Array.isArray(r.marks)) continue;
      const w = r.word.toLowerCase();
      if (w.length !== snap.length) continue;
      const m = [];
      let ok = true;
      for (let k = 0; k < snap.length; k++) {
        const v = Number(r.marks[k]);
        if (v !== 0 && v !== 1 && v !== 2) {
          ok = false;
          break;
        }
        m.push(v);
      }
      if (ok) list.push({ word: w, marks: m });
    }
    if (roundSeen !== snap.round) {
      roundSeen = snap.round;
      rows = [];
      typed = "";
      pending = null;
    }
    if (busy || pending) return; // an ack for our latest guess is on its way
    let same = list.length === rows.length;
    if (same) {
      for (let i = 0; i < list.length; i++) {
        if (rows[i].word !== list[i].word || rows[i].marks.join("") !== list[i].marks.join("")) {
          same = false;
          break;
        }
      }
    }
    guestStatus = status;
    if (!same) {
      rows = list;
      typed = "";
      clearTimeout(ackTimer);
      ackTimer = 0;
      if (view === "play") {
        buildPlayBoard(false);
        updatePlayUI();
      }
      return;
    }
    if (view === "play") updatePlayUI();
  }

  function requestSync() {
    if (role !== "guest" || !code) return;
    Relay.publish(topicIn(code), { t: "hello", id: myId, name: myName, v: 1 }, uniq());
  }

  function onPrivateMessage(msg) {
    if (role !== "guest" || !msg || typeof msg !== "object") return;
    lastHostAt = Date.now();
    lastProbeAt = 0;
    if (msg.t === "self") applySelf(msg);
    else if (msg.t === "marks") handleGuestMarks(msg);
    else if (msg.t === "err") handleGuestErr(msg);
  }

  function handleGuestErr(msg) {
    if (!snap) return;
    const round = Math.floor(Number(msg.round) || 0);
    const n = Math.floor(Number(msg.n) || -1);
    const word = typeof msg.word === "string" ? msg.word.toLowerCase() : "";
    if (round !== snap.round) {
      requestSync();
      return;
    }
    const wasPending = !!(pending && pending.round === round && pending.n === n && pending.word === word);
    if (wasPending) {
      pending = null;
      clearTimeout(ackTimer);
      ackTimer = 0;
    }
    const reason = msg.reason;
    if (reason === "invalid") {
      UI.toast("Not in word list");
      if (UI.rowEls[n]) UI.shakeRow(n);
    } else if (reason === "length") {
      UI.toast("Not enough letters");
      if (UI.rowEls[n]) UI.shakeRow(n);
    } else {
      if (reason === "notplaying" && wasPending) UI.toast("This round has finished");
      requestSync();
    }
    if (view === "play") updatePlayUI();
  }

  function handleGuestMarks(msg) {
    if (!snap || snap.phase !== "playing" || view !== "play") return;
    const round = Math.floor(Number(msg.round) || 0);
    const n = Math.floor(Number(msg.n) || -1);
    const word = typeof msg.word === "string" ? msg.word.toLowerCase() : "";
    if (round !== snap.round || round !== roundSeen) return;
    const rawMarks = Array.isArray(msg.marks) ? msg.marks : [];
    const marks = [];
    for (let i = 0; i < snap.length; i++) {
      const v = Number(rawMarks[i]);
      if (v !== 0 && v !== 1 && v !== 2) {
        requestSync();
        return;
      }
      marks.push(v);
    }
    if (rawMarks.length !== snap.length || word.length !== snap.length || !/^[a-z]+$/.test(word)) {
      requestSync();
      return;
    }
    if (pending && pending.round === round && pending.n === n && pending.word === word) {
      pending = null;
      clearTimeout(ackTimer);
      ackTimer = 0;
    }
    if (n === rows.length) {
      const status = msg.status === "solved" ? "solved" : msg.status === "failed" ? "failed" : "playing";
      acceptGuestGuess(n, word, marks, status);
    } else if (n === rows.length - 1 && rows[n] && rows[n].word === word) {
      // Duplicate delivery of a guess we already have.
      if (view === "play") updatePlayUI();
    } else {
      requestSync();
    }
  }

  async function acceptGuestGuess(n, word, marks, status) {
    rows.push({ word: word, marks: marks });
    typed = "";
    guestStatus = status;
    busy = true;
    UI.setTyped(n, word, false);
    refreshPlayBar();
    await UI.revealRow(n, marks, {});
    if (role !== "guest" || !snap) {
      busy = false;
      return;
    }
    UI.updateKeyboardFromGame(battleGame());
    if (status === "solved") {
      UI.winBounce(n);
      UI.confetti(UI.rowEls[n]);
    }
    busy = false;
    afterReveal();
  }

  function afterReveal() {
    if (!snap) return;
    if (deferredRound && snap.phase === "roundEnd") {
      deferredRound = false;
      renderRound();
      return;
    }
    if (view === "play" && snap.phase === "playing") updatePlayUI();
  }

  function showRoundOrDefer() {
    if (busy) {
      deferredRound = true;
      return;
    }
    deferredRound = false;
    renderRound();
  }

  /* ---------- DOM helpers ---------- */

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }

  function selfCount(me) {
    if (!me) return 0;
    return Array.isArray(me.guesses) ? me.guesses.length : Math.max(0, Number(me.guesses) || 0);
  }

  function statusMark(p) {
    if (!p) return "";
    if (p.status === "solved") return "✓";
    if (p.status === "failed") return "✕";
    const n = Math.min(MAX_GUESSES, selfCount(p));
    return n ? n + "/" + MAX_GUESSES : "·";
  }

  /* ---------- Rendering: shared panel switching ---------- */

  function showPanelView(id) {
    const ids = ["battleEntry", "battleLobbyView", "battleRoundView", "battleFinalView"];
    for (let i = 0; i < ids.length; i++) {
      const node = els[ids[i]];
      if (node) node.hidden = ids[i] !== id;
    }
  }

  function setEntryNote(text, isError) {
    entryNoteText = text || "";
    entryNoteError = !!text && !!isError;
    if (!els.battleEntryNote) return;
    els.battleEntryNote.textContent = entryNoteText || ENTRY_NOTE;
    els.battleEntryNote.classList.toggle("is-error", entryNoteError);
  }

  function updateJoinButton() {
    if (!els.btnBattleJoin) return;
    const busyJoin = !!joining;
    els.btnBattleJoin.disabled = busyJoin;
    els.btnBattleJoin.textContent = busyJoin ? "Joining…" : "Join room";
    if (els.btnBattleHost) els.btnBattleHost.disabled = busyJoin;
  }

  /* ---------- Rendering: entry ---------- */

  function renderEntry() {
    view = "entry";
    UI.setBattlePlay(false);
    UI.setBattlePanel(true);
    showPanelView("battleEntry");
    updateJoinButton();
    if (!els.battleHostName.value) els.battleHostName.value = readLS(NAME_KEY, "");
    if (!els.battleJoinName.value) els.battleJoinName.value = readLS(NAME_KEY, "");
    if (!Store.validLen(battleLen)) battleLen = 4;
    UI.setLengthUI(battleLen);
    setEntryNote(entryNoteText, entryNoteError);
  }

  /* ---------- Rendering: lobby ---------- */

  function renderLobbyList() {
    const list = els.battleList;
    if (!list || !snap) return;
    list.textContent = "";
    const players = snap.players || [];
    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      const li = el("li", "battle-player");
      li.classList.toggle("is-you", p.id === myId);
      li.classList.toggle("is-host", p.id === snap.hostId);
      if (!p.online) li.classList.add("is-offline");

      const av = el("span", "bp-avatar", initial(p.name));
      av.setAttribute("aria-hidden", "true");
      li.appendChild(av);

      const info = el("span", "bp-info");
      const name = el("span", "bp-name", p.name);
      if (p.id === myId) name.appendChild(el("em", "bp-badge bp-badge-you", "You"));
      if (p.id === snap.hostId) name.appendChild(el("em", "bp-badge bp-badge-host", "Host"));
      info.appendChild(name);
      let meta = p.online ? "Ready" : "Away";
      if (snap.phase !== "lobby" && (p.score || p.wins)) {
        meta += " · " + p.score + " pts · " + p.wins + (p.wins === 1 ? " win" : " wins");
      }
      info.appendChild(el("span", "bp-meta", meta));
      li.appendChild(info);

      const dot = el("span", "bp-dot");
      dot.setAttribute("aria-hidden", "true");
      if (!p.online) dot.title = "Away";
      li.appendChild(dot);
      list.appendChild(li);
    }
  }

  function renderLobby() {
    if (!snap) return;
    view = "lobby";
    UI.setBattlePlay(false);
    UI.setBattlePanel(true);
    showPanelView("battleLobbyView");
    UI.setLengthUI(snap.length);

    const waitCount = Math.max(0, 2 - snap.players.length);
    els.battleLobbyEyebrow.textContent = role === "host" ? "Your room" : "You're in";
    els.battleCodeText.textContent = snap.code;
    els.battleLobbySub.textContent =
      snap.length + "-letter words · Round " + snap.round + " · Race the same word, up to " + MAX_PLAYERS + " players";
    els.battleCount.textContent = snap.players.length + " / " + MAX_PLAYERS + " players";
    els.battleLenNote.textContent =
      role === "host"
        ? "Pick 3, 4 or 5 letters above — everyone plays the same length."
        : "The host picked " + snap.length + "-letter words. Only the host can change it.";
    if (els.btnBattleStart) {
      els.btnBattleStart.disabled = role !== "host" || snap.players.length < 2;
      els.btnBattleStart.textContent = role === "host" ? "Start battle" : "Waiting for host…";
    }
    if (els.btnBattleLeaveLobby) els.btnBattleLeaveLobby.textContent = role === "host" ? "Close room" : "Leave room";
    if (els.battleLobbyHint) {
      if (role === "host") {
        els.battleLobbyHint.textContent = waitCount
          ? "Waiting for at least one more player — share the room code above."
          : "Share the code above. Start when everyone's in — up to 10 players race the same word.";
      } else {
        els.battleLobbyHint.textContent = "You're in the lobby. The host starts the battle for everyone.";
      }
    }
    renderLobbyList();
  }

  /* ---------- Rendering: play ---------- */

  function buildPlayBoard(intro) {
    if (!snap) return;
    UI.buildBoard(battleGame(), { battle: true, intro: !!intro });
  }

  function renderPlay(opts) {
    const o = opts || {};
    if (!snap) return;
    view = "play";
    UI.setBattlePlay(true);
    UI.setTyped(0, "", false);
    UI.hideResult();
    UI.setKeyboardVisible(true);
    UI.setKeyboardLocked(false);
    UI.setLengthUI(snap.length);
    buildPlayBoard(!!o.intro);
    UI.updateKeyboardFromGame(battleGame());
    refreshPlayBar();
    updatePlayUI();
  }

  function updatePlayUI() {
    if (view !== "play" || !snap) return;
    UI.updateKeyboardFromGame(battleGame());
    UI.setKeyboardLocked(!canType());
    refreshPlayBar();
  }

  function refreshPlayBar() {
    if (view !== "play" || !snap) return;
    const me = role === "host" ? hostMe() : myRow();
    fillBattleBar(me, getRows().length);
  }

  function fillBattleBar(me, rowsNow) {
    if (!snap || !els.battleBar) return;
    els.battleBarCode.textContent = snap.code;
    els.battleBarRound.textContent = "Round " + snap.round + " · " + snap.length + " letters";

    const online = Relay.isOnline();
    const mine = me ? me.status : "waiting";
    const used = Math.max(selfCount(me), Math.max(0, Number(rowsNow) || 0));
    const alive = snap.players.filter(function (p) {
      return p.status === "playing";
    }).length;
    let status;
    if (!online) {
      status = "Reconnecting to the room…";
    } else if (mine === "solved") {
      status = "Solved in " + (me.solvedIn || used) + (alive > 0 ? " · waiting for the rest…" : " · round complete");
    } else if (mine === "failed") {
      status = "Out of tries" + (alive > 0 ? " · waiting for the rest…" : " · round complete");
    } else if (role === "guest" && pending) {
      status = "Checking " + pending.word.toUpperCase() + "…";
    } else if (roundFinishing) {
      status = "Everyone's done — revealing the word…";
    } else if (mine === "playing") {
      status = "Guess " + Math.min(MAX_GUESSES, used + 1) + " of " + MAX_GUESSES + " · " + alive + " still guessing";
    } else {
      status = "Waiting for the round to start…";
    }
    els.battleBarStatus.textContent = status;
    els.battleBar.classList.toggle("is-offline", !online);
    if (els.btnBattleBarAction) {
      els.btnBattleBarAction.textContent = role === "host" ? "End round" : "Leave";
      els.btnBattleBarAction.disabled = false;
    }

    // Player chips
    const wrap = els.battleChips;
    if (!wrap) return;
    wrap.textContent = "";
    for (let i = 0; i < snap.players.length; i++) {
      const p = snap.players[i];
      const chip = el("span", "bp-chip");
      chip.classList.toggle("is-you", p.id === myId);
      chip.classList.toggle("is-offline", !p.online);
      if (p.status === "solved") chip.classList.add("is-solved");
      else if (p.status === "failed") chip.classList.add("is-failed");
      if (p.id === snap.hostId) chip.classList.add("is-host");

      const av = el("span", "bp-avatar", initial(p.name));
      av.setAttribute("aria-hidden", "true");
      chip.appendChild(av);
      chip.appendChild(el("span", "bp-chip-name", p.name));
      const mark = el("span", "bp-mark", statusMark(p));
      mark.classList.add("bp-mark-" + (p.status || "waiting"));
      chip.appendChild(mark);
      chip.appendChild(el("span", "bp-pts", String(p.score || 0)));
      chip.title =
        p.name +
        (p.id === myId ? " (you)" : "") +
        " — " +
        (p.status === "solved"
          ? "solved in " + p.solvedIn
          : p.status === "failed"
            ? "out of tries"
            : p.status === "playing"
              ? "guessing (" + selfCount(p) + "/" + MAX_GUESSES + ")"
              : "waiting") +
        " · " +
        (p.score || 0) +
        " pts" +
        (p.online ? "" : " · away");
      wrap.appendChild(chip);
    }
  }

  /* ---------- Rendering: round results ---------- */

  function renderRound() {
    if (!snap) return;
    const rr = snap.roundResult;
    if (!rr) {
      if (snap.phase === "final") renderFinal();
      return;
    }
    view = "round";
    typed = "";
    pending = null;
    clearTimeout(ackTimer);
    ackTimer = 0;
    UI.setBattlePlay(false);
    UI.setBattlePanel(true);
    showPanelView("battleRoundView");
    UI.setLengthUI(snap.length);

    els.battleRoundEyebrow.textContent =
      "Round " + rr.round + " complete" + (rr.reason === "host-ended" ? " · ended by host" : "");
    els.battleAnswer.textContent = rr.answer.toUpperCase();
    const meaning = meaningOf(rr.answer);
    els.battleMeaning.textContent = meaning;
    els.battleMeaning.hidden = !meaning;

    const wrap = els.battleResults;
    wrap.textContent = "";
    const results = rr.results || [];
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      const row = el("li", "battle-result");
      row.classList.toggle("is-you", r.id === myId);
      if (r.status === "solved") row.classList.add("is-solved");
      if (r.rank === 1) row.classList.add("is-first");
      row.appendChild(el("span", "br-rank", r.rank ? String(r.rank) : "–"));
      const av = el("span", "bp-avatar", initial(r.name));
      av.setAttribute("aria-hidden", "true");
      row.appendChild(av);
      const info = el("span", "br-info");
      const nm = el("span", "br-name", r.name);
      if (r.id === myId) nm.appendChild(el("em", "bp-badge bp-badge-you", "You"));
      info.appendChild(nm);
      info.appendChild(
        el("span", "br-meta", r.status === "solved" ? "Solved in " + r.solvedIn + (r.solvedIn === 1 ? " guess" : " guesses") : "Out of tries")
      );
      row.appendChild(info);
      row.appendChild(el("span", "br-pts" + (r.points ? "" : " is-zero"), r.points ? "+" + r.points : "0"));
      wrap.appendChild(row);
    }

    const isHost = role === "host";
    els.btnBattleNext.hidden = !isHost;
    els.btnBattleEnd.hidden = !isHost;
    els.btnBattleRoundLeave.hidden = isHost;
    els.btnBattleNext.disabled = !isHost;
    els.btnBattleRoundLeave.textContent = "Leave battle";
    els.battleRoundHint.textContent = isHost
      ? "Next round picks a fresh word for everyone. End battle to show the final standings."
      : "Waiting for the host to start the next round or end the battle…";

    // Winner confetti (once per round, only for the player in first place).
    const me = isHost ? hostMe() : myRow();
    const key = rr.round + ":" + rr.endedAt;
    if (me && me.roundRank === 1 && lastConfettiKey !== key && !UI.reducedMotion()) {
      lastConfettiKey = key;
      UI.confetti(els.battleAnswer);
    }
  }

  /* ---------- Rendering: final standings ---------- */

  function renderFinal() {
    if (!snap) return;
    view = "final";
    typed = "";
    pending = null;
    clearTimeout(ackTimer);
    ackTimer = 0;
    UI.setBattlePlay(false);
    UI.setBattlePanel(true);
    showPanelView("battleFinalView");
    UI.setLengthUI(snap.length);

    const sorted = snap.players.slice().sort(function (a, b) {
      return (
        (b.score || 0) - (a.score || 0) ||
        (b.wins || 0) - (a.wins || 0) ||
        a.name.localeCompare(b.name) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      );
    });
    const rounds = snap.finishedRounds || 0;
    const champ = sorted[0];
    const topScore = champ ? champ.score || 0 : 0;
    const topWins = champ ? champ.wins || 0 : 0;
    const top = sorted.filter(function (p) {
      return (p.score || 0) === topScore && (p.wins || 0) === topWins;
    });
    const iWon = top.some(function (p) {
      return p.id === myId;
    });

    els.battleFinalEyebrow.textContent = "Battle complete · " + rounds + (rounds === 1 ? " round" : " rounds");
    let title;
    if (iWon) title = top.length > 1 ? "You share first place!" : "You win the battle!";
    else if (top.length > 1) title = champ.name + " and " + (top.length - 1) + " other" + (top.length > 2 ? "s" : "") + " share first place";
    else title = champ.name + " wins the battle!";
    els.battleFinalTitle.textContent = title;
    els.battleFinalTitle.classList.toggle("is-win", iWon);
    els.battleFinalSub.textContent =
      (rounds ? rounds + (rounds === 1 ? " round" : " rounds") + " played" : "No rounds played") +
      " · Points go to the fastest solvers each round.";

    const wrap = els.battleStandings;
    wrap.textContent = "";
    let lastScore = null;
    let lastWins = null;
    let lastRank = 0;
    for (let i = 0; i < sorted.length; i++) {
      const p = sorted[i];
      const tied = p.score === lastScore && p.wins === lastWins;
      const rank = tied ? lastRank : i + 1;
      lastScore = p.score;
      lastWins = p.wins;
      lastRank = rank;

      const row = el("li", "battle-stand");
      row.classList.toggle("is-you", p.id === myId);
      if (rank === 1) row.classList.add("is-first");
      if (!p.online) row.classList.add("is-offline");
      row.appendChild(el("span", "bs-rank", String(rank)));
      const av = el("span", "bp-avatar", initial(p.name));
      av.setAttribute("aria-hidden", "true");
      row.appendChild(av);
      const info = el("span", "bs-info");
      const nm = el("span", "bs-name", p.name);
      if (p.id === myId) nm.appendChild(el("em", "bp-badge bp-badge-you", "You"));
      if (p.id === snap.hostId) nm.appendChild(el("em", "bp-badge bp-badge-host", "Host"));
      info.appendChild(nm);
      info.appendChild(
        el("span", "bs-meta", (p.wins || 0) + (p.wins === 1 ? " round win" : " round wins") + (p.online ? "" : " · away"))
      );
      row.appendChild(info);
      row.appendChild(el("span", "bs-score", String(p.score || 0)));
      row.appendChild(el("span", "bs-unit", "pts"));
      wrap.appendChild(row);
    }

    const isHost = role === "host";
    els.btnBattleAgain.hidden = !isHost;
    els.btnBattleAgain.disabled = !isHost;
    els.btnBattleClose.textContent = isHost ? "Close room" : "Leave battle";
    els.battleFinalHint.textContent = isHost
      ? "Play again keeps everyone in the room and resets scores for a rematch. Close room disconnects everyone."
      : "The host can start a rematch. Leaving returns you to the battle entry screen.";
    if (iWon && !UI.reducedMotion() && lastConfettiKey !== "final:" + topScore + ":" + topWins + ":" + rounds) {
      lastConfettiKey = "final:" + topScore + ":" + topWins + ":" + rounds;
      UI.confetti(els.battleFinalTitle);
    }
  }

  /* ---------- Input ---------- */

  function handleLetter(ch) {
    if (!canType()) return;
    if (!/^[a-z]$/.test(ch)) return;
    const n = getRows().length;
    if (typed.length >= snap.length) {
      UI.nudgeRow(n);
      return;
    }
    typed += ch;
    UI.setTyped(n, typed, true);
  }

  function handleBackspace() {
    if (!canType()) return;
    if (!typed) return;
    typed = typed.slice(0, -1);
    UI.setTyped(getRows().length, typed, false);
  }

  async function hostSubmit() {
    if (role !== "host" || !hostRoom || !canType()) return;
    const p = hostMe();
    if (!p) return;
    const n = p.guesses.length;
    if (typed.length < hostRoom.length) {
      UI.toast("Not enough letters");
      UI.shakeRow(n);
      return;
    }
    const word = typed;
    if (!WW.Game.isValid(hostRoom.length, word)) {
      UI.toast("Not in word list");
      UI.shakeRow(n);
      return;
    }
    const res = hostApplyGuess(p, hostRoom.round, word, n);
    if (!res.ok) {
      if (res.reason === "notplaying" || res.reason === "stale") UI.toast("This round has finished");
      if (res.reason === "invalid") UI.toast("Not in word list");
      UI.shakeRow(n);
      refreshPlayBar();
      return;
    }
    // Keep the typed word visible in the row until the flip commits.
    UI.setTyped(n, word, false);
    busy = true;
    refreshPlayBar();
    await UI.revealRow(n, res.marks, {});
    if (role !== "host" || !hostRoom) {
      busy = false;
      return;
    }
    UI.updateKeyboardFromGame(battleGame());
    if (res.status === "solved") {
      UI.winBounce(n);
      UI.confetti(UI.rowEls[n]);
    }
    busy = false;
    typed = "";
    afterReveal();
  }

  function guestSubmit() {
    if (role !== "guest" || !snap || !canType()) return;
    const n = rows.length;
    if (typed.length < snap.length) {
      UI.toast("Not enough letters");
      UI.shakeRow(n);
      return;
    }
    const word = typed;
    if (!WW.Game.isValid(snap.length, word)) {
      UI.toast("Not in word list");
      UI.shakeRow(n);
      return;
    }
    pending = { round: snap.round, n: n, word: word };
    clearTimeout(ackTimer);
    ackTimer = setTimeout(function () {
      ackTimer = 0;
      if (role !== "guest" || !pending) return;
      pending = null;
      if (view === "play") updatePlayUI();
      UI.toast("Still waiting for the host… retrying");
      requestSync();
    }, ACK_MS);
    Relay.publish(topicIn(code), { t: "guess", id: myId, round: snap.round, n: n, word: word }, uniq());
    refreshPlayBar();
    UI.setKeyboardLocked(!canType());
  }

  function handleSubmit() {
    if (role === "host") hostSubmit();
    else if (role === "guest") guestSubmit();
  }

  /* ---------- Word length ---------- */

  function onLength(len) {
    if (!Store.validLen(len)) return;
    if (!role) {
      battleLen = len;
      UI.setLengthUI(len);
      return;
    }
    if (role === "guest") {
      UI.toast("Only the host can change the word length");
      UI.setLengthUI(snap ? snap.length : battleLen);
      return;
    }
    // host
    if (!hostRoom) return;
    if (hostRoom.phase !== "lobby") {
      UI.toast("Word length is locked once the battle starts");
      UI.setLengthUI(hostRoom.length);
      return;
    }
    if (hostRoom.length === len) {
      UI.setLengthUI(len);
      return;
    }
    hostRoom.length = len;
    battleLen = len;
    publishRoom(true);
    renderLobby();
  }

  /* ---------- Copy room code ---------- */

  async function copyCode(text) {
    const value = text || (snap && snap.code) || code || "";
    if (!value) return;
    let ok = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(value);
        ok = true;
      }
    } catch (e) {
      ok = false;
    }
    if (!ok) {
      try {
        const ta = document.createElement("textarea");
        ta.value = value;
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
    UI.toast(ok ? "Room code copied" : "Couldn't copy — select the code instead");
  }

  /* ---------- Button actions ---------- */

  function hostCloseAndEntry() {
    hostCloseNow();
    setEntryNote("", false);
    renderEntry();
    UI.toast("Room closed");
  }

  function guestLeaveAndEntry() {
    guestLeaveNow();
    setEntryNote("", false);
    renderEntry();
    UI.toast("You left the battle");
  }

  function confirmLeaveGuest(playing) {
    UI.askConfirm(
      {
        title: "Leave the battle?",
        text: playing
          ? "You'll leave the room and the round carries on without you."
          : "You'll leave the room and won't see the next rounds.",
        ok: "Leave battle",
      },
      guestLeaveAndEntry
    );
  }

  function onLobbyLeave() {
    if (role === "host") {
      if (hostRoom && hostRoom.players.length > 1) {
        UI.askConfirm(
          {
            title: "Close the room?",
            text: "This closes the room for everyone waiting in the lobby.",
            ok: "Close room",
          },
          hostCloseAndEntry
        );
      } else {
        hostCloseAndEntry();
      }
      return;
    }
    if (role === "guest") guestLeaveAndEntry();
  }

  function onBarAction() {
    if (role === "host") {
      if (!hostRoom || hostRoom.phase !== "playing") return;
      UI.askConfirm(
        {
          title: "End this round?",
          text: "The round stops now and everyone sees the answer. Players still guessing score nothing.",
          ok: "End round",
        },
        hostEndRoundNow
      );
    } else if (role === "guest") {
      confirmLeaveGuest(true);
    }
  }

  function onFinalClose() {
    if (role === "host") {
      UI.askConfirm(
        {
          title: "Close the room?",
          text: "This ends the battle for everyone and disconnects all players.",
          ok: "Close room",
        },
        hostCloseAndEntry
      );
    } else if (role === "guest") {
      UI.askConfirm(
        {
          title: "Leave the battle?",
          text: "You'll leave the room and return to the battle entry screen.",
          ok: "Leave battle",
        },
        guestLeaveAndEntry
      );
    }
  }

  /* ---------- Relay message routing ---------- */

  function onRelayMessage(msg) {
    if (!msg || typeof msg !== "object" || !role || !code) return;
    const data = msg.data;
    const topic = msg.topic;
    if (!data || typeof data !== "object" || typeof topic !== "string") return;
    if (role === "host") {
      if (topic === topicIn(code)) onGuestMessage(data);
    } else if (role === "guest") {
      if (topic === topicRoom(code)) onRoomMessage(data);
      else if (topic === topicUser(code, myId)) onPrivateMessage(data);
    }
  }

  function onPageHide() {
    if (role === "host" && hostRoom) {
      try {
        Relay.publish(topicRoom(code), { t: "closed" }, uniq());
      } catch (e) {
        /* ignore */
      }
    } else if (role === "guest" && code && myId) {
      try {
        Relay.publish(topicIn(code), { t: "leave", id: myId }, uniq());
      } catch (e) {
        /* ignore */
      }
    }
  }

  /* ---------- Open / init / export ---------- */

  function open() {
    if (!role) {
      renderEntry();
      return;
    }
    if (joining) {
      view = "entry";
      UI.setBattlePlay(false);
      UI.setBattlePanel(true);
      showPanelView("battleEntry");
      updateJoinButton();
      UI.setLengthUI(battleLen);
      return;
    }
    if (!snap) {
      renderEntry();
      return;
    }
    if (snap.phase === "playing") {
      renderPlay({ intro: false });
    } else if (snap.phase === "lobby") {
      renderLobby();
    } else if (snap.phase === "roundEnd") {
      if (snap.roundResult) renderRound();
      else renderFinal();
    } else {
      renderFinal();
    }
  }

  function init() {
    const ids = [
      "battleEntry", "battleLobbyView", "battleRoundView", "battleFinalView",
      "battleHostName", "btnBattleHost", "battleJoinName", "battleJoinCode", "btnBattleJoin",
      "battleEntryNote", "battleLobbyEyebrow", "battleCodeBig", "battleCodeText", "battleLobbySub",
      "battleCount", "battleLenNote", "battleList", "btnBattleStart", "battleLobbyHint",
      "btnBattleLeaveLobby", "battleRoundEyebrow", "battleAnswer", "battleMeaning", "battleResults",
      "btnBattleEnd", "btnBattleNext", "btnBattleRoundLeave", "battleRoundHint",
      "battleFinalEyebrow", "battleFinalTitle", "battleFinalSub", "battleStandings",
      "btnBattleClose", "btnBattleAgain", "battleFinalHint", "battleCodeBtn", "battleBarCode",
      "battleBarRound", "battleBarStatus", "battleChips", "btnBattleBarAction",
      "battleScreen", "battleBar",
    ];
    for (let i = 0; i < ids.length; i++) els[ids[i]] = document.getElementById(ids[i]);

    const loaded = Store.load();
    battleLen = loaded && loaded.settings && Store.validLen(loaded.settings.length) ? loaded.settings.length : 4;

    if (els.battleHostName && !els.battleHostName.value) els.battleHostName.value = readLS(NAME_KEY, "");
    if (els.battleJoinName && !els.battleJoinName.value) els.battleJoinName.value = readLS(NAME_KEY, "");

    if (els.btnBattleHost) els.btnBattleHost.addEventListener("click", hostCreate);
    if (els.btnBattleJoin) els.btnBattleJoin.addEventListener("click", guestJoin);
    if (els.battleHostName) {
      els.battleHostName.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter") {
          ev.preventDefault();
          hostCreate();
        }
      });
    }
    if (els.battleJoinName) {
      els.battleJoinName.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter") {
          ev.preventDefault();
          guestJoin();
        }
      });
    }
    if (els.battleJoinCode) {
      els.battleJoinCode.addEventListener("input", function () {
        const pos = els.battleJoinCode.selectionStart;
        const raw = els.battleJoinCode.value;
        const next = normalizeCode(raw);
        if (next !== raw) {
          els.battleJoinCode.value = next;
          try {
            const p = Math.min(next.length, pos == null ? next.length : pos);
            els.battleJoinCode.setSelectionRange(p, p);
          } catch (e) {
            /* ignore */
          }
        }
      });
      els.battleJoinCode.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter") {
          ev.preventDefault();
          guestJoin();
        }
      });
    }
    if (els.battleCodeBig) {
      els.battleCodeBig.addEventListener("click", function () {
        copyCode(snap && snap.code);
      });
    }
    if (els.battleCodeBtn) {
      els.battleCodeBtn.addEventListener("click", function () {
        copyCode(snap && snap.code);
      });
    }
    if (els.btnBattleStart) {
      els.btnBattleStart.addEventListener("click", function () {
        hostStart();
      });
    }
    if (els.btnBattleLeaveLobby) els.btnBattleLeaveLobby.addEventListener("click", onLobbyLeave);
    if (els.btnBattleEnd) {
      els.btnBattleEnd.addEventListener("click", function () {
        hostEndBattle();
      });
    }
    if (els.btnBattleNext) {
      els.btnBattleNext.addEventListener("click", function () {
        hostNextRound();
      });
    }
    if (els.btnBattleRoundLeave) {
      els.btnBattleRoundLeave.addEventListener("click", function () {
        confirmLeaveGuest(false);
      });
    }
    if (els.btnBattleClose) els.btnBattleClose.addEventListener("click", onFinalClose);
    if (els.btnBattleAgain) {
      els.btnBattleAgain.addEventListener("click", function () {
        hostPlayAgain();
      });
    }
    if (els.btnBattleBarAction) els.btnBattleBarAction.addEventListener("click", onBarAction);

    Relay.setHandlers({
      onOnline: onRelayOnline,
      onOffline: onRelayOffline,
      onMessage: onRelayMessage,
    });

    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("beforeunload", onPageHide);
    setEntryNote("", false);
  }

  WW.Battle = {
    init: init,
    open: open,
    exit: exit,
    isActive: isActive,
    isHost: function () {
      return role === "host";
    },
    canType: canType,
    handleLetter: handleLetter,
    handleBackspace: handleBackspace,
    handleSubmit: handleSubmit,
    onLength: onLength,
  };
})();
