// Wordwell — GitHub sync.
// Pulls data.json, merges it with local state (Store.merge), pushes the result.
// Every guess, finish, new game, manual sync and app open runs this flow.
(function () {
  "use strict";

  const WW = (window.WW = window.WW || {});
  const K_TOKEN = "wordwell.token.v1";
  const K_REPO = "wordwell.repo.v1";
  const K_LAST = "wordwell.lastSync.v1";
  const NAME = "data.json";
  const MAX_ATTEMPTS = 4;

  const conf = window.WW_CONFIG || {};
  const apiBase = String(conf.apiBase || "https://api.github.com").replace(/\/+$/, "");
  const defaults = conf.repo || { owner: "", name: "", branch: "main" };

  let token = "";
  let repo = {
    owner: defaults.owner || "",
    name: defaults.name || "",
    branch: defaults.branch || "main",
    path: NAME,
  };
  let hooks = null;
  let status = "off"; // off | idle | syncing | synced | error
  let error = null;
  let lastSyncedAt = null;
  let inflight = null;
  let again = false;
  let againReason = null;
  let againQuiet = false;
  let retryTimer = null;
  let retryDelay = 4000;
  let onlineBound = false;

  function readStore(key) {
    try {
      return localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  }

  (function restore() {
    token = readStore(K_TOKEN) || "";
    lastSyncedAt = readStore(K_LAST) || null;
    try {
      const saved = JSON.parse(readStore(K_REPO) || "null");
      if (saved && saved.owner && saved.name) {
        repo = {
          owner: String(saved.owner),
          name: String(saved.name),
          branch: String(saved.branch || "main"),
          path: NAME,
        };
      }
    } catch (e) {
      /* keep config defaults */
    }
    if (token) status = "idle";
  })();

  function writeStore(key, value) {
    try {
      if (value === null || value === undefined) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch (e) {
      /* storage unavailable — sync still works for this session */
    }
  }

  /* ---------- Errors ---------- */

  function SyncError(message, opts) {
    const o = opts || {};
    this.name = "SyncError";
    this.message = message;
    this.status = o.status || 0;
    this.retryable = !!o.retryable;
    this.conflict = !!o.conflict;
    this.auth = !!o.auth;
  }
  SyncError.prototype = Object.create(Error.prototype);
  SyncError.prototype.constructor = SyncError;

  function offlineError() {
    return new SyncError("You appear to be offline. Your data is saved on this device and will sync when the connection is back.", {
      retryable: true,
    });
  }

  /* ---------- Base64 helpers ---------- */

  function b64encode(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function b64decode(b64) {
    const bin = atob(String(b64).replace(/\s+/g, ""));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  /* ---------- GitHub REST helpers ---------- */

  function headers(t) {
    return {
      Accept: "application/vnd.github+json",
      Authorization: "Bearer " + t,
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    };
  }

  function contentsPath(r) {
    const segments = String(r.path || NAME)
      .split("/")
      .filter(Boolean)
      .map(encodeURIComponent)
      .join("/");
    return "/repos/" + encodeURIComponent(r.owner) + "/" + encodeURIComponent(r.name) + "/contents/" + segments;
  }

  async function request(method, path, options) {
    const o = options || {};
    const authToken = o.auth !== undefined ? o.auth : token;
    const payload = o.body === undefined ? undefined : JSON.stringify(o.body);
    const init = {
      method: method,
      headers: headers(authToken),
      cache: "no-store",
    };
    if (payload !== undefined) {
      init.body = payload;
      // Let an in-flight push survive the tab closing, as long as it is small.
      if (method === "PUT" && payload.length < 48000) init.keepalive = true;
    }

    let res;
    try {
      res = await fetch(apiBase + path, init);
    } catch (e) {
      throw offlineError();
    }

    if (res.ok) {
      if (res.status === 204) return {};
      return res.json().catch(function () {
        return {};
      });
    }

    let apiMessage = "";
    try {
      const data = await res.json();
      if (data && typeof data.message === "string") apiMessage = data.message;
    } catch (e) {
      /* ignore body */
    }

    if (res.status === 404 && o.allow404) return { __notFound: true };

    if (res.status === 401) {
      throw new SyncError("GitHub rejected the token. It may be expired, revoked or mistyped.", { status: 401, auth: true });
    }
    if (res.status === 403) {
      const remaining = res.headers.get("x-ratelimit-remaining");
      if (remaining === "0") {
        throw new SyncError("GitHub's API rate limit was reached. Wordwell will retry shortly.", { status: 403, retryable: true });
      }
      throw new SyncError("The token cannot write to this repository. Give it Contents: Read and write access.", {
        status: 403,
        auth: true,
      });
    }
    if (res.status === 404) {
      throw new SyncError("Repository not found, or the token has no access to it. Check the repository name and permissions.", {
        status: 404,
        auth: true,
      });
    }
    if (res.status === 409 || (res.status === 422 && /\bsha\b/i.test(apiMessage))) {
      throw new SyncError("The file changed on GitHub while saving. Retrying with the latest version.", {
        status: res.status,
        conflict: true,
      });
    }
    if (res.status === 422) {
      throw new SyncError("GitHub could not save the file: " + (apiMessage || "unknown reason"), { status: 422 });
    }
    throw new SyncError("GitHub request failed (" + res.status + ")" + (apiMessage ? ": " + apiMessage : ""), {
      status: res.status,
      retryable: res.status >= 500 || res.status === 429,
    });
  }

  async function verify(targetRepo, targetToken) {
    const info = await request(
      "GET",
      "/repos/" + encodeURIComponent(targetRepo.owner) + "/" + encodeURIComponent(targetRepo.name),
      { auth: targetToken }
    );
    if (info.private !== true) {
      throw new SyncError(
        "This repository is public. Saved games must go in a private repository so other people cannot read them. Make the repository private, or create a private one called " +
          "wordwell-data and connect to that.",
        { status: 403, auth: true }
      );
    }
    if (info.permissions && info.permissions.push === false) {
      throw new SyncError("This token can read the repository but cannot write. Give it Contents: Read and write.", {
        status: 403,
        auth: true,
      });
    }
    return {
      branch: typeof info.default_branch === "string" && info.default_branch ? info.default_branch : targetRepo.branch || "main",
      fullName: info.full_name || targetRepo.owner + "/" + targetRepo.name,
    };
  }

  async function pullFile() {
    const sep = "?";
    const path = contentsPath(repo) + sep + "ref=" + encodeURIComponent(repo.branch) + "&t=" + Date.now();
    const r = await request("GET", path, { allow404: true });
    if (!r || r.__notFound || !r.content) return { data: null, sha: null, missing: !!(r && r.__notFound) };
    if (r.encoding && r.encoding !== "base64") {
      throw new SyncError("GitHub returned data.json in an unexpected encoding.", {});
    }
    let parsed = null;
    try {
      parsed = JSON.parse(b64decode(r.content));
    } catch (e) {
      parsed = null; // unreadable file — it will be repaired with merged local data
    }
    return { data: parsed, sha: r.sha || null, missing: false };
  }

  async function pushFile(state, baseSha, reason) {
    const body = {
      message: "wordwell: sync (" + (reason || "manual") + ")",
      content: b64encode(JSON.stringify(state, null, 2) + "\n"),
      branch: repo.branch,
    };
    if (baseSha) body.sha = baseSha;
    const r = await request("PUT", contentsPath(repo), { body: body });
    return (r && r.content && r.content.sha) || null;
  }

  /* ---------- Orchestration ---------- */

  function getInfo() {
    return {
      connected: !!token,
      status: status,
      error: error,
      lastSyncedAt: lastSyncedAt,
      repo: { owner: repo.owner, name: repo.name, branch: repo.branch, path: repo.path },
    };
  }

  function notify() {
    if (hooks && typeof hooks.onStatus === "function") {
      try {
        hooks.onStatus(getInfo());
      } catch (e) {
        console.error("[wordwell] status handler failed", e);
      }
    }
  }

  function setStatus(next) {
    status = next;
    notify();
  }

  function clearRetry() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function scheduleRetry() {
    clearRetry();
    const delay = retryDelay;
    retryDelay = Math.min(60000, Math.round(retryDelay * 1.8));
    retryTimer = setTimeout(function () {
      retryTimer = null;
      if (token) sync("retry");
    }, delay);
  }

  function friendly(e) {
    if (e && e.message) return e.message;
    return "Sync failed unexpectedly.";
  }

  async function runSync(reason, quiet) {
    try {
      if (!quiet) setStatus("syncing");
      let done = false;
      for (let attempt = 0; attempt < MAX_ATTEMPTS && !done; attempt++) {
        const remote = await pullFile();
        const local = hooks.getState();
        const remoteState = remote.data ? WW.Store.sanitize(remote.data) : null;
        const merged = WW.Store.merge(local, remoteState);

        if (!WW.Store.sameState(local, merged)) {
          hooks.setState(merged, { source: "sync", reason: reason });
        }

        const sameAsRemote = remoteState ? WW.Store.sameState(merged, remoteState) : false;
        if (!sameAsRemote) {
          try {
            await pushFile(merged, remote.sha, reason);
          } catch (e) {
            if (e && e.conflict && attempt < MAX_ATTEMPTS - 1) continue;
            throw e;
          }
        }
        done = true;
      }
      if (!done) throw new SyncError("Could not save the latest data because data.json kept changing. Try again.", {});

      lastSyncedAt = new Date().toISOString();
      error = null;
      retryDelay = 4000;
      writeStore(K_LAST, lastSyncedAt);
      setStatus("synced");
    } catch (e) {
      error = friendly(e);
      setStatus("error");
      if (e && e.retryable) scheduleRetry();
    }
  }

  /**
   * Pull → merge → push. Never rejects; inspect getInfo().status for the result.
   * Calls made while a sync is running are coalesced into one follow-up run.
   */
  function sync(reason, opts) {
    const quiet = !!(opts && opts.quiet);
    if (!token) {
      setStatus("off");
      return Promise.resolve();
    }
    if (inflight) {
      if (!again) {
        again = true;
        againReason = reason || "manual";
        againQuiet = quiet;
      } else {
        againQuiet = againQuiet && quiet;
      }
      return inflight;
    }
    clearRetry();
    if (!quiet) {
      error = null;
      setStatus("syncing");
    }
    const r = reason || "manual";
    inflight = runSync(r, quiet).then(function () {
      inflight = null;
      if (again && token) {
        const r2 = againReason || "manual";
        const q2 = againQuiet;
        again = false;
        againReason = null;
        againQuiet = false;
        sync(r2, { quiet: q2 });
      }
    });
    return inflight;
  }

  function parseRepoInput(input) {
    let s = String(input || "").trim();
    s = s.replace(/^https?:\/\/(www\.)?github\.com\//i, "");
    s = s.replace(/^git@github\.com:/i, "");
    s = s.replace(/\.git$/i, "");
    s = s.replace(/^\/+|\/+$/g, "");
    const parts = s.split("/").filter(Boolean);
    if (parts.length < 2 || !/^[A-Za-z0-9_.-]+$/.test(parts[0]) || !/^[A-Za-z0-9_.-]+$/.test(parts[1])) {
      throw new SyncError("Enter the repository as owner/name, for example Aarson13/wordwell-data.", {});
    }
    return { owner: parts[0], name: parts[1] };
  }

  async function connect(options) {
    const parsed = parseRepoInput(options.repo);
    const tok = String(options.token || "").trim();
    if (!tok) throw new SyncError("Paste a GitHub access token to connect.", {});

    if (inflight) {
      try {
        await inflight;
      } catch (e) {
        /* ignore */
      }
    }
    const target = { owner: parsed.owner, name: parsed.name, branch: repo.branch || "main", path: NAME };
    const info = await verify(target, tok);

    clearRetry();
    token = tok;
    repo = { owner: parsed.owner, name: parsed.name, branch: info.branch, path: NAME };
    error = null;
    again = false;
    writeStore(K_TOKEN, token);
    writeStore(K_REPO, JSON.stringify(repo));
    setStatus("idle");
    await sync("connect");
    return getInfo();
  }

  async function disconnect() {
    if (inflight) {
      try {
        await inflight;
      } catch (e) {
        /* ignore */
      }
    }
    clearRetry();
    token = "";
    error = null;
    again = false;
    lastSyncedAt = null;
    writeStore(K_TOKEN, null);
    writeStore(K_LAST, null);
    setStatus("off");
    return getInfo();
  }

  function init(h) {
    hooks = h;
    if (!onlineBound) {
      onlineBound = true;
      window.addEventListener("online", function () {
        if (token) sync("online");
      });
    }
    notify();
  }

  WW.Sync = {
    init: init,
    sync: sync,
    connect: connect,
    disconnect: disconnect,
    getInfo: getInfo,
    isConnected: function () {
      return !!token;
    },
    isBusy: function () {
      return !!inflight;
    },
    _debug: {
      merge: function (a, b) {
        return WW.Store.merge(a, b);
      },
    },
  };
})();
