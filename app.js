/* ============================================================
   Speed HUD — live internet speed PWA
   Measures real throughput against Cloudflare's public speed
   endpoints (speed.cloudflare.com) with CORS. Everything else
   (settings, usage history, test results) stays on-device.
   ============================================================ */
(function () {
  "use strict";

  // ------------------------------------------------------------
  // 0. Tiny helpers
  // ------------------------------------------------------------
  var CF_DOWN = "https://speed.cloudflare.com/__down?bytes=";
  var CF_UP = "https://speed.cloudflare.com/__up";
  var CF_META = "https://speed.cloudflare.com/meta";

  function now() { return performance.now(); }
  function sleep(ms) { return new Promise(function (res) { setTimeout(res, ms); }); }
  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
  function pad2(n) { return n < 10 ? "0" + n : "" + n; }
  function $(id) { return document.getElementById(id); }
  function each(sel, fn) { Array.prototype.forEach.call(document.querySelectorAll(sel), fn); }

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function makeAbortError() {
    var e = new Error("Aborted");
    e.name = "AbortError";
    return e;
  }

  // ------------------------------------------------------------
  // 1. Formatting (decimal units — same as Mac SpeedHUD: 1 MB = 1e6 bytes)
  // ------------------------------------------------------------
  var UNITS = {
    mbytes: {
      label: "MB/s",
      scales: [0.2, 0.4, 1, 2, 4, 10, 20, 40, 100, 200, 400, 1000],
      defaultIndex: 2,
      fromBps: function (bps) { return bps / 1e6; }
    },
    mbps: {
      label: "Mbps",
      scales: [2, 4, 10, 20, 40, 100, 200, 400, 1000, 2000, 4000, 10000],
      defaultIndex: 2,
      fromBps: function (bps) { return bps * 8 / 1e6; }
    }
  };

  function unitDef() { return UNITS[settings.units] || UNITS.mbytes; }
  function baseValue(bps) { return unitDef().fromBps(Math.max(0, bps || 0)); }

  // { value, unit } for the big gauge readout.
  function speedParts(bps, units) {
    units = units || settings.units;
    var def = UNITS[units] || UNITS.mbytes;
    if (!isFinite(bps) || bps <= 0) return { value: "--", unit: def.label };
    if (units === "mbps") {
      var m = bps * 8 / 1e6;
      if (m >= 100) return { value: m.toFixed(0), unit: "Mbps" };
      if (m >= 1) return { value: m.toFixed(1), unit: "Mbps" };
      return { value: (m * 1000).toFixed(0), unit: "Kbps" };
    }
    var v = bps / 1e6;
    if (v >= 100) return { value: v.toFixed(0), unit: "MB/s" };
    if (v >= 1) return { value: v.toFixed(1), unit: "MB/s" };
    if (v >= 0.001) return { value: (v * 1000).toFixed(0), unit: "KB/s" };
    return { value: "0", unit: "KB/s" };
  }

  function formatSpeed(bps, units) {
    var p = speedParts(bps, units);
    return p.value + " " + p.unit;
  }

  function formatBytes(bytes) {
    bytes = Math.max(0, Number(bytes) || 0);
    if (bytes >= 1e12) return (bytes / 1e12).toFixed(2) + " TB";
    if (bytes >= 1e9) return (bytes / 1e9).toFixed(2) + " GB";
    if (bytes >= 1e6) return (bytes / 1e6).toFixed(1) + " MB";
    if (bytes >= 1e3) return (bytes / 1e3).toFixed(0) + " KB";
    return Math.round(bytes) + " B";
  }

  function formatTick(v) {
    if (v >= 100) return String(Math.round(v));
    if (v >= 10) return (Math.round(v * 10) / 10).toString();
    if (v >= 1) return (Math.round(v * 100) / 100).toString();
    return (Math.round(v * 1000) / 1000).toString();
  }

  function formatMs(ms) {
    if (!isFinite(ms) || ms <= 0) return "--";
    if (ms >= 10) return String(Math.round(ms));
    return (Math.round(ms * 10) / 10).toFixed(1);
  }

  // ------------------------------------------------------------
  // 2. Dates
  // ------------------------------------------------------------
  var DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  var MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  function dayKey(d) {
    d = d || new Date();
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
  }
  function monthKey(d) {
    d = d || new Date();
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1);
  }
  function parseDayKey(key) {
    var p = String(key).split("-");
    return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
  }
  function dayLabel(key) {
    var d = parseDayKey(key);
    return DAY_NAMES[d.getDay()] + " " + d.getDate() + " " + MONTH_NAMES[d.getMonth()];
  }
  function monthLabel(key) {
    var p = String(key).split("-");
    return MONTH_NAMES[Number(p[1]) - 1] + " " + p[0];
  }
  function timeLabel(ts) {
    var d = new Date(ts);
    return pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }
  function lastNDayKeys(n) {
    var out = [];
    var base = new Date();
    base.setHours(12, 0, 0, 0);
    for (var i = n - 1; i >= 0; i--) {
      var d = new Date(base.getTime() - i * 86400000);
      out.push(dayKey(d));
    }
    return out;
  }

  // ------------------------------------------------------------
  // 3. Storage
  // ------------------------------------------------------------
  var KEY_SETTINGS = "speedhud.settings.v1";
  var KEY_USAGE = "speedhud.usage.v1";
  var KEY_TESTS = "speedhud.tests.v1";
  var KEY_TIP = "speedhud.tip.v1";

  var LS = {
    get: function (key, fallback) {
      try {
        var raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
      } catch (e) { return fallback; }
    },
    set: function (key, value) {
      try { localStorage.setItem(key, JSON.stringify(value)); return true; }
      catch (e) { return false; }
    }
  };

  var DEFAULT_SETTINGS = { units: "mbytes", wake: true, autoLive: true };
  var settings = (function () {
    var saved = LS.get(KEY_SETTINGS, null) || {};
    var s = {};
    for (var k in DEFAULT_SETTINGS) {
      s[k] = (typeof saved[k] === typeof DEFAULT_SETTINGS[k]) ? saved[k] : DEFAULT_SETTINGS[k];
    }
    return s;
  })();
  function saveSettings() { LS.set(KEY_SETTINGS, settings); }

  // ------------------------------------------------------------
  // 4. Data usage store (only what Speed HUD's own probes transfer)
  // ------------------------------------------------------------
  var usage = {
    days: (function () {
      var saved = LS.get(KEY_USAGE, null);
      return (saved && saved.days && typeof saved.days === "object") ? saved.days : {};
    })(),
    session: { rx: 0, tx: 0 },
    saveTimer: 0,

    prune: function () {
      var keys = Object.keys(this.days).sort();
      while (keys.length > 400) {
        delete this.days[keys.shift()];
      }
    },
    add: function (rx, tx) {
      rx = Math.max(0, Math.round(rx || 0));
      tx = Math.max(0, Math.round(tx || 0));
      if (!rx && !tx) return;
      var key = dayKey();
      var d = this.days[key];
      if (!d) {
        d = { rx: 0, tx: 0 };
        this.days[key] = d;
        this.prune();
      }
      d.rx += rx;
      d.tx += tx;
      this.session.rx += rx;
      this.session.tx += tx;
      this.scheduleSave();
      if (typeof onUsageChanged === "function") onUsageChanged();
    },
    day: function (key) {
      var d = this.days[key || dayKey()];
      return d ? d : { rx: 0, tx: 0 };
    },
    month: function (key) {
      key = key || monthKey();
      var rx = 0, tx = 0;
      for (var k in this.days) {
        if (k.indexOf(key) === 0) {
          rx += this.days[k].rx || 0;
          tx += this.days[k].tx || 0;
        }
      }
      return { rx: rx, tx: tx };
    },
    scheduleSave: function () {
      var self = this;
      if (this.saveTimer) return;
      this.saveTimer = setTimeout(function () {
        self.saveTimer = 0;
        self.save();
      }, 1200);
    },
    save: function () { LS.set(KEY_USAGE, { days: this.days }); },
    reset: function () {
      this.days = {};
      this.session = { rx: 0, tx: 0 };
      this.save();
    }
  };

  var savedTests = LS.get(KEY_TESTS, []);
  var state = {
    tab: "live",
    tests: Array.isArray(savedTests) ? savedTests.slice(0, 12) : [],
    wakeLock: null,
    wakePending: false,
    resumeLiveOnVisible: false,
    net: { meta: null, online: navigator.onLine !== false },
    deferredInstall: null
  };

  // ------------------------------------------------------------
  // 5. Network probes (Cloudflare speed endpoints, CORS enabled)
  //    Every probe accounts the bytes it really transferred in `usage`.
  // ------------------------------------------------------------
  function makePayload(bytes) {
    bytes = Math.max(1, Math.round(bytes));
    var out = new Uint8Array(bytes);
    var chunk = Math.min(bytes, 65536);
    var block = new Uint8Array(chunk);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(block);
    } else {
      for (var i = 0; i < chunk; i++) block[i] = (Math.random() * 256) | 0;
    }
    for (var off = 0; off < bytes; off += chunk) {
      var len = Math.min(chunk, bytes - off);
      out.set(len === chunk ? block : block.subarray(0, len), off);
    }
    return out;
  }

  /**
   * Streams a download from Cloudflare for up to opts.durationMs (+graceMs).
   * Resolves { bps, bytes, ttfb, duration, aborted }. Bps = end-to-end goodput.
   */
  function downloadProbe(opts) {
    opts = opts || {};
    var wantBytes = Math.max(0, Math.round(opts.bytes || 0));
    var ctrl = new AbortController();
    var timedOut = false;
    var timer = 0;
    var onAbort = null;
    var got = 0;
    var t0 = now();
    var lastT = t0;
    var ttfb = 0;

    if (opts.signal) {
      onAbort = function () { try { ctrl.abort(); } catch (e) {} };
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }
    if (opts.durationMs > 0) {
      timer = setTimeout(function () {
        timedOut = true;
        try { ctrl.abort(); } catch (e) {}
      }, opts.durationMs + (opts.graceMs || 0));
    }

    function cleanup() {
      if (timer) { clearTimeout(timer); timer = 0; }
      if (opts.signal && onAbort) opts.signal.removeEventListener("abort", onAbort);
    }
    function finish(extra) {
      cleanup();
      if (got > 0) usage.add(got, 0);
      var duration = Math.max(1, lastT - t0);
      return {
        bps: got * 1000 / duration,
        bytes: got,
        ttfb: ttfb,
        duration: duration,
        aborted: !!(extra && extra.aborted)
      };
    }

    return new Promise(function (resolve, reject) {
      var finished = false;
      function ok(extra) { if (finished) return; finished = true; resolve(finish(extra)); }
      function fail(err) {
        if (finished) return;
        finished = true;
        cleanup();
        if (got > 0) usage.add(got, 0);
        reject(err);
      }

      (async function () {
        var res;
        try {
          res = await fetch(CF_DOWN + wantBytes, { cache: "no-store", mode: "cors", signal: ctrl.signal });
        } catch (err) {
          if (timedOut) { ok({ aborted: true }); return; }
          fail(err); return;
        }
        ttfb = now() - t0;
        if (!res.ok) { fail(new Error("HTTP " + res.status)); return; }
        if (opts.onFirstByte) { try { opts.onFirstByte(ttfb); } catch (e) {} }

        var lastUi = 0;
        function report(force) {
          if (!opts.onProgress) return;
          var t = now();
          if (!force && t - lastUi < 90) return;
          lastUi = t;
          try { opts.onProgress(got, got * 1000 / Math.max(1, t - t0)); } catch (e) {}
        }

        try {
          if (res.body && typeof res.body.getReader === "function") {
            var reader = res.body.getReader();
            while (true) {
              var part = await reader.read();
              if (part.done) break;
              if (part.value && part.value.byteLength) {
                got += part.value.byteLength;
                lastT = now();
              }
              report(false);
              if (timedOut) { try { reader.cancel(); } catch (e) {} break; }
            }
          } else {
            var buf = await res.arrayBuffer();
            got = buf.byteLength;
            lastT = now();
          }
          lastT = now();
          report(true);
          if (opts.signal && opts.signal.aborted) { fail(makeAbortError()); return; }
          ok({ aborted: timedOut });
        } catch (err) {
          if (opts.signal && opts.signal.aborted) { fail(makeAbortError()); return; }
          if (timedOut) {
            if (got > 0) { lastT = now(); ok({ aborted: true }); return; }
            fail(new Error("Timeout"));
            return;
          }
          if (got > 0) { lastT = now(); ok({ aborted: true }); return; }
          fail(err);
        }
      })();
    });
  }

  /**
   * POSTs a random payload to Cloudflare. Resolves { bps, bytes, duration, aborted }.
   * A timed-out upload returns aborted:true and counts 0 bytes.
   */
  function uploadProbe(opts) {
    opts = opts || {};
    var bytes = Math.max(1, Math.round(opts.bytes || 1));
    var ctrl = new AbortController();
    var timedOut = false;
    var timer = 0;
    var onAbort = null;
    var payload = makePayload(bytes);
    var t0 = now();

    if (opts.signal) {
      onAbort = function () { try { ctrl.abort(); } catch (e) {} };
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }
    if (opts.durationMs > 0) {
      timer = setTimeout(function () {
        timedOut = true;
        try { ctrl.abort(); } catch (e) {}
      }, opts.durationMs + (opts.graceMs || 0));
    }
    function cleanup() {
      if (timer) { clearTimeout(timer); timer = 0; }
      if (opts.signal && onAbort) opts.signal.removeEventListener("abort", onAbort);
    }
    if (opts.onStart) { try { opts.onStart(); } catch (e) {} }

    return fetch(CF_UP, { method: "POST", body: payload, cache: "no-store", mode: "cors", signal: ctrl.signal })
      .then(function (res) {
        var t1 = now();
        if (!res.ok) throw new Error("HTTP " + res.status);
        var drain = res.arrayBuffer ? res.arrayBuffer().catch(function () { return null; }) : Promise.resolve(null);
        return drain.then(function () {
          cleanup();
          if (opts.signal && opts.signal.aborted) throw makeAbortError();
          usage.add(0, bytes);
          var duration = Math.max(1, t1 - t0);
          var out = { bps: bytes * 1000 / duration, bytes: bytes, duration: duration, aborted: false };
          if (opts.onProgress) { try { opts.onProgress(bytes, out.bps); } catch (e) {} }
          return out;
        });
      })
      .catch(function (err) {
        cleanup();
        if (timedOut) {
          if (opts.onProgress) { try { opts.onProgress(0, 0); } catch (e) {} }
          return { bps: 0, bytes: 0, duration: opts.durationMs || 0, aborted: true, timedOut: true };
        }
        if (opts.signal && opts.signal.aborted) throw makeAbortError();
        throw err;
      });
  }

  /** One zero-byte request — returns round-trip time in ms. */
  function pingOnce(signal) {
    return new Promise(function (resolve, reject) {
      var ctrl = new AbortController();
      var onAbort = null;
      if (signal) {
        if (signal.aborted) { reject(makeAbortError()); return; }
        onAbort = function () { try { ctrl.abort(); } catch (e) {} };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      function clean() { if (signal && onAbort) signal.removeEventListener("abort", onAbort); }
      var t0 = now();
      fetch(CF_DOWN + "0&r=" + Math.random().toString(36).slice(2), { cache: "no-store", mode: "cors", signal: ctrl.signal })
        .then(function (res) {
          var ms = now() - t0;
          if (!res.ok) { clean(); reject(new Error("HTTP " + res.status)); return; }
          var drain = res.arrayBuffer ? res.arrayBuffer().catch(function () { return null; }) : Promise.resolve(null);
          drain.then(function () { clean(); resolve(ms); });
        })
        .catch(function (err) {
          clean();
          if (signal && signal.aborted) reject(makeAbortError()); else reject(err);
        });
    });
  }

  // ------------------------------------------------------------
  // 6. Traffic feed for the live graph + adaptive probe sizing
  // ------------------------------------------------------------
  var traffic = {
    down: 0, up: 0, downAt: 0, upAt: 0,
    feed: function (kind, bps) {
      var t = Date.now();
      if (kind === "down") { this.down = Math.max(0, bps || 0); this.downAt = t; }
      else { this.up = Math.max(0, bps || 0); this.upAt = t; }
    },
    reset: function () { this.down = 0; this.up = 0; this.downAt = 0; this.upAt = 0; },
    current: function () {
      var t = Date.now();
      return {
        down: (t - this.downAt < 2600) ? this.down : 0,
        up: (t - this.upAt < 2600) ? this.up : 0
      };
    }
  };

  // Pick the next probe size so one probe takes roughly targetMs.
  function adaptBytes(bps, targetMs, minBytes, maxBytes, prevBytes, forceShrink) {
    var target;
    if (forceShrink || !bps || bps <= 0) {
      target = (prevBytes || minBytes) * (forceShrink ? 0.45 : 0.6);
    } else {
      target = bps * (targetMs / 1000) * 1.05;
    }
    target = clamp(target, minBytes, maxBytes);
    return Math.max(minBytes, Math.round(target / 16384) * 16384);
  }

  // ------------------------------------------------------------
  // 7. Live mode — continuous alternating download / upload probes
  // ------------------------------------------------------------
  var LIVE_CFG = {
    TARGET_DOWN_MS: 950,
    TARGET_UP_MS: 650,
    MIN_DOWN: 128 * 1024,
    MAX_DOWN: 24e6,
    MIN_UP: 64 * 1024,
    MAX_UP: 12e6,
    INITIAL_DOWN: 1500000,
    INITIAL_UP: 262144
  };

  var live = {
    running: false,
    started: false,
    gen: 0,
    ctrl: null,
    phase: "idle",
    downBps: 0,
    upBps: 0,
    peakDown: 0,
    peakUp: 0,
    pingMs: 0,
    jitterMs: 0,
    lastTtfb: 0,
    downNext: LIVE_CFG.INITIAL_DOWN,
    upNext: LIVE_CFG.INITIAL_UP,

    start: function () {
      if (this.running) return;
      if (test.running) {
        test.cancel("live");
        test.resumeLive = false;
      }
      this.running = true;
      this.started = true;
      this.gen++;
      this.ctrl = new AbortController();
      this.downNext = LIVE_CFG.INITIAL_DOWN;
      this.upNext = LIVE_CFG.INITIAL_UP;
      this.peakDown = 0;
      this.peakUp = 0;
      this.phase = "down";
      if (typeof onLiveStarted === "function") onLiveStarted();
      this.loop(this.gen, this.ctrl.signal);
    },

    stop: function (silent) {
      if (!this.running) return;
      this.running = false;
      this.gen++;
      if (this.ctrl) { try { this.ctrl.abort(); } catch (e) {} this.ctrl = null; }
      this.phase = "idle";
      if (!silent) this.started = true;
      if (typeof onLiveStopped === "function") onLiveStopped();
    },

    loop: function (gen, signal) {
      var self = this;
      function alive() { return self.running && gen === self.gen; }
      function isAbort(err) { return err && err.name === "AbortError"; }

      (async function () {
        while (alive()) {
          if (navigator.onLine === false) {
            self.phase = "offline";
            if (typeof onLivePhase === "function") onLivePhase();
            await sleep(1300);
            continue;
          }
          try {
            // ---------- download ----------
            self.phase = "down";
            if (typeof onLivePhase === "function") onLivePhase();
            var down = await downloadProbe({
              bytes: self.downNext,
              durationMs: LIVE_CFG.TARGET_DOWN_MS,
              graceMs: 3200,
              signal: signal,
              onProgress: function (bytes, bps) {
                if (!alive()) return;
                self.phase = "down";
                self.downBps = bps;
                if (bps > self.peakDown) self.peakDown = bps;
                traffic.feed("down", bps);
                if (typeof onLiveDown === "function") onLiveDown(bps, true);
              }
            });
            if (!alive()) break;
            self.downBps = down.bps;
            if (down.bps > self.peakDown) self.peakDown = down.bps;
            self.downNext = adaptBytes(down.bps, LIVE_CFG.TARGET_DOWN_MS, LIVE_CFG.MIN_DOWN, LIVE_CFG.MAX_DOWN, self.downNext, false);
            traffic.feed("down", down.bps);

            // latency + jitter from time-to-first-byte
            if (down.ttfb > 0) {
              if (!self.pingMs) {
                self.pingMs = down.ttfb;
                self.jitterMs = 0;
              } else {
                var diff = Math.abs(down.ttfb - self.lastTtfb);
                self.jitterMs = self.jitterMs ? self.jitterMs * 0.7 + diff * 0.3 : diff;
                self.pingMs = self.pingMs * 0.65 + down.ttfb * 0.35;
              }
              self.lastTtfb = down.ttfb;
            }
            if (typeof onLiveDown === "function") onLiveDown(down.bps, false);
            if (typeof onLiveLatency === "function") onLiveLatency(self.pingMs, self.jitterMs);

            // ---------- upload ----------
            self.phase = "up";
            if (typeof onLivePhase === "function") onLivePhase();
            var up = await uploadProbe({
              bytes: self.upNext,
              durationMs: LIVE_CFG.TARGET_UP_MS,
              graceMs: 4500,
              signal: signal,
              onProgress: function (bytes, bps) {
                if (!alive() || !bytes) return;
                self.upBps = bps;
                if (bps > self.peakUp) self.peakUp = bps;
                traffic.feed("up", bps);
                if (typeof onLiveUp === "function") onLiveUp(bps, true);
              }
            });
            if (!alive()) break;
            if (up.aborted) {
              self.upNext = adaptBytes(0, LIVE_CFG.TARGET_UP_MS, LIVE_CFG.MIN_UP, LIVE_CFG.MAX_UP, self.upNext, true);
            } else {
              self.upBps = up.bps;
              if (up.bps > self.peakUp) self.peakUp = up.bps;
              self.upNext = adaptBytes(up.bps, LIVE_CFG.TARGET_UP_MS, LIVE_CFG.MIN_UP, LIVE_CFG.MAX_UP, self.upNext, false);
              traffic.feed("up", up.bps);
              if (typeof onLiveUp === "function") onLiveUp(up.bps, false);
            }

            // ---------- tiny breather ----------
            self.phase = "wait";
            if (typeof onLivePhase === "function") onLivePhase();
            await sleep(850);
          } catch (err) {
            if (!alive() || isAbort(err)) continue;
            self.phase = "error";
            if (typeof onLivePhase === "function") onLivePhase(err);
            await sleep(navigator.onLine === false ? 1400 : 3200);
          }
        }
      })();
    }
  };

  // ------------------------------------------------------------
  // 8. Full speed test (ping → download → upload)
  // ------------------------------------------------------------
  var TEST_CFG = {
    PINGS: 6, // 1 warm-up + 5 measured
    DOWN_MS: 4000,
    DOWN_MAX_BYTES: 35e6,
    UP_MS: 2500,
    UP_MAX_BYTES: 8e6
  };

  function median(arr) {
    if (!arr || !arr.length) return 0;
    var s = arr.slice().sort(function (a, b) { return a - b; });
    var mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  }

  var test = {
    running: false,
    resumeLive: false,
    gen: 0,
    ctrl: null,
    phase: "idle",
    progress: 0,
    downBps: 0,
    upBps: 0,
    pingMs: 0,
    jitterMs: 0,
    bytesUsed: 0,

    start: function () {
      if (this.running) return;
      this.resumeLive = live.running;
      if (live.running) live.stop(true);
      this.running = true;
      this.gen++;
      this.ctrl = new AbortController();
      this.phase = "ping";
      this.progress = 0;
      this.downBps = 0;
      this.upBps = 0;
      this.pingMs = 0;
      this.jitterMs = 0;
      this.bytesUsed = 0;
      if (typeof onTestStarted === "function") onTestStarted();
      this.run(this.gen, this.ctrl.signal);
    },

    cancel: function (reason) {
      if (!this.running) return;
      this.running = false;
      this.gen++;
      if (this.ctrl) { try { this.ctrl.abort(); } catch (e) {} this.ctrl = null; }
      this.phase = "idle";
      if (typeof onTestCancelled === "function") onTestCancelled(reason || "user");
    },

    run: function (gen, signal) {
      var self = this;
      function alive() { return self.running && gen === self.gen; }
      function isAbort(err) { return err && err.name === "AbortError"; }
      function progress(p) {
        self.progress = clamp(p, 0, 100);
        if (typeof onTestProgress === "function") onTestProgress(self);
      }
      function phase(p, caption) {
        self.phase = p;
        if (typeof onTestPhase === "function") onTestPhase(p, caption || "", self);
      }

      (async function () {
        try {
          // ---------- 1. ping / jitter ----------
          phase("ping", "Latency check ho rahi hai…");
          progress(2);
          var samples = [];
          for (var i = 0; i < TEST_CFG.PINGS; i++) {
            if (!alive()) return;
            var ms = await pingOnce(signal);
            if (!alive()) return;
            if (i > 0) samples.push(ms); // pehla sample connection warm-up ke liye chhod dete hain
            self.pingMs = median(samples.length ? samples : [ms]);
            progress(2 + (i + 1) / TEST_CFG.PINGS * 13);
            if (typeof onTestPing === "function") onTestPing(self.pingMs, samples.length, self.jitterMs);
            await sleep(60);
          }
          // Stall/outlier samples hata kar median latency + jitter nikalein
          var sortedS = samples.slice().sort(function (a, b) { return a - b; });
          var minMs = sortedS[0] || 0;
          var limit = Math.max(minMs * 3, minMs + 120);
          var kept = samples.filter(function (v) { return v <= limit; });
          if (!kept.length) kept = samples.slice();
          var jit = [];
          for (var j = 1; j < kept.length; j++) jit.push(Math.abs(kept[j] - kept[j - 1]));
          self.jitterMs = jit.length ? jit.reduce(function (a, b) { return a + b; }, 0) / jit.length : 0;
          self.pingMs = median(kept);
          if (typeof onTestPing === "function") onTestPing(self.pingMs, samples.length, self.jitterMs);

          // ---------- 2. download ----------
          phase("download", "Download speed measure ho rahi hai…");
          progress(16);
          var tStart = now();
          var totalBytes = 0;
          var totalTime = 0;
          if (live.downBps > 0) traffic.feed("down", live.downBps);

          while (alive()) {
            var elapsed = now() - tStart;
            if (elapsed >= TEST_CFG.DOWN_MS || totalBytes >= TEST_CFG.DOWN_MAX_BYTES) break;
            var budget = TEST_CFG.DOWN_MAX_BYTES - totalBytes;
            if (budget < 400000) break;
            var remainingMs = Math.max(600, TEST_CFG.DOWN_MS - elapsed);
            var estDown = totalTime > 0 ? (totalBytes * 1000 / totalTime) : (live.downBps > 0 ? live.downBps : 2.5e6);
            var want = clamp(estDown * (remainingMs / 1000) * 1.1, 1.2e6, 40e6);
            want = Math.min(want, budget);
            var tChunk = now();
            var part = await downloadProbe({
              bytes: Math.round(want),
              durationMs: remainingMs + 600,
              graceMs: 500,
              signal: signal,
              onProgress: function (bytes, bps) {
                if (!alive()) return;
                var runBytes = totalBytes + bytes;
                var runTime = totalTime + (now() - tChunk);
                self.downBps = runBytes * 1000 / Math.max(1, runTime);
                traffic.feed("down", bps);
                if (typeof onTestDown === "function") onTestDown(self.downBps, self, true);
                if (typeof onGaugeLive === "function") onGaugeLive("down", self.downBps);
                progress(16 + Math.min(1, (now() - tStart) / TEST_CFG.DOWN_MS) * 44);
              }
            });
            if (!alive()) return;
            var chunkTime = now() - tChunk;
            totalBytes += part.bytes;
            totalTime += chunkTime;
            self.bytesUsed += part.bytes;
            self.downBps = totalBytes * 1000 / Math.max(1, totalTime);
            if (typeof onTestDown === "function") onTestDown(self.downBps, self, false);
            if (typeof onGaugeLive === "function") onGaugeLive("down", self.downBps);
          }
          if (!alive()) return;
          if (totalBytes <= 0 || totalTime <= 0) throw new Error("Download test fail hua");
          progress(61);

          // ---------- 3. upload ----------
          phase("upload", "Upload speed measure ho rahi hai…");
          var upStart = now();
          var upBytes = 0;
          var upTime = 0;
          var upEst = live.upBps > 0 ? live.upBps : 0;
          var chunkUp = clamp((upEst > 0 ? upEst : 0.6e6) * (TEST_CFG.UP_MS / 1000) * 0.75, 262144, 12e6);
          var attempts = 0;

          while (alive() && attempts < 10) {
            attempts++;
            if (upTime >= TEST_CFG.UP_MS || upBytes >= TEST_CFG.UP_MAX_BYTES || now() - upStart > 14000) break;
            var upRemain = Math.max(600, TEST_CFG.UP_MS - upTime);
            if (upTime > 0) upEst = upBytes * 1000 / upTime;
            if (upEst > 0) chunkUp = clamp(upEst * (upRemain / 1000) * 1.05, 65536, 16e6);
            chunkUp = Math.min(chunkUp, TEST_CFG.UP_MAX_BYTES - upBytes);
            if (chunkUp < 65536) break;
            var estDuration = upEst > 0 ? chunkUp / upEst : 3;
            var upRes = await uploadProbe({
              bytes: Math.round(chunkUp),
              durationMs: clamp(estDuration * 2.2, 1800, 6500),
              graceMs: 900,
              signal: signal,
              onStart: function () { traffic.feed("up", 0); },
              onProgress: function (bytes, bps) {
                if (!alive() || !bytes) return;
                traffic.feed("up", bps);
                if (typeof onGaugeLive === "function") onGaugeLive("up", bps);
                if (typeof onTestUp === "function") onTestUp(bps, self, true);
              }
            });
            if (!alive()) return;
            if (upRes.aborted) {
              // chunk is too big for this link — shrink and retry
              var seen = upRes.duration || 3000;
              chunkUp = Math.max(65536, Math.round(chunkUp * 0.35));
              upEst = chunkUp * 1000 / Math.max(1, seen);
              if (attempts >= 6 && upBytes === 0) break;
              continue;
            }
            upBytes += upRes.bytes;
            upTime += upRes.duration;
            self.bytesUsed += upRes.bytes;
            upEst = upBytes * 1000 / upTime;
            self.upBps = upEst;
            traffic.feed("up", self.upBps);
            if (typeof onGaugeLive === "function") onGaugeLive("up", self.upBps);
            if (typeof onTestUp === "function") onTestUp(self.upBps, self, false);
            progress(61 + Math.min(1, upTime / TEST_CFG.UP_MS) * 38);
          }
          if (!alive()) return;
          self.upBps = upTime > 0 ? upBytes * 1000 / upTime : 0;
          progress(100);

          // ---------- 4. done ----------
          var meta = state.net.meta;
          var result = {
            ts: Date.now(),
            downBps: self.downBps,
            upBps: self.upBps,
            ping: self.pingMs,
            jitter: self.jitterMs,
            bytes: self.bytesUsed,
            server: typeof serverLabel === "function" ? serverLabel() : "Cloudflare",
            isp: meta && meta.asOrganization ? shortenOrg(meta.asOrganization) : ""
          };
          self.running = false;
          self.ctrl = null;
          self.phase = "done";
          state.tests.unshift(result);
          if (state.tests.length > 12) state.tests.length = 12;
          LS.set(KEY_TESTS, state.tests);
          if (typeof onTestDone === "function") onTestDone(result);
        } catch (err) {
          if (!alive() || isAbort(err)) return;
          self.running = false;
          self.ctrl = null;
          self.phase = "error";
          if (typeof onTestError === "function") onTestError(err);
        }
      })();
    }
  };

  // ------------------------------------------------------------
  // 9. DOM references + shared view state
  // ------------------------------------------------------------
  var el = {};
  var DPR = Math.min(window.devicePixelRatio || 1, 3);
  var view = { downBps: 0, upBps: 0, pingMs: 0, jitterMs: 0, peakDown: 0, peakUp: 0 };
  var lastResult = null;

  function bindEls() {
    [
      "statusPill", "statusText", "settingsBtn", "connLine", "connDot", "connText",
      "gaugeBox", "gaugeCanvas", "gaugeValue", "gaugeUnit", "gaugeLabel",
      "upValue", "upUnit", "upBar", "pingValue", "pingSub", "jitterValue", "peakSub",
      "graphCanvas", "usageSession", "usageToday", "usageMonth",
      "liveToggle", "liveToggleText",
      "testHero", "testPhase", "testValue", "testUnit", "testCaption", "testProgress",
      "testPing", "testDown", "testUp", "testStart", "testStartText",
      "resultCard", "resultTitle", "resultSub", "resultVerdict",
      "resultDown", "resultUp", "resultPing", "resultJitter", "resultFoot",
      "recentHead", "recentList", "clearTests",
      "dataTodayLabel", "dataToday", "dataTodayRx", "dataTodayTx",
      "dataMonth", "dataMonthLabel", "dataSession", "dataSessionSub",
      "daysPeak", "daysChart", "dayList", "monthList", "resetUsage",
      "settingsSheet", "infoSheet", "unitSegment", "setWake", "setAutoLive",
      "installBlock", "swState", "toast"
    ].forEach(function (id) { el[id] = document.getElementById(id); });
    el.panels = {
      live: document.getElementById("panel-live"),
      test: document.getElementById("panel-test"),
      data: document.getElementById("panel-data")
    };
    el.tabs = {};
    each(".tab", function (b) { el.tabs[b.dataset.tab] = b; });
  }

  function setupCanvas(canvas, cssW, cssH) {
    if (!canvas) return null;
    var w = Math.max(1, Math.round(cssW));
    var h = Math.max(1, Math.round(cssH));
    var bw = Math.round(w * DPR), bh = Math.round(h * DPR);
    if (canvas.width !== bw) canvas.width = bw;
    if (canvas.height !== bh) canvas.height = bh;
    var ctx = canvas.getContext("2d");
    if (ctx) ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    return ctx;
  }

  // ------------------------------------------------------------
  // 10. Connection info (ISP / city / Cloudflare edge)
  // ------------------------------------------------------------
  function shortenOrg(name) {
    if (!name) return "";
    return String(name)
      .replace(/\b(Limited|Ltd\.?|Pvt\.?|Private|Communications?|Telecom|TeleServices?|Teleservices?)\b/gi, "")
      .replace(/\s{2,}/g, " ")
      .replace(/[\s,.\-]+$/g, "")
      .trim();
  }

  function serverLabel() {
    var m = state.net.meta;
    if (m && m.colo) {
      var city = m.colo.city || m.colo.iata || "Edge";
      return m.colo.iata ? city + " (" + m.colo.iata + ")" : city;
    }
    return "Cloudflare edge";
  }

  function renderConnLine() {
    if (!el.connLine) return;
    if (navigator.onLine === false) {
      el.connLine.classList.add("offline");
      el.connText.textContent = "Offline — internet connection nahi hai";
      return;
    }
    el.connLine.classList.remove("offline");
    var m = state.net.meta;
    if (m) {
      var parts = [];
      var isp = shortenOrg(m.asOrganization);
      if (isp) parts.push(isp);
      if (m.city) parts.push(m.city);
      if (m.colo && m.colo.iata) parts.push("→ " + (m.colo.city || m.colo.iata) + " (" + m.colo.iata + ")");
      el.connText.textContent = parts.length ? parts.join(" · ") : "Cloudflare edge se connected";
    } else {
      el.connText.textContent = "Cloudflare edge se connected";
    }
  }

  function fetchMeta(force) {
    if (state.net.meta && !force) { renderConnLine(); return; }
    fetch(CF_META, { cache: "no-store", mode: "cors" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (m) {
        if (m && m.colo) {
          state.net.meta = m;
          renderConnLine();
          if (lastResult) renderResultCard(lastResult);
        }
      })
      .catch(function () {});
  }

  // ------------------------------------------------------------
  // 11. Header status pill
  // ------------------------------------------------------------
  function renderStatus() {
    var stateName = "idle", label = "IDLE";
    if (navigator.onLine === false) { stateName = "offline"; label = "OFFLINE"; }
    else if (test.running) { stateName = "test"; label = "TESTING"; }
    else if (live.running) { stateName = "live"; label = "LIVE"; }
    else if (live.started) { stateName = "paused"; label = "PAUSED"; }

    el.statusPill.dataset.state = stateName;
    el.statusText.textContent = label;

    el.liveToggle.dataset.live = live.running ? "true" : "false";
    el.liveToggleText.textContent = live.running ? "Pause Live" : (live.started ? "Resume Live" : "Start Live");
  }

  // ------------------------------------------------------------
  // 12. Gauge (canvas arc with ticks, gradient arc + knob)
  // ------------------------------------------------------------
  var gauge = {
    ctx: null,
    S: 0,
    mode: "down",
    targetBps: 0,
    dispBase: 0,
    scaleMax: 1,
    readout: null, // { value, unit } — null means show speedParts(targetBps)
    raf: 0,
    lastFrame: 0,

    colors: function () {
      if (this.mode === "up") return { stops: ["#ffd60a", "#ffb90a", "#ff8a0a"], glow: "255, 214, 10" };
      if (this.mode === "ping") return { stops: ["#4fc9ff", "#7fb4ff", "#b58cff"], glow: "100, 210, 255" };
      return { stops: ["#2bd45a", "#6fe36a", "#d4f24c"], glow: "48, 209, 88" };
    },

    resetScale: function () {
      var def = unitDef();
      this.scaleMax = def.scales[def.defaultIndex];
    },

    ensureScale: function (base) {
      var def = unitDef();
      var i = def.scales.indexOf(this.scaleMax);
      if (i < 0) {
        this.scaleMax = def.scales[def.defaultIndex];
        i = def.defaultIndex;
      }
      var need = base * 1.08;
      while (need > this.scaleMax && i < def.scales.length - 1) {
        i++;
        this.scaleMax = def.scales[i];
      }
    },

    setMode: function (mode) {
      this.mode = mode;
      if (el.gaugeBox) el.gaugeBox.dataset.mode = mode;
      if (el.gaugeLabel) {
        el.gaugeLabel.textContent = mode === "up" ? "UPLOAD ↑" : mode === "ping" ? "PING" : "DOWNLOAD ↓";
      }
    },

    renderReadout: function () {
      var value = "--", unit = unitDef().label;
      if (this.readout) {
        value = this.readout.value;
        unit = this.readout.unit;
      } else if (this.targetBps > 0) {
        var p = speedParts(this.targetBps);
        value = p.value;
        unit = p.unit;
      }
      if (el.gaugeValue) el.gaugeValue.textContent = value;
      if (el.gaugeUnit) el.gaugeUnit.textContent = unit;
    },

    /** Animate to a new speed target. keepReadout=true leaves custom text in place. */
    setTarget: function (bps, keepReadout) {
      bps = Math.max(0, bps || 0);
      if (!keepReadout) this.readout = null;
      this.targetBps = bps;
      this.ensureScale(baseValue(bps));
      this.renderReadout();
      this.kick();
    },

    /** Custom centre text (e.g. ping ms). Arc target becomes 0. */
    setReadout: function (value, unit) {
      this.readout = { value: value, unit: unit };
      this.targetBps = 0;
      this.renderReadout();
      this.kick();
    },

    clearReadout: function () {
      this.readout = null;
    },

    applyUnits: function () {
      var def = unitDef();
      this.scaleMax = def.scales[def.defaultIndex];
      this.ensureScale(baseValue(this.targetBps));
      this.dispBase = clamp(baseValue(this.targetBps), 0, this.scaleMax);
      this.renderReadout();
      this.draw();
    },

    kick: function () {
      if (!this.raf) {
        this.lastFrame = now();
        this.raf = requestAnimationFrame(gaugeFrame);
      }
    },

    resize: function () {
      var canvas = el.gaugeCanvas;
      if (!canvas) return;
      var S = canvas.clientWidth;
      if (!S || S < 10) return;
      if (S === this.S && canvas.width === Math.round(S * DPR)) return;
      this.S = S;
      this.ctx = setupCanvas(canvas, S, S);
      this.draw();
    },

    draw: function () {
      var ctx = this.ctx, S = this.S;
      if (!ctx || !S) return;
      ctx.clearRect(0, 0, S, S);

      var cx = S / 2, cy = S * 0.56, R = S * 0.35;
      var lw = S * 0.05;
      var start = Math.PI * 0.75;           // 135°
      var sweep = Math.PI * 1.5;            // 270°
      var col = this.colors();
      var scale = this.scaleMax || 1;

      // ticks
      var tickIn = R + lw * 0.72;
      for (var i = 0; i <= 24; i++) {
        var f = i / 24;
        var a = start + sweep * f;
        var major = i % 6 === 0;
        var len = major ? S * 0.04 : S * 0.024;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(a) * tickIn, cy + Math.sin(a) * tickIn);
        ctx.lineTo(cx + Math.cos(a) * (tickIn + len), cy + Math.sin(a) * (tickIn + len));
        ctx.lineWidth = major ? 2 : 1.2;
        ctx.strokeStyle = major ? "rgba(255,255,255,0.34)" : "rgba(255,255,255,0.13)";
        ctx.lineCap = "round";
        ctx.stroke();
      }

      // tick labels (0, 25, 50, 75, 100%)
      ctx.font = "600 " + (S * 0.036).toFixed(1) + "px system-ui, -apple-system, sans-serif";
      ctx.fillStyle = "rgba(255,255,255,0.4)";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      var labelR = tickIn + S * 0.064;
      for (var j = 0; j < 5; j++) {
        var ff = j / 4;
        var aa = start + sweep * ff;
        var lx = cx + Math.cos(aa) * labelR;
        var ly = cy + Math.sin(aa) * labelR;
        ctx.fillText(formatTick(scale * ff), clamp(lx, S * 0.07, S * 0.93), ly);
      }

      // track
      ctx.beginPath();
      ctx.arc(cx, cy, R, start, start + sweep, false);
      ctx.lineWidth = lw;
      ctx.lineCap = "round";
      ctx.strokeStyle = "rgba(255,255,255,0.075)";
      ctx.stroke();

      // value arc
      var frac = clamp(this.dispBase / scale, 0, 1);
      if (frac > 0.002) {
        var end = start + sweep * frac;
        var grad = ctx.createLinearGradient(cx - R * 0.9, cy + R * 0.55, cx + R * 0.85, cy - R * 0.75);
        grad.addColorStop(0, col.stops[0]);
        grad.addColorStop(0.55, col.stops[1]);
        grad.addColorStop(1, col.stops[2]);

        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, R, start, end, false);
        ctx.lineWidth = lw;
        ctx.lineCap = "round";
        ctx.strokeStyle = grad;
        ctx.shadowColor = "rgba(" + col.glow + ", 0.55)";
        ctx.shadowBlur = S * 0.055;
        ctx.stroke();
        ctx.restore();

        // knob at the arc tip
        var kx = cx + Math.cos(end) * R;
        var ky = cy + Math.sin(end) * R;
        ctx.save();
        ctx.shadowColor = "rgba(" + col.glow + ", 0.8)";
        ctx.shadowBlur = S * 0.035;
        ctx.beginPath();
        ctx.arc(kx, ky, lw * 0.3, 0, Math.PI * 2);
        ctx.fillStyle = "#f8fbff";
        ctx.fill();
        ctx.restore();
      }
    }
  };

  function gaugeFrame(ts) {
    gauge.raf = 0;
    var dt = clamp(ts - (gauge.lastFrame || ts - 16), 4, 64);
    gauge.lastFrame = ts;
    var targetBase = clamp(baseValue(gauge.targetBps), 0, gauge.scaleMax);
    var k = 1 - Math.exp(-dt / 125);
    gauge.dispBase += (targetBase - gauge.dispBase) * k;
    if (Math.abs(targetBase - gauge.dispBase) < gauge.scaleMax * 0.0012) gauge.dispBase = targetBase;
    gauge.draw();
    if (gauge.dispBase !== targetBase) gauge.raf = requestAnimationFrame(gaugeFrame);
  }

  // ------------------------------------------------------------
  // 13. Live traffic graph (last 60 s, 1 sample / sec)
  // ------------------------------------------------------------
  function niceMax(v) {
    if (!(v > 0)) return 1;
    var exp = Math.pow(10, Math.floor(Math.log(v) / Math.LN10));
    var f = v / exp;
    var nf = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
    return nf * exp;
  }

  var graph = {
    N: 60,
    down: [],
    up: [],
    scale: 0,
    ctx: null,
    W: 0,
    H: 0,

    init: function () {
      for (var i = 0; i < this.N; i++) { this.down.push(0); this.up.push(0); }
    },

    push: function (downBps, upBps) {
      this.down.push(Math.max(0, downBps || 0));
      this.up.push(Math.max(0, upBps || 0));
      while (this.down.length > this.N) this.down.shift();
      while (this.up.length > this.N) this.up.shift();
      this.draw();
    },

    resize: function () {
      var c = el.graphCanvas;
      if (!c || !c.clientWidth) return;
      this.W = c.clientWidth;
      this.H = c.clientHeight;
      this.ctx = setupCanvas(c, this.W, this.H);
    },

    draw: function () {
      if (!this.ctx) this.resize();
      var ctx = this.ctx;
      if (!ctx || !this.W) return;
      var W = this.W, H = this.H;
      ctx.clearRect(0, 0, W, H);

      // faint grid
      ctx.strokeStyle = "rgba(255,255,255,0.055)";
      ctx.lineWidth = 1;
      for (var g = 1; g <= 3; g++) {
        var gy = Math.round(H * g / 4) + 0.5;
        ctx.beginPath();
        ctx.moveTo(0, gy);
        ctx.lineTo(W, gy);
        ctx.stroke();
      }

      // y-scale in Mbps (unit-independent)
      var maxMbps = 0;
      for (var i = 0; i < this.N; i++) {
        maxMbps = Math.max(maxMbps, this.down[i] * 8 / 1e6, this.up[i] * 8 / 1e6);
      }
      var targetMax = niceMax((maxMbps * 1.12) || 1);
      if (!this.scale) this.scale = targetMax;
      this.scale += (targetMax - this.scale) * 0.4;
      if (Math.abs(targetMax - this.scale) < targetMax * 0.01) this.scale = targetMax;

      var padT = 6, padB = 4;
      var plotH = H - padT - padB;
      var self = this;
      function yOf(bps) {
        var mbps = bps * 8 / 1e6;
        return padT + plotH - clamp(mbps / self.scale, 0, 1) * plotH;
      }

      this.drawSeries(this.up, "255, 214, 10", "#ffd60a", yOf, W, H);
      this.drawSeries(this.down, "48, 209, 88", "#30d158", yOf, W, H);
    },

    drawSeries: function (arr, rgb, color, yOf, W, H) {
      var ctx = this.ctx;
      var n = arr.length;
      var padX = 2;
      var pts = [];
      for (var i = 0; i < n; i++) {
        pts.push({ x: padX + (i / (n - 1)) * (W - padX * 2), y: yOf(arr[i]) });
      }
      function trace() {
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (var k = 1; k < n - 1; k++) {
          var mx = (pts[k].x + pts[k + 1].x) / 2;
          var my = (pts[k].y + pts[k + 1].y) / 2;
          ctx.quadraticCurveTo(pts[k].x, pts[k].y, mx, my);
        }
        ctx.lineTo(pts[n - 1].x, pts[n - 1].y);
      }
      // soft fill under the curve
      trace();
      ctx.lineTo(W - padX, H);
      ctx.lineTo(padX, H);
      ctx.closePath();
      var grad = ctx.createLinearGradient(0, 0, 0, H);
      grad.addColorStop(0, "rgba(" + rgb + ", 0.24)");
      grad.addColorStop(1, "rgba(" + rgb + ", 0)");
      ctx.fillStyle = grad;
      ctx.fill();
      // glowing line
      trace();
      ctx.lineWidth = 2;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.strokeStyle = color;
      ctx.shadowColor = "rgba(" + rgb + ", 0.55)";
      ctx.shadowBlur = 6;
      ctx.stroke();
      ctx.shadowBlur = 0;
    }
  };

  function trafficTick() {
    var c = traffic.current();
    graph.push(c.down, c.up);
  }

  // ------------------------------------------------------------
  // 14. Usage strip + live callbacks
  // ------------------------------------------------------------
  function renderUsageStrip() {
    if (!el.usageSession) return;
    var t = usage.day();
    var m = usage.month();
    el.usageSession.textContent = formatBytes(usage.session.rx + usage.session.tx);
    el.usageToday.textContent = formatBytes(t.rx + t.tx);
    el.usageMonth.textContent = formatBytes(m.rx + m.tx);
    el.usageSession.title = "↓ " + formatBytes(usage.session.rx) + " · ↑ " + formatBytes(usage.session.tx);
  }

  function onUsageChanged() {
    renderUsageStrip();
    if (state.tab === "data") renderDataPanel();
  }

  function renderPeak() {
    if (!el.peakSub) return;
    el.peakSub.textContent = "peak " + (view.peakDown > 0 ? formatSpeed(view.peakDown) : "--");
  }

  function renderUploadTile(bps) {
    var p = speedParts(bps);
    el.upValue.textContent = bps > 0 ? p.value : "--";
    el.upUnit.textContent = bps > 0 ? p.unit : unitDef().label;
    var denom = Math.max(gauge.scaleMax, baseValue(bps));
    var pct = denom > 0 ? clamp(baseValue(bps) / denom * 100, 0, 100) : 0;
    el.upBar.style.width = (bps > 0 ? Math.max(5, pct) : 0) + "%";
  }

  function renderLatencyTiles() {
    el.pingValue.textContent = view.pingMs > 0 ? formatMs(view.pingMs) : "--";
    el.jitterValue.textContent = view.pingMs > 0 ? (view.jitterMs > 0 ? formatMs(view.jitterMs) : "0") : "--";
    el.pingSub.textContent = view.pingMs > 0 ? "edge latency" : "latency";
  }

  function renderLiveTiles() {
    var p = speedParts(view.downBps);
    gauge.clearReadout();
    gauge.scaleMax = 0; // force unit-aware reset on next setTarget
    gauge.setTarget(view.downBps);
    el.upValue.textContent = view.upBps > 0 ? speedParts(view.upBps).value : "--";
    el.upUnit.textContent = view.upBps > 0 ? speedParts(view.upBps).unit : unitDef().label;
    renderUploadTile(view.upBps);
    renderLatencyTiles();
    renderPeak();
  }

  function onLiveStarted() {
    live.lastTtfb = 0;
    live.pingMs = 0;
    live.jitterMs = 0;
    view.peakDown = 0;
    view.peakUp = 0;
    view.downBps = 0;
    view.upBps = 0;
    view.pingMs = 0;
    view.jitterMs = 0;
    gauge.setMode("down");
    gauge.resetScale();
    gauge.dispBase = 0;
    gauge.clearReadout();
    gauge.setTarget(0);
    el.upValue.textContent = "--";
    el.upUnit.textContent = unitDef().label;
    el.upBar.style.width = "0%";
    el.pingValue.textContent = "--";
    el.jitterValue.textContent = "--";
    el.pingSub.textContent = "latency";
    renderPeak();
    renderStatus();
    acquireWake();
  }

  function onLiveStopped() {
    renderStatus();
    releaseWakeIfIdle();
  }

  function onLivePhase(err) {
    renderStatus();
    if (err && Date.now() - lastNetToastAt > 9000) {
      lastNetToastAt = Date.now();
      toast("Network se connect nahi ho pa raha — retry chal raha hai…");
    }
  }

  function onLiveDown(bps) {
    view.downBps = bps;
    if (bps > view.peakDown) view.peakDown = bps;
    gauge.setMode("down");
    gauge.setTarget(bps);
    renderPeak();
  }

  function onLiveUp(bps) {
    view.upBps = bps;
    if (bps > view.peakUp) view.peakUp = bps;
    renderUploadTile(bps);
  }

  function onLiveLatency(pingMs, jitterMs) {
    view.pingMs = pingMs;
    view.jitterMs = jitterMs;
    renderLatencyTiles();
  }

  var lastNetToastAt = 0;

  // ------------------------------------------------------------
  // 15. Screen wake lock (keeps display on while measuring)
  // ------------------------------------------------------------
  function acquireWake() {
    if (!settings.wake) return;
    if (!("wakeLock" in navigator)) return;
    if (document.visibilityState !== "visible") return;
    if (state.wakeLock || state.wakePending) return;
    state.wakePending = true;
    try {
      navigator.wakeLock.request("screen").then(function (lock) {
        state.wakePending = false;
        state.wakeLock = lock;
        lock.addEventListener("release", function () {
          if (state.wakeLock === lock) state.wakeLock = null;
        });
      }).catch(function () { state.wakePending = false; });
    } catch (e) { state.wakePending = false; }
  }

  function releaseWake() {
    if (state.wakeLock) {
      try { state.wakeLock.release(); } catch (e) {}
      state.wakeLock = null;
    }
  }

  function releaseWakeIfIdle() {
    if (!live.running && !test.running) releaseWake();
  }

  // ------------------------------------------------------------
  // 16. Online / offline / visibility
  // ------------------------------------------------------------
  function handleOffline() {
    renderConnLine();
    renderStatus();
    releaseWake();
  }

  function handleOnline() {
    renderConnLine();
    renderStatus();
    fetchMeta();
    if ((live.running || test.running) && settings.wake) acquireWake();
  }

  function handleVisibility() {
    if (document.hidden) {
      usage.save();
      if (live.running) {
        state.resumeLiveOnVisible = true;
        live.stop(true);
      }
      if (test.running) test.cancel("hidden");
      return;
    }
    renderStatus();
    renderConnLine();
    if (state.resumeLiveOnVisible) {
      state.resumeLiveOnVisible = false;
      if (!test.running && navigator.onLine !== false) live.start();
    }
    if ((live.running || test.running) && settings.wake) acquireWake();
    gauge.resize();
    gauge.draw();
    graph.resize();
    graph.draw();
    if (state.tab === "data") renderDataPanel();
  }

  // ------------------------------------------------------------
  // 17. Speed Test UI callbacks
  // ------------------------------------------------------------
  function setTestButton(running) {
    el.testStart.classList.toggle("btn-stop", !!running);
    el.testStartText.textContent = running
      ? "Test rok dein"
      : (state.tests.length ? "Dobara test karein" : "Speed Test shuru karein");
  }

  function testSetHero(phase, valueText, unitText, caption, pct) {
    el.testHero.dataset.phase = phase;
    el.testPhase.textContent = phase === "done" ? "RESULT"
      : phase === "error" ? "FAILED"
      : phase === "idle" ? "READY"
      : String(phase).toUpperCase();
    if (valueText !== null && valueText !== undefined) el.testValue.textContent = valueText;
    if (unitText !== null && unitText !== undefined) el.testUnit.textContent = unitText;
    if (caption !== null && caption !== undefined) el.testCaption.textContent = caption;
    if (pct !== null && pct !== undefined) el.testProgress.style.width = clamp(pct, 0, 100) + "%";
  }

  function onTestStarted() {
    state.resumeLiveOnVisible = false;
    gauge.setMode("ping");
    gauge.resetScale();
    gauge.dispBase = 0;
    gauge.setReadout("--", "ms");
    el.testPing.textContent = "--";
    el.testDown.textContent = "--";
    el.testUp.textContent = "--";
    el.resultCard.hidden = true;
    testSetHero("ping", "--", "ms", "Latency check ho rahi hai…", 2);
    setTestButton(true);
    renderStatus();
    acquireWake();
  }

  function onTestProgress(self) {
    el.testProgress.style.width = clamp(self.progress, 0, 100) + "%";
  }

  function onTestPhase(phase, caption) {
    if (phase === "download") {
      gauge.setMode("down");
      gauge.clearReadout();
      gauge.resetScale();
      gauge.dispBase = 0;
      gauge.setTarget(0);
      el.testHero.dataset.phase = "download";
      el.testPhase.textContent = "DOWNLOAD";
      el.testCaption.textContent = caption;
      el.testUnit.textContent = unitDef().label;
      el.testValue.textContent = "--";
    } else if (phase === "upload") {
      gauge.setMode("up");
      gauge.clearReadout();
      gauge.setTarget(0);
      el.testHero.dataset.phase = "upload";
      el.testPhase.textContent = "UPLOAD";
      el.testCaption.textContent = caption;
      el.testUnit.textContent = unitDef().label;
      el.testValue.textContent = "--";
      el.testUp.textContent = "--";
    }
  }

  function onTestPing(pingMs, count) {
    if (!(pingMs > 0)) return;
    var txt = formatMs(pingMs);
    el.testPing.textContent = txt + " ms";
    gauge.setMode("ping");
    gauge.setReadout(txt, "ms");
    el.testHero.dataset.phase = "ping";
    el.testPhase.textContent = "PING";
    el.testValue.textContent = txt;
    el.testUnit.textContent = "ms";
    el.testCaption.textContent = "Latency check ho rahi hai… (" + Math.min(count, 5) + "/5)";
  }

  function onTestDown(bps) {
    var p = speedParts(bps);
    el.testHero.dataset.phase = "download";
    el.testPhase.textContent = "DOWNLOAD";
    el.testValue.textContent = p.value;
    el.testUnit.textContent = p.unit;
    el.testDown.textContent = formatSpeed(bps);
    el.testProgress.style.width = clamp(test.progress, 0, 100) + "%";
  }

  function onTestUp(bps) {
    if (!(bps > 0)) return;
    var p = speedParts(bps);
    el.testHero.dataset.phase = "upload";
    el.testPhase.textContent = "UPLOAD";
    el.testValue.textContent = p.value;
    el.testUnit.textContent = p.unit;
    el.testUp.textContent = formatSpeed(bps);
    el.testProgress.style.width = clamp(test.progress, 0, 100) + "%";
  }

  function onGaugeLive(kind, bps) {
    gauge.setMode(kind === "up" ? "up" : "down");
    gauge.setTarget(bps);
  }

  function onTestDone(result) {
    lastResult = result;
    // HUD ab is test ka result dikhata hai (jab tak Live dobara start na ho)
    view.downBps = result.downBps;
    view.upBps = result.upBps;
    view.peakDown = result.downBps;
    view.peakUp = result.upBps;
    view.pingMs = result.ping;
    view.jitterMs = result.jitter;
    gauge.setMode("down");
    gauge.clearReadout();
    gauge.setTarget(result.downBps);
    renderUploadTile(result.upBps);
    renderLatencyTiles();
    renderPeak();

    var p = speedParts(result.downBps);
    testSetHero("done", p.value, p.unit, "Test poora hua — result neeche dekhein.", 100);
    el.testPing.textContent = Math.round(result.ping) + " ms";
    el.testDown.textContent = formatSpeed(result.downBps);
    el.testUp.textContent = formatSpeed(result.upBps);
    setTestButton(false);
    renderResultCard(result);
    renderRecentTests();
    renderStatus();
    releaseWakeIfIdle();
    toast("Speed Test poora hua ✓");
    if (test.resumeLive && navigator.onLine !== false) {
      test.resumeLive = false;
      setTimeout(function () { if (!test.running && !live.running) live.start(); }, 1000);
    }
  }

  function onTestCancelled(reason) {
    setTestButton(false);
    if (reason === "hidden") {
      if (test.resumeLive) state.resumeLiveOnVisible = true;
      test.resumeLive = false;
      testSetHero("idle", "--", unitDef().label, "Test pause ho gaya tha — dobara start karein.", 0);
      gauge.setMode("down");
      gauge.clearReadout();
      gauge.setTarget(view.downBps || 0);
      renderStatus();
      releaseWakeIfIdle();
      return;
    }
    if (reason === "live") test.resumeLive = false;
    gauge.setMode("down");
    gauge.clearReadout();
    gauge.setTarget(view.downBps || 0);
    testSetHero("idle", "--", unitDef().label, "Test rok diya gaya — dobara try karein.", 0);
    renderStatus();
    releaseWakeIfIdle();
    if (reason === "user") {
      toast("Test rok diya gaya");
      if (test.resumeLive && navigator.onLine !== false) {
        test.resumeLive = false;
        live.start();
      }
    }
  }

  function onTestError() {
    setTestButton(false);
    testSetHero("error", "--", unitDef().label, "Test fail ho gaya — internet connection check karke dobara try karein.", 0);
    renderStatus();
    releaseWakeIfIdle();
    toast("Test fail — internet connection check karein");
    if (test.resumeLive && navigator.onLine !== false) {
      test.resumeLive = false;
      live.start();
    }
  }

  // ------------------------------------------------------------
  // 18. Result card + recent tests
  // ------------------------------------------------------------
  function verdictFor(bps) {
    var mbps = bps * 8 / 1e6;
    if (mbps >= 100) return { label: "FAST", tone: "good" };
    if (mbps >= 25) return { label: "GOOD", tone: "mid" };
    if (mbps >= 5) return { label: "OK", tone: "warn" };
    return { label: "SLOW", tone: "bad" };
  }

  function renderResultCard(result) {
    if (!result) { el.resultCard.hidden = true; return; }
    el.resultCard.hidden = false;
    var v = verdictFor(result.downBps);
    var d = new Date(result.ts);
    var when = (dayKey(d) === dayKey() ? "Today" : dayLabel(dayKey(d))) + " · " + timeLabel(result.ts);
    el.resultTitle.textContent = "Cloudflare Speed Test";
    el.resultSub.textContent = when + (result.server ? " · " + result.server : "");
    el.resultVerdict.textContent = v.label;
    el.resultVerdict.dataset.tone = v.tone;
    el.resultDown.textContent = formatSpeed(result.downBps);
    el.resultUp.textContent = formatSpeed(result.upBps);
    el.resultPing.textContent = Math.round(result.ping) + " ms";
    el.resultJitter.textContent = (result.jitter > 0 ? formatMs(result.jitter) : "0") + " ms";
    var meta = state.net.meta;
    var edgeText = (meta && meta.colo) ? "Cloudflare " + serverLabel() : "Cloudflare edge";
    var isp = (meta && meta.asOrganization) ? shortenOrg(meta.asOrganization) : (result.isp || "");
    el.resultFoot.textContent = "Data used: " + formatBytes(result.bytes) + " · Server: " + edgeText + (isp ? " · " + isp : "");
  }

  function renderRecentTests() {
    var tests = state.tests || [];
    if (!tests.length) {
      el.recentHead.hidden = true;
      el.recentList.innerHTML = "";
      return;
    }
    el.recentHead.hidden = false;
    el.recentList.innerHTML = tests.map(function (t) {
      var d = new Date(t.ts);
      var when = (dayKey(d) === dayKey() ? "Today" : dayLabel(dayKey(d))) + " · " + timeLabel(t.ts);
      return '<div class="recent-item">' +
        '<div class="recent-when"><b>' + when + '</b><span>' + escapeHtml(t.server || "Cloudflare") + (t.isp ? " · " + escapeHtml(t.isp) : "") + '</span></div>' +
        '<div class="recent-metrics">' +
        '<span class="r-down">↓ ' + formatSpeed(t.downBps) + '</span>' +
        '<span class="r-up">↑ ' + formatSpeed(t.upBps) + '</span>' +
        '<span class="r-ping">' + Math.round(t.ping) + ' ms</span>' +
        '</div></div>';
    }).join("");
  }

  // ------------------------------------------------------------
  // 19. Units changed → refresh every number on screen
  // ------------------------------------------------------------
  function applyUnits() {
    each("#unitSegment button", function (b) {
      b.setAttribute("aria-pressed", b.dataset.unit === settings.units ? "true" : "false");
    });
    gauge.applyUnits();
    renderUploadTile(view.upBps);
    renderPeak();
    renderResultCard(lastResult);
    renderRecentTests();
    if (el.testHero.dataset.phase === "done" && lastResult) {
      var dp = speedParts(lastResult.downBps);
      el.testValue.textContent = dp.value;
      el.testUnit.textContent = dp.unit;
      el.testDown.textContent = formatSpeed(lastResult.downBps);
      el.testUp.textContent = formatSpeed(lastResult.upBps);
    } else if (test.running && test.downBps > 0 && (test.phase === "download" || test.phase === "upload")) {
      var tp = speedParts(test.phase === "upload" && test.upBps > 0 ? test.upBps : test.downBps);
      el.testValue.textContent = tp.value;
      el.testUnit.textContent = tp.unit;
      el.testDown.textContent = formatSpeed(test.downBps);
      el.testUp.textContent = test.upBps > 0 ? formatSpeed(test.upBps) : "--";
    } else if (el.testHero.dataset.phase === "ping") {
      el.testUnit.textContent = "ms";
    } else if (!test.running) {
      el.testUnit.textContent = unitDef().label;
    }
    graph.draw();
  }

  // ------------------------------------------------------------
  // 20. Data panel (own-test usage only)
  // ------------------------------------------------------------
  function roundedBar(ctx, x, y, w, h, r) {
    r = Math.min(r, w / 2, Math.max(0, h));
    ctx.beginPath();
    ctx.moveTo(x, y + h);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h);
    ctx.closePath();
  }

  function drawDaysChart(days, peak) {
    var canvas = el.daysChart;
    if (!canvas) return;
    var W = canvas.clientWidth;
    var H = canvas.clientHeight || 92;
    if (!W) return;
    var ctx = setupCanvas(canvas, W, H);
    if (!ctx) return;
    ctx.clearRect(0, 0, W, H);

    var n = days.length;              // oldest → newest
    var gap = 4;
    var padX = 1;
    var labelH = 16;
    var top = 6;
    var baseY = H - labelH;
    var maxH = baseY - top;
    var barW = Math.max(3, (W - padX * 2 - gap * (n - 1)) / n);

    // baseline
    ctx.strokeStyle = "rgba(255,255,255,0.07)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, baseY + 0.5);
    ctx.lineTo(W, baseY + 0.5);
    ctx.stroke();

    var todayK = dayKey();
    for (var i = 0; i < n; i++) {
      var d = days[i];
      var val = d.rx + d.tx;
      var x = padX + i * (barW + gap);
      var isToday = d.key === todayK;
      var h = (peak > 0 && val > 0) ? Math.max(3, Math.round(val / peak * maxH)) : 0;
      if (h > 0) {
        var grad = ctx.createLinearGradient(0, baseY - h, 0, baseY);
        grad.addColorStop(0, isToday ? "#ffd60a" : "rgba(255,214,10,0.8)");
        grad.addColorStop(0.55, isToday ? "#7be35f" : "rgba(123,227,95,0.72)");
        grad.addColorStop(1, isToday ? "#30d158" : "rgba(48,209,88,0.55)");
        roundedBar(ctx, x, baseY - h, barW, h, Math.min(5, barW / 2));
        ctx.fillStyle = grad;
        ctx.fill();
      } else {
        ctx.fillStyle = "rgba(255,255,255,0.08)";
        roundedBar(ctx, x, baseY - 3, barW, 3, 1.5);
        ctx.fill();
      }
      var dt = parseDayKey(d.key);
      ctx.font = (isToday ? "700 " : "600 ") + "9.5px system-ui, -apple-system, sans-serif";
      ctx.fillStyle = isToday ? "#30d158" : "rgba(255,255,255,0.36)";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(DAY_NAMES[dt.getDay()].charAt(0), x + barW / 2, baseY + 9);
    }
  }

  function renderDataPanel() {
    if (!el.dataToday) return;
    var today = usage.day();
    var month = usage.month();
    var mKey = monthKey();

    el.dataTodayLabel.textContent = dayLabel(dayKey());
    el.dataToday.textContent = formatBytes(today.rx + today.tx);
    el.dataTodayRx.textContent = formatBytes(today.rx);
    el.dataTodayTx.textContent = formatBytes(today.tx);
    el.dataMonth.textContent = formatBytes(month.rx + month.tx);
    el.dataMonthLabel.textContent = monthLabel(mKey);
    el.dataSession.textContent = formatBytes(usage.session.rx + usage.session.tx);
    el.dataSessionSub.textContent = "↓ " + formatBytes(usage.session.rx) + " · ↑ " + formatBytes(usage.session.tx);

    var keys = lastNDayKeys(14);
    var days = keys.map(function (k) {
      var d = usage.day(k);
      return { key: k, rx: d.rx, tx: d.tx };
    });
    var peak = 0;
    days.forEach(function (d) { peak = Math.max(peak, d.rx + d.tx); });
    el.daysPeak.textContent = peak > 0 ? "peak " + formatBytes(peak) : "peak --";

    drawDaysChart(days, peak);

    var todayK = dayKey();
    var rows = days.slice().reverse().map(function (d) {
      var total = d.rx + d.tx;
      var dt = parseDayKey(d.key);
      var name = d.key === todayK ? "Today" : DAY_NAMES[dt.getDay()] + " " + dt.getDate() + " " + MONTH_NAMES[dt.getMonth()];
      var pct = peak > 0 ? clamp(total / peak * 100, 0, 100) : 0;
      return '<div class="day-row' + (d.key === todayK ? " is-today" : "") + '">' +
        '<span class="day-name">' + name + '</span>' +
        '<div class="day-track">' + (total > 0 ? '<i style="width:' + Math.max(2, pct).toFixed(1) + '%"></i>' : '') + '</div>' +
        '<span class="day-val">' + formatBytes(total) + '<small>↓ ' + formatBytes(d.rx) + ' · ↑ ' + formatBytes(d.tx) + '</small></span>' +
        '</div>';
    });
    el.dayList.innerHTML = rows.join("");

    // months
    var seen = {};
    var mKeys = [];
    Object.keys(usage.days).forEach(function (k) {
      var mk = k.slice(0, 7);
      if (!seen[mk]) { seen[mk] = 1; mKeys.push(mk); }
    });
    if (!seen[mKey]) mKeys.push(mKey);
    mKeys.sort().reverse();
    mKeys = mKeys.slice(0, 12);
    var anyData = false;
    var monthHtml = mKeys.map(function (mk) {
      var m = usage.month(mk);
      var total = m.rx + m.tx;
      if (total > 0) anyData = true;
      return '<div class="month-row' + (mk === mKey ? " is-current" : "") + '">' +
        '<span class="month-name">' + monthLabel(mk) + (mk === mKey ? " · abhi" : "") + '</span>' +
        '<span class="month-val">' + formatBytes(total) + '<small>↓ ' + formatBytes(m.rx) + ' · ↑ ' + formatBytes(m.tx) + '</small></span>' +
        '</div>';
    });
    if (!anyData) monthHtml.push('<div class="empty-note">Abhi tak koi data record nahi hua — Live ya Test chalayein.</div>');
    el.monthList.innerHTML = monthHtml.join("");
  }

  var resetArmTimer = 0;
  function resetResetButton() {
    if (!el.resetUsage) return;
    el.resetUsage.dataset.armed = "0";
    el.resetUsage.textContent = "Data history reset karein";
  }
  function onResetClick() {
    if (el.resetUsage.dataset.armed === "1") {
      if (resetArmTimer) { clearTimeout(resetArmTimer); resetArmTimer = 0; }
      resetResetButton();
      usage.reset();
      renderDataPanel();
      renderUsageStrip();
      toast("Data history reset ho gayi");
      return;
    }
    el.resetUsage.dataset.armed = "1";
    el.resetUsage.textContent = "Pakka reset karein? Dobara dabayein";
    resetArmTimer = setTimeout(function () {
      resetArmTimer = 0;
      resetResetButton();
    }, 3200);
  }

  // ------------------------------------------------------------
  // 21. Tabs
  // ------------------------------------------------------------
  function switchTab(tab) {
    if (!el.panels[tab]) tab = "live";
    state.tab = tab;
    Object.keys(el.panels).forEach(function (k) {
      if (el.panels[k]) el.panels[k].hidden = (k !== tab);
    });
    Object.keys(el.tabs).forEach(function (k) {
      if (!el.tabs[k]) return;
      if (k === tab) el.tabs[k].setAttribute("aria-current", "page");
      else el.tabs[k].removeAttribute("aria-current");
    });
    window.scrollTo(0, 0);
    if (tab === "live") {
      gauge.resize();
      gauge.draw();
      graph.resize();
      graph.draw();
    } else if (tab === "data") {
      renderDataPanel();
    } else if (tab === "test") {
      renderResultCard(lastResult);
      renderRecentTests();
    }
  }

  // ------------------------------------------------------------
  // 22. Sheets (settings / info)
  // ------------------------------------------------------------
  var openSheetEl = null;
  var sheetOpener = null;

  function syncSettingsUI() {
    each("#unitSegment button", function (b) {
      b.setAttribute("aria-pressed", b.dataset.unit === settings.units ? "true" : "false");
    });
    if (el.setWake) el.setWake.checked = !!settings.wake;
    if (el.setAutoLive) el.setAutoLive.checked = !!settings.autoLive;
  }

  function openSheet(id, opener) {
    var sheet = $(id);
    if (!sheet) return;
    if (openSheetEl && openSheetEl !== sheet) closeSheet(true);
    sheetOpener = opener || document.activeElement;
    sheet.hidden = false;
    openSheetEl = sheet;
    document.documentElement.style.overflow = "hidden";
    if (id === "settingsSheet") syncSettingsUI();
    var target = sheet.querySelector(".sheet-close");
    if (target) {
      try { target.focus({ preventScroll: true }); } catch (e) { try { target.focus(); } catch (e2) {} }
    }
  }

  function closeSheet(skipFocus) {
    if (!openSheetEl) return;
    openSheetEl.hidden = true;
    openSheetEl = null;
    document.documentElement.style.overflow = "";
    if (!skipFocus && sheetOpener && typeof sheetOpener.focus === "function") {
      try { sheetOpener.focus({ preventScroll: true }); } catch (e) {}
    }
    sheetOpener = null;
  }

  // ------------------------------------------------------------
  // 23. Install tip (iOS Safari, not in standalone mode)
  // ------------------------------------------------------------
  function isIOSDevice() {
    var ua = navigator.userAgent || "";
    if (/iPad|iPhone|iPod/.test(ua)) return true;
    return navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
  }

  function isStandaloneMode() {
    if (window.navigator.standalone === true) return true;
    try {
      return !!(window.matchMedia && window.matchMedia("(display-mode: standalone)").matches);
    } catch (e) { return false; }
  }

  function setupInstallUI() {
    var standalone = isStandaloneMode();
    if (standalone && el.installBlock) el.installBlock.hidden = true;
    if (standalone || !isIOSDevice()) return;
    if (LS.get(KEY_TIP, false)) return;
    if (document.getElementById("installTip")) return;

    var tip = document.createElement("div");
    tip.className = "install-tip";
    tip.id = "installTip";
    tip.innerHTML = '<span>iPhone par install karein: neeche <b>Share</b> ' +
      '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px" aria-hidden="true"><path d="M12 15V3"/><path d="m8 7 4-4 4 4"/><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/></svg>' +
      ' → <b>Add to Home Screen</b> — phir full-screen app jaisa chalega.</span>' +
      '<button class="install-x" type="button" aria-label="Band karein">×</button>';
    tip.querySelector(".install-x").addEventListener("click", function () {
      LS.set(KEY_TIP, true);
      if (tip.parentNode) tip.parentNode.removeChild(tip);
    });
    var main = document.querySelector(".main");
    if (main && main.parentNode) main.parentNode.insertBefore(tip, main);
  }

  // ------------------------------------------------------------
  // 24. Toast
  // ------------------------------------------------------------
  var toastTimer = 0;
  function toast(msg) {
    if (!el.toast) return;
    el.toast.textContent = msg;
    el.toast.classList.add("show");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastTimer = 0;
      if (el.toast) el.toast.classList.remove("show");
    }, 2800);
  }

  // ------------------------------------------------------------
  // 25. Service worker (offline app shell; probes always go to network)
  // ------------------------------------------------------------
  function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) return;
    if (!/^https?:$/.test(location.protocol)) return;
    navigator.serviceWorker.register("sw.js").then(function () {
      if (el.swState) el.swState.textContent = "offline-ready ✓";
    }).catch(function () {
      if (el.swState) el.swState.textContent = "offline cache off";
    });
  }

  // ------------------------------------------------------------
  // 26. Events + init
  // ------------------------------------------------------------
  function bindEvents() {
    // tabs
    Object.keys(el.tabs).forEach(function (k) {
      if (el.tabs[k]) el.tabs[k].addEventListener("click", function () { switchTab(k); });
    });

    // Live play / pause
    el.liveToggle.addEventListener("click", function () {
      if (live.running) {
        live.stop();
        toast("Live pause ho gaya");
        return;
      }
      if (navigator.onLine === false) {
        toast("Offline hain — internet connection nahi hai");
        return;
      }
      live.start();
    });

    // Speed test start / stop
    el.testStart.addEventListener("click", function () {
      if (test.running) { test.cancel("user"); return; }
      if (navigator.onLine === false) {
        toast("Offline hain — pehle internet on karein");
        return;
      }
      test.start();
    });

    // Clear recent tests
    el.clearTests.addEventListener("click", function () {
      if (!state.tests.length) return;
      state.tests = [];
      lastResult = null;
      LS.set(KEY_TESTS, state.tests);
      renderResultCard(null);
      renderRecentTests();
      setTestButton(false);
      toast("Recent tests clear ho gaye");
    });

    // Reset usage (two taps)
    el.resetUsage.addEventListener("click", onResetClick);

    // Settings sheet
    el.settingsBtn.addEventListener("click", function () { openSheet("settingsSheet", el.settingsBtn); });

    each("#unitSegment button", function (b) {
      b.addEventListener("click", function () {
        if (!UNITS[b.dataset.unit] || settings.units === b.dataset.unit) return;
        settings.units = b.dataset.unit;
        saveSettings();
        syncSettingsUI();
        applyUnits();
        toast("Units: " + UNITS[settings.units].label);
      });
    });

    el.setWake.addEventListener("change", function () {
      settings.wake = !!el.setWake.checked;
      saveSettings();
      if (settings.wake) {
        if (live.running || test.running) acquireWake();
      } else {
        releaseWake();
      }
    });

    el.setAutoLive.addEventListener("change", function () {
      settings.autoLive = !!el.setAutoLive.checked;
      saveSettings();
    });

    // Sheets: backdrop click, close buttons, info openers, Escape
    each(".sheet-backdrop", function (backdrop) {
      backdrop.addEventListener("click", function (ev) {
        if (ev.target === backdrop) closeSheet();
      });
    });
    each("[data-close-sheet]", function (btn) {
      btn.addEventListener("click", function () { closeSheet(); });
    });
    each("[data-open-info]", function (btn) {
      btn.addEventListener("click", function () { openSheet("infoSheet", btn); });
    });
    document.addEventListener("keydown", function (ev) {
      if ((ev.key === "Escape" || ev.key === "Esc") && openSheetEl) closeSheet();
    });

    // Network + lifecycle
    window.addEventListener("online", function () {
      handleOnline();
      toast("Internet wapas aa gaya ✓");
      // Offline khula tha (auto-live skipped) to ab shuru karein — manual pause ko override na karein
      if (settings.autoLive && !live.started && !live.running && !test.running && document.visibilityState !== "hidden") {
        live.start();
      }
    });
    window.addEventListener("offline", function () {
      handleOffline();
      toast("Offline — internet connection nahi hai");
    });
    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("pagehide", function () { usage.save(); });
    window.addEventListener("beforeunload", function () { usage.save(); });

    // Resize (debounced) + orientation
    var resizeTimer = 0;
    function refit() {
      gauge.resize();
      gauge.draw();
      graph.resize();
      graph.draw();
      if (state.tab === "data") renderDataPanel();
    }
    window.addEventListener("resize", function () {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () { resizeTimer = 0; refit(); }, 120);
    });
    window.addEventListener("orientationchange", function () {
      setTimeout(refit, 250);
    });
  }

  function init() {
    bindEls();
    graph.init();
    bindEvents();
    syncSettingsUI();

    if (el.gaugeBox) el.gaugeBox.dataset.mode = "down";
    gauge.resetScale();
    gauge.applyUnits();

    renderUploadTile(0);
    renderUsageStrip();
    renderConnLine();
    renderStatus();
    fetchMeta();
    setupInstallUI();
    registerServiceWorker();

    // Pichhle results dikhayein
    if (state.tests.length) {
      lastResult = state.tests[0];
      renderResultCard(lastResult);
      var lp = speedParts(lastResult.downBps);
      testSetHero("done", lp.value, lp.unit, "Aakhri test ka result — neeche details dekhein.", 100);
      el.testPing.textContent = Math.round(lastResult.ping) + " ms";
      el.testDown.textContent = formatSpeed(lastResult.downBps);
      el.testUp.textContent = formatSpeed(lastResult.upBps);
    }
    setTestButton(false);
    renderRecentTests();

    // Canvases: pehla layout hone ke baad size fix karein
    requestAnimationFrame(function () {
      gauge.resetScale();
      gauge.resize();
      gauge.draw();
      graph.resize();
      graph.draw();
    });

    // Har second live graph ka sample
    setInterval(trafficTick, 1000);

    // Auto Live on open
    if (settings.autoLive && navigator.onLine !== false) {
      setTimeout(function () {
        if (!live.running && !live.started && !test.running && document.visibilityState !== "hidden") {
          live.start();
        }
      }, 280);
    }
    if (navigator.onLine === false) handleOffline();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
