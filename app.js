/* ============================================================
   Speed HUD — minimal speed-test PWA
   Sirf 3 cheezein:
     1) Ek tap par download speed test (big gauge par reading)
     2) Total data used (is app ke tests ka, phone me save)
     3) Share button (speed + link)

   Data rules:
   - App khulte hi / idle me: ZERO network requests (na probe, na meta).
   - Data sirf tab use hota hai jab user khud "Speed Test" dabaye.
   - Ek test: max ~3 second transfer, max 20 MB. Test ke baad kuch nahi chalta.
   - Test ke dauran app background me jaye ya offline ho to turant band.
   - Khud se kabhi kuch start nahi hota — hamesha user ka tap.
   ============================================================ */
(function () {
  "use strict";

  var CF_DOWN = "https://speed.cloudflare.com/__down?bytes=";
  var KEY_TIP = "speedhud.tip.v1";
  var KEY_TOTAL = "speedhud.totaldata.v1";

  var CFG = {
    TEST_MS: 3000,              // ek test ka max transfer window
    TEST_MAX_BYTES: 20e6,       // per-test data cap (~20 MB)
    CONNECT_TIMEOUT_MS: 12000,  // connect hi na ho to itne me fail
    PROGRESS_MS: 80,            // UI progress throttle
    MIN_PROGRESS_BYTES: 32 * 1024
  };

  // ------------------------------------------------------------
  // 0. Helpers
  // ------------------------------------------------------------
  function $(id) { return document.getElementById(id); }
  function now() { return performance.now(); }
  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
  function makeAbortError() { var e = new Error("Aborted"); e.name = "AbortError"; return e; }

  var LS = {
    get: function (k, fb) {
      try { var v = localStorage.getItem(k); return v == null ? fb : JSON.parse(v); }
      catch (e) { return fb; }
    },
    set: function (k, v) {
      try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {}
    }
  };

  // ------------------------------------------------------------
  // 1. Formatting (decimal units: 1 MB = 1,000,000 bytes)
  // ------------------------------------------------------------
  function speedParts(bps) {
    if (!isFinite(bps) || bps <= 0) return { value: "--", unit: "MB/s" };
    var v = bps / 1e6;
    if (v >= 100) return { value: v.toFixed(0), unit: "MB/s" };
    if (v >= 1) return { value: v.toFixed(1), unit: "MB/s" };
    if (v >= 0.001) return { value: (v * 1000).toFixed(0), unit: "KB/s" };
    return { value: "0", unit: "KB/s" };
  }

  function formatSpeed(bps) {
    var p = speedParts(bps);
    return p.value + " " + p.unit;
  }

  function formatBytes(bytes) {
    bytes = Math.max(0, Number(bytes) || 0);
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

  function setupCanvas(canvas, w, h) {
    var dpr = Math.min(window.devicePixelRatio || 1, 3);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    var ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return ctx;
  }

  // ------------------------------------------------------------
  // 2. DOM refs + view state
  // ------------------------------------------------------------
  var el = {
    app: $("app"),
    statusPill: $("statusPill"),
    statusText: $("statusText"),
    shareBtn: $("shareBtn"),
    gaugeBox: $("gaugeBox"),
    gaugeCanvas: $("gaugeCanvas"),
    gaugeValue: $("gaugeValue"),
    gaugeUnit: $("gaugeUnit"),
    gaugeLabel: $("gaugeLabel"),
    hint: $("hint"),
    hintText: $("hintText"),
    liveToggle: $("liveToggle"),
    liveToggleText: $("liveToggleText"),
    installBtn: $("installBtn"),
    installBtnText: $("installBtnText"),
    installSheet: $("installSheet"),
    installClose: $("installClose"),
    installBody: $("installBody"),
    totalData: $("totalData"),
    toast: $("toast")
  };

  var savedTotal = LS.get(KEY_TOTAL, 0);
  var view = {
    bps: 0,
    dataBytes: (typeof savedTotal === "number" && isFinite(savedTotal) && savedTotal > 0) ? savedTotal : 0
  };

  // ------------------------------------------------------------
  // 3. Gauge (canvas arc with ticks, gradient arc + knob)
  // ------------------------------------------------------------
  var SCALES = [0.2, 0.4, 1, 2, 4, 10, 20, 40, 100, 200, 400, 1000];
  var DEFAULT_SCALE_INDEX = 2;
  var G_COLORS = { stops: ["#2bd45a", "#6fe36a", "#d4f24c"], glow: "48, 209, 88" };

  var gauge = {
    ctx: null,
    S: 0,
    targetBps: 0,
    dispBase: 0,
    scaleMax: SCALES[DEFAULT_SCALE_INDEX],
    raf: 0,
    lastFrame: 0,

    resetScale: function () {
      this.scaleMax = SCALES[DEFAULT_SCALE_INDEX];
    },

    ensureScale: function (base) {
      var i = SCALES.indexOf(this.scaleMax);
      if (i < 0) {
        this.scaleMax = SCALES[DEFAULT_SCALE_INDEX];
        i = DEFAULT_SCALE_INDEX;
      }
      var need = base * 1.08;
      while (need > this.scaleMax && i < SCALES.length - 1) {
        i++;
        this.scaleMax = SCALES[i];
      }
    },

    renderReadout: function () {
      var p = speedParts(this.targetBps);
      el.gaugeValue.textContent = p.value;
      el.gaugeUnit.textContent = p.unit;
    },

    setTarget: function (bps) {
      bps = Math.max(0, bps || 0);
      this.targetBps = bps;
      this.ensureScale(bps / 1e6);
      this.renderReadout();
      this.kick();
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
      if (S === this.S && canvas.width === Math.round(S * Math.min(window.devicePixelRatio || 1, 3))) return;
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
      var start = Math.PI * 0.75;   // 135°
      var sweep = Math.PI * 1.5;    // 270°
      var col = G_COLORS;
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
    var targetBase = clamp(gauge.targetBps / 1e6, 0, gauge.scaleMax);
    var k = 1 - Math.exp(-dt / 125);
    gauge.dispBase += (targetBase - gauge.dispBase) * k;
    if (Math.abs(targetBase - gauge.dispBase) < gauge.scaleMax * 0.0012) gauge.dispBase = targetBase;
    gauge.draw();
    if (gauge.dispBase !== targetBase) gauge.raf = requestAnimationFrame(gaugeFrame);
  }

  function resetReadout() {
    view.bps = 0;
    if (gauge.raf) { cancelAnimationFrame(gauge.raf); gauge.raf = 0; }
    gauge.dispBase = 0;
    gauge.targetBps = 0;
    gauge.resetScale();
    gauge.renderReadout();
    gauge.draw();
  }

  function setSpeed(bps) {
    view.bps = Math.max(0, bps || 0);
    gauge.setTarget(view.bps);
  }

  // ------------------------------------------------------------
  // 4. Total data counter (sirf is app ke tests ka download)
  // ------------------------------------------------------------
  var dataUiTimer = 0;

  function addData(n) {
    if (!(n > 0)) return;
    view.dataBytes += n;
    if (dataUiTimer) return;
    dataUiTimer = setTimeout(function () {
      dataUiTimer = 0;
      renderData();
    }, 120);
  }

  function renderData() {
    if (dataUiTimer) { clearTimeout(dataUiTimer); dataUiTimer = 0; }
    el.totalData.textContent = formatBytes(view.dataBytes);
    LS.set(KEY_TOTAL, Math.round(view.dataBytes));
  }

  // ------------------------------------------------------------
  // 5. Download speed test (Cloudflare public endpoint, CORS)
  //    - Speed measured from headers received (TTFB not counted)
  //    - Transfer window <= CFG.TEST_MS, bytes <= capBytes
  // ------------------------------------------------------------
  function runDownloadTest(opts) {
    var capBytes = Math.max(1, Math.round(opts.capBytes || 1));
    var durationMs = Math.max(100, opts.durationMs || 3000);
    var connectTimeoutMs = opts.connectTimeoutMs || 12000;

    var ctrl = new AbortController();
    var done = false;
    var timedOut = false;
    var connectTimer = 0;
    var transferTimer = 0;
    var onAbort = null;
    var got = 0;
    var tStart = 0;

    function clearTimers() {
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = 0; }
      if (transferTimer) { clearTimeout(transferTimer); transferTimer = 0; }
    }
    function cleanup() {
      clearTimers();
      if (opts.signal && onAbort) opts.signal.removeEventListener("abort", onAbort);
    }
    function abortNow() { try { ctrl.abort(); } catch (e) {} }

    if (opts.signal) {
      onAbort = function () { abortNow(); };
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    return new Promise(function (resolve, reject) {
      function finish() {
        if (done) return;
        done = true;
        cleanup();
        var duration = Math.max(1, now() - tStart);
        resolve({
          bps: got > 0 ? got * 1000 / duration : 0,
          bytes: got,
          duration: duration,
          aborted: timedOut
        });
      }
      function fail(err) {
        if (done) return;
        done = true;
        cleanup();
        reject(err);
      }

      connectTimer = setTimeout(function () {
        timedOut = true;
        abortNow();
      }, connectTimeoutMs);

      (async function () {
        var res;
        try {
          res = await fetch(CF_DOWN + capBytes, { cache: "no-store", mode: "cors", signal: ctrl.signal });
        } catch (err) {
          if (opts.signal && opts.signal.aborted) { fail(makeAbortError()); return; }
          if (timedOut) { fail(new Error("Timeout")); return; }
          fail(err);
          return;
        }
        if (opts.signal && opts.signal.aborted) { fail(makeAbortError()); return; }
        if (!res.ok) { fail(new Error("HTTP " + res.status)); return; }

        clearTimeout(connectTimer);
        connectTimer = 0;
        tStart = now();

        // measurement window headers milne ke baad hi shuru hoti hai
        transferTimer = setTimeout(function () {
          timedOut = true;
          abortNow();
        }, durationMs);

        var lastUi = 0;
        function report(force) {
          if (!opts.onProgress) return;
          var t = now();
          if (!force && t - lastUi < CFG.PROGRESS_MS) return;
          lastUi = t;
          try { opts.onProgress(got, got * 1000 / Math.max(1, t - tStart)); } catch (e) {}
        }
        function account(n) {
          if (!(n > 0)) return;
          got += n;
          if (opts.onData) { try { opts.onData(n); } catch (e) {} }
        }

        try {
          if (res.body && typeof res.body.getReader === "function") {
            var reader = res.body.getReader();
            while (true) {
              var part = await reader.read();
              if (part.done) break;
              if (part.value && part.value.byteLength) account(part.value.byteLength);
              report(false);
              if (timedOut) { try { reader.cancel(); } catch (e) {} break; }
            }
          } else {
            var buf = await res.arrayBuffer();
            account(buf.byteLength);
          }
          report(true);
          if (opts.signal && opts.signal.aborted) { fail(makeAbortError()); return; }
          finish();
        } catch (err) {
          if (opts.signal && opts.signal.aborted) { fail(makeAbortError()); return; }
          if (got > 0) { report(true); finish(); return; }
          if (timedOut) { fail(new Error("Timeout")); return; }
          fail(err);
        }
      })();
    });
  }

  // ------------------------------------------------------------
  // 6. Speed test state machine
  // ------------------------------------------------------------
  var test = {
    running: false,
    gen: 0,
    ctrl: null,
    state: "ready",   // ready | done | cancelled | error
    note: "",         // user | hidden | offline | error
    lastBps: 0,
    lastBytes: 0
  };

  function startTest() {
    if (test.running) return;
    if (navigator.onLine === false) {
      toast("Internet nahi hai — connection check karein");
      render();
      return;
    }
    test.running = true;
    test.state = "ready";
    test.gen++;
    test.ctrl = new AbortController();
    test.lastBps = 0;
    test.lastBytes = 0;

    var gen = test.gen;
    resetReadout();
    render();

    runDownloadTest({
      capBytes: CFG.TEST_MAX_BYTES,
      durationMs: CFG.TEST_MS,
      connectTimeoutMs: CFG.CONNECT_TIMEOUT_MS,
      signal: test.ctrl.signal,
      onData: addData,
      onProgress: function (bytes, bps) {
        if (!test.running || gen !== test.gen) return;
        if (bytes < CFG.MIN_PROGRESS_BYTES) return;
        setSpeed(bps);
      }
    }).then(function (res) {
      if (gen !== test.gen) return;
      test.running = false;
      test.ctrl = null;
      if (res.bytes > 0 && res.bps > 0) {
        test.state = "done";
        test.lastBps = res.bps;
        test.lastBytes = res.bytes;
        // Final reading ke hisaab se scale set karein (progress ke spike se bada hua scale reset)
        gauge.resetScale();
        setSpeed(res.bps);
        renderData();
        render();
        toast("Test poora hua ✓");
      } else {
        test.state = "error";
        test.note = "error";
        render();
      }
    }).catch(function (err) {
      if (gen !== test.gen) return;
      test.running = false;
      test.ctrl = null;
      test.state = (err && err.name === "AbortError") ? "cancelled" : "error";
      test.note = (err && err.name === "AbortError") ? "user" : "error";
      renderData();
      render();
    });
  }

  function cancelTest(reason) {
    if (!test.running) return;
    test.gen++; // promise handlers invalid
    test.running = false;
    test.state = "cancelled";
    test.note = reason || "user";
    if (test.ctrl) { try { test.ctrl.abort(); } catch (e) {} test.ctrl = null; }
    renderData();
    render();
    if (reason === "user") toast("Test rok diya gaya");
  }

  // ------------------------------------------------------------
  // 7. UI render — status pill, button, hint
  // ------------------------------------------------------------
  function render() {
    var offline = navigator.onLine === false;
    var pillState, label;
    if (offline) { pillState = "offline"; label = "OFFLINE"; }
    else if (test.running) { pillState = "live"; label = "TESTING"; }
    else if (test.state === "done") { pillState = "done"; label = "DONE"; }
    else { pillState = "idle"; label = "READY"; }

    el.statusPill.dataset.state = pillState;
    el.statusText.textContent = label;

    var running = test.running;
    el.liveToggle.dataset.live = running ? "true" : "false";
    el.liveToggle.classList.toggle("btn-stop", running);
    el.liveToggle.setAttribute("aria-pressed", running ? "true" : "false");
    el.liveToggleText.textContent = running
      ? "Test rok dein"
      : (test.state === "done" ? "Dobara test karein" : "Speed Test shuru karein");

    var h;
    if (offline) {
      h = "Internet nahi hai — connection aane par <b>Speed Test</b> dabayein.";
    } else if (running) {
      h = "Test chal raha hai… <b>Test rok dein</b> se turant band.";
    } else if (test.state === "done") {
      h = "Test poora — <b>" + formatSpeed(test.lastBps) + " ↓</b> · is test me <b>" + formatBytes(test.lastBytes) + "</b> use hua.";
    } else if (test.state === "cancelled") {
      h = test.note === "hidden"
        ? "Test pause ho gaya tha — dobara try karein."
        : "Test rok diya gaya — dobara try karein.";
    } else if (test.state === "error") {
      h = "Test fail ho gaya — internet check karke dobara try karein.";
    } else {
      h = "Speed dekhne ke liye <b>Speed Test</b> dabayein — tabhi data use hoga.";
    }
    if (el.hint.dataset.text !== h) {
      el.hint.dataset.text = h;
      if (el.hintText) el.hintText.innerHTML = h;
      else el.hint.innerHTML = h;
    }
  }

  // ------------------------------------------------------------
  // 8. Toast
  // ------------------------------------------------------------
  var toastTimer = 0;

  function toast(msg) {
    if (!el.toast) return;
    el.toast.textContent = msg;
    el.toast.classList.add("show");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastTimer = 0;
      el.toast.classList.remove("show");
    }, 2400);
  }

  // ------------------------------------------------------------
  // 9. Share — iOS share sheet (navigator.share), fallback: copy
  // ------------------------------------------------------------
  function shareUrl() {
    return location.origin + location.pathname.replace(/index\.html$/, "");
  }

  function legacyCopy(text) {
    try {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-1000px";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      var ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch (e) {
      return false;
    }
  }

  function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      return navigator.clipboard.writeText(text).then(
        function () { return true; },
        function () { return legacyCopy(text); }
      );
    }
    return Promise.resolve(legacyCopy(text));
  }

  function copyShareFallback(text, url) {
    copyText(text + "\n" + url).then(function (ok) {
      toast(ok ? "Speed + link copy ho gaya ✓" : "Copy nahi ho paya");
    });
  }

  function onShareClick() {
    var text = view.bps > 0
      ? "Meri internet speed abhi " + formatSpeed(view.bps) + " hai ⚡"
      : "Speed HUD — internet speed check karein";
    var url = shareUrl();

    if (typeof navigator.share === "function") {
      var shared;
      try {
        shared = navigator.share({ title: "Speed HUD", text: text, url: url });
      } catch (e) {
        copyShareFallback(text, url);
        return;
      }
      if (shared && typeof shared.then === "function") {
        shared.then(function () {}, function (err) {
          if (err && err.name === "AbortError") return; // user ne share sheet band kiya
          copyShareFallback(text, url);
        });
      }
      return;
    }
    copyShareFallback(text, url);
  }

  // ------------------------------------------------------------
  // 10. Home Screen install — alag button + step-by-step guide sheet
  //     (koi network request nahi; sab kuch device par)
  // ------------------------------------------------------------
  var deferredPrompt = null;
  var sheetOpen = false;
  var sheetHideTimer = 0;

  function detectEnv() {
    var ua = navigator.userAgent || "";
    var iOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    var standalone = navigator.standalone === true ||
      !!(window.matchMedia && (window.matchMedia("(display-mode: standalone)").matches ||
        window.matchMedia("(display-mode: fullscreen)").matches));
    var android = /Android/i.test(ua);
    var inApp = /(FBAN|FBAV|FB_IAB|Instagram|Line\/|WhatsApp|MicroMessenger|Snapchat|TikTok|musical_ly)/i.test(ua);
    var browser = "browser";
    if (iOS) {
      if (inApp) browser = "app";
      else if (/CriOS/i.test(ua)) browser = "Chrome";
      else if (/FxiOS/i.test(ua)) browser = "Firefox";
      else if (/EdgiOS/i.test(ua)) browser = "Edge";
      else if (/OPiOS/i.test(ua)) browser = "Opera";
      else if (/GSA\//i.test(ua)) browser = "Google app";
      else if (/Safari\//.test(ua)) browser = "Safari";
    }
    return { ua: ua, iOS: iOS, standalone: standalone, android: android, inApp: inApp, browser: browser };
  }

  function inAppName(ua) {
    if (/WhatsApp/i.test(ua)) return "WhatsApp";
    if (/Instagram/i.test(ua)) return "Instagram";
    if (/Messenger/i.test(ua)) return "Messenger";
    if (/FBAN|FBAV|FB_IAB/i.test(ua)) return "Facebook";
    if (/TikTok|musical_ly/i.test(ua)) return "TikTok";
    if (/Snapchat/i.test(ua)) return "Snapchat";
    if (/MicroMessenger/i.test(ua)) return "WeChat";
    if (/Line\//i.test(ua)) return "LINE";
    return "App";
  }

  var COPY_ICO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2.2"/><path d="M5 15h-.2A1.8 1.8 0 0 1 3 13.2V5.8A1.8 1.8 0 0 1 4.8 4h7.4A1.8 1.8 0 0 1 14 5.8V6"/></svg>';

  function stepHtml(n, html) {
    return '<li class="sheet-step"><span class="step-num">' + n + '</span><span class="step-text">' + html + '</span></li>';
  }

  function tipHtml(html) {
    return '<small class="sheet-tip">' + html + '</small>';
  }

  function copyBtnHtml() {
    return '<button class="btn-copy" id="copyLinkBtn" type="button">' + COPY_ICO + '<span>Link copy karein</span></button>';
  }

  function buildGuide(env) {
    var callout = "", intro = "", steps = [], note = "", copyWhere = "";

    if (env.iOS && env.browser === "Safari") {
      intro = "Aap Safari me hain — bas <b>3 steps</b>:";
      steps = [
        "<b>Safari</b> ke neeche beech me <b>Share</b> (⬆️) button dabayein." +
          tipHtml("Page ke andar upar-right wala Share icon mat dabayein — woh sirf speed share karta hai."),
        "Menu ko <b>neeche scroll</b> karein → <b>Add to Home Screen</b> par tap karein." +
          tipHtml("Option na mile to <b>Edit Actions</b> → <b>Add to Home Screen</b> ke aage ➕ lagayein."),
        "Upar right me <b>Add</b> dabayein."
      ];
      note = "Bas! Home Screen par <b>Speed HUD</b> ka green meter icon aa jayega.";
      copyWhere = "bottom";
    } else if (env.iOS) {
      var where = env.inApp ? inAppName(env.ua) + " ke andar" : env.browser;
      callout = "Aap abhi <b>" + where + "</b> hain — yahan Add to Home Screen option nahi milta. Pehle Safari me kholein:";
      steps = [
        "Neeche <b>Link copy karein</b> dabayein." +
          (env.inApp ? tipHtml("Ya upar <b>•••</b> dabayein → <b>Open in Safari</b>.") : ""),
        "iPhone me <b>Safari</b> kholein aur address bar me link paste karke kholein.",
        "Phir Safari me: <b>Share</b> → <b>Add to Home Screen</b> → <b>Add</b>."
      ];
      note = "Add karte hi Home Screen par <b>Speed HUD</b> ka icon aa jayega.";
      copyWhere = "top";
    } else if (env.android) {
      if (env.inApp) {
        callout = "Aap abhi <b>" + inAppName(env.ua) + "</b> ke andar hain — yahan install option nahi milta. Pehle Chrome me kholein:";
        steps = [
          "Upar <b>•••</b> dabayein → <b>Open in Chrome</b> — ya link copy karke Chrome me kholein.",
          "Chrome me upar right me <b>⋮</b> menu dabayein.",
          "<b>Add to Home screen</b> / <b>Install app</b> par tap karein → <b>Install</b>."
        ];
        copyWhere = "top";
      } else {
        intro = "Chrome me bas <b>2 steps</b>:";
        steps = [
          "Upar right me <b>⋮</b> menu dabayein.",
          "<b>Add to Home screen</b> / <b>Install app</b> par tap karein → <b>Install</b>."
        ];
      }
      note = "Home Screen par <b>Speed HUD</b> ka icon aa jayega.";
    } else {
      intro = "Browser me bas <b>2 steps</b>:";
      steps = [
        "Chrome / Edge: address bar me <b>install icon</b> dabayein, ya <b>⋮</b> menu → <b>Install Speed HUD</b>.",
        "Safari (Mac): menu bar me <b>File</b> → <b>Add to Dock</b>."
      ];
      note = "Install ke baad Speed HUD apni alag window me khulega.";
    }

    var html = "";
    if (callout) html += '<div class="sheet-callout">' + callout + '</div>';
    if (copyWhere === "top") html += copyBtnHtml();
    if (deferredPrompt && !env.iOS) {
      html += '<button class="btn-copy btn-install-now" id="installNowBtn" type="button"><span>Abhi install karein</span></button>';
    }
    if (intro) html += '<p class="sheet-intro">' + intro + '</p>';
    html += '<ol class="sheet-steps">' + steps.map(function (s, i) { return stepHtml(i + 1, s); }).join("") + '</ol>';
    if (note) html += '<p class="sheet-note">' + note + '</p>';
    if (copyWhere === "bottom") html += copyBtnHtml();
    return html;
  }

  function openInstallSheet() {
    if (!el.installSheet || sheetOpen) return;
    sheetOpen = true;
    if (sheetHideTimer) { clearTimeout(sheetHideTimer); sheetHideTimer = 0; }
    if (el.installBody) el.installBody.innerHTML = buildGuide(detectEnv());
    el.installSheet.hidden = false;
    document.documentElement.style.overflow = "hidden";
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        if (sheetOpen) el.installSheet.classList.add("show");
      });
    });
    try { el.installClose.focus({ preventScroll: true }); } catch (e) {}
  }

  function closeInstallSheet() {
    if (!sheetOpen || !el.installSheet) return;
    sheetOpen = false;
    el.installSheet.classList.remove("show");
    document.documentElement.style.overflow = "";
    if (sheetHideTimer) clearTimeout(sheetHideTimer);
    sheetHideTimer = setTimeout(function () {
      sheetHideTimer = 0;
      if (!sheetOpen) el.installSheet.hidden = true;
    }, 240);
    try { el.installBtn.focus({ preventScroll: true }); } catch (e) {}
  }

  function updateInstallBtnLabel() {
    if (el.installBtnText) el.installBtnText.textContent = deferredPrompt ? "App install karein" : "Home Screen par add karein";
  }

  function triggerPrompt() {
    if (!deferredPrompt) { openInstallSheet(); return; }
    var p = deferredPrompt;
    deferredPrompt = null;
    try {
      p.prompt();
      if (p.userChoice && typeof p.userChoice.then === "function") {
        p.userChoice.then(function (choice) {
          if (choice && choice.outcome === "accepted") toast("Install ho raha hai…");
          updateInstallBtnLabel();
        }, function () { updateInstallBtnLabel(); });
      }
      updateInstallBtnLabel();
    } catch (e) {
      openInstallSheet();
    }
  }

  function onCopyLink() {
    var env = detectEnv();
    copyText(shareUrl()).then(function (ok) {
      if (!ok) { toast("Copy nahi ho paya"); return; }
      toast(env.iOS && env.browser !== "Safari"
        ? "Link copy ho gaya ✓ — Safari me paste karein"
        : "Link copy ho gaya ✓");
      var b = $("copyLinkBtn");
      if (b) {
        b.classList.add("done");
        var t = b.querySelector("span");
        if (t) t.textContent = "Copy ho gaya ✓";
      }
    });
  }

  function onInstallBtnClick() {
    if (deferredPrompt) triggerPrompt();
    else openInstallSheet();
  }

  function onInstallBodyClick(e) {
    var t = e.target;
    if (!t || typeof t.closest !== "function") return;
    if (t.closest("#copyLinkBtn")) { onCopyLink(); return; }
    if (t.closest("#installNowBtn")) triggerPrompt();
  }

  function setupInstallTip(env) {
    if (LS.get(KEY_TIP, false) === true) return;

    var tip = document.createElement("div");
    tip.className = "install-tip";
    tip.id = "installTip";
    tip.innerHTML =
      '<button class="install-open" type="button" aria-label="Home Screen par add karne ke steps dekhein">' +
        '<span class="install-ico" aria-hidden="true">' +
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">' +
            '<path d="M12 14.5V3.8"/><path d="m7.8 7.8 4.2-4.2 4.2 4.2"/>' +
            '<path d="M8 10.5H6.3A1.8 1.8 0 0 0 4.5 12.3v6.4A1.8 1.8 0 0 0 6.3 20.5h11.4a1.8 1.8 0 0 0 1.8-1.8v-6.4a1.8 1.8 0 0 0-1.8-1.8H16"/>' +
          '</svg>' +
        '</span>' +
        '<span class="install-text"><b>Home Screen par add karein</b> — steps dekhein</span>' +
      '</button>' +
      '<button class="install-x" type="button" aria-label="Install tip band karein">×</button>';

    var main = document.querySelector(".main");
    main.parentNode.insertBefore(tip, main);

    tip.querySelector(".install-open").addEventListener("click", openInstallSheet);
    tip.querySelector(".install-x").addEventListener("click", function () {
      LS.set(KEY_TIP, true);
      tip.remove();
    });
  }

  function setupInstallUI() {
    var env = detectEnv();

    // Already Home Screen app me khula hai → install option ki zaroorat nahi
    if (env.standalone) {
      if (el.installBtn) el.installBtn.hidden = true;
      return;
    }

    if (el.installBtn) {
      el.installBtn.hidden = false;
      el.installBtn.addEventListener("click", onInstallBtnClick);
    }
    if (el.installClose) el.installClose.addEventListener("click", closeInstallSheet);
    if (el.installSheet) {
      el.installSheet.addEventListener("click", function (e) {
        if (e.target === el.installSheet) closeInstallSheet();
      });
    }
    if (el.installBody) el.installBody.addEventListener("click", onInstallBodyClick);

    document.addEventListener("keydown", function (e) {
      if ((e.key === "Escape" || e.key === "Esc") && sheetOpen) closeInstallSheet();
    });

    window.addEventListener("beforeinstallprompt", function (e) {
      e.preventDefault();
      deferredPrompt = e;
      updateInstallBtnLabel();
    });
    window.addEventListener("appinstalled", function () {
      deferredPrompt = null;
      if (el.installBtn) el.installBtn.hidden = true;
      closeInstallSheet();
      toast("Home Screen par add ho gaya ✓");
    });

    if (env.iOS) setupInstallTip(env);
  }

  // ------------------------------------------------------------
  // 11. Events + init
  // ------------------------------------------------------------
  function onToggle() {
    if (test.running) cancelTest("user");
    else startTest();
  }

  function registerSW() {
    if (!("serviceWorker" in navigator)) return;
    window.addEventListener("load", function () {
      try {
        navigator.serviceWorker.register("sw.js").catch(function () {});
      } catch (e) {}
    });
  }

  function init() {
    gauge.resetScale();
    gauge.renderReadout();
    render();
    renderData();
    setupInstallUI();

    el.liveToggle.addEventListener("click", onToggle);
    el.shareBtn.addEventListener("click", onShareClick);

    window.addEventListener("offline", function () {
      if (test.running) cancelTest("offline");
      else render();
    });
    window.addEventListener("online", function () {
      render(); // koi auto-start nahi
    });

    document.addEventListener("visibilitychange", function () {
      // Background me jate hi test band; wapas aane par khud shuru NAHI
      if (document.hidden && test.running) cancelTest("hidden");
    });

    var resizeTimer = 0;
    window.addEventListener("resize", function () {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () { resizeTimer = 0; gauge.resize(); }, 100);
    });
    window.addEventListener("orientationchange", function () {
      setTimeout(function () { gauge.resize(); }, 220);
    });

    if (typeof ResizeObserver === "function" && el.gaugeBox) {
      try {
        new ResizeObserver(function () { gauge.resize(); }).observe(el.gaugeBox);
      } catch (e) {}
    }
    gauge.resize();
    requestAnimationFrame(function () { gauge.resize(); });

    registerSW();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
