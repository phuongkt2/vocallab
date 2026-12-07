/*
 * app.js — VocalLab
 * Module A: Chỉnh tông thời gian thực
 * Module B: Đo quãng giọng
 * Module C: Phòng luyện thanh (Cột hơi, Bắt tông, Chạy gam)
 * Module D: Phòng thu (Beat, tốc độ, A-B loop, biểu đồ cao độ, ghi âm)
 */
(function () {
  'use strict';

  var PP = window.PitchProcessor;
  function $(sel) { return document.querySelector(sel); }
  function $$(sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); }

  /* =====================================================================
   * Tiện ích chung
   * ===================================================================== */
  var Store = {
    get: function (key, fallback) {
      try {
        var raw = localStorage.getItem('vocallab.' + key);
        return raw == null ? fallback : JSON.parse(raw);
      } catch (e) { return fallback; }
    },
    set: function (key, value) {
      try { localStorage.setItem('vocallab.' + key, JSON.stringify(value)); } catch (e) { /* bộ nhớ đầy hoặc bị chặn */ }
    },
    remove: function (key) {
      try { localStorage.removeItem('vocallab.' + key); } catch (e) { /* bỏ qua */ }
    }
  };

  var toastTimer = 0;
  function toast(msg, isError, ms) {
    var el = $('#toast');
    el.textContent = msg;
    el.classList.toggle('error', !!isError);
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, ms || 3200);
  }

  var COLORS = { green: '#34d399', yellow: '#fbbf24', red: '#f87171' };
  function centsClass(cents) {
    var a = Math.abs(cents);
    if (a < 15) return 'green';
    if (a <= 30) return 'yellow';
    return 'red';
  }

  function fmtTime(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    var m = Math.floor(sec / 60);
    var s = Math.floor(sec % 60);
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  function stdDev(arr) {
    if (arr.length < 2) return 0;
    var mean = arr.reduce(function (a, b) { return a + b; }, 0) / arr.length;
    var v = arr.reduce(function (a, b) { return a + (b - mean) * (b - mean); }, 0) / arr.length;
    return Math.sqrt(v);
  }

  function isNative() {
    return !!(window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform());
  }

  var currentView = 'tuner';

  /* =====================================================================
   * Audio Engine: AudioContext + Micro + YIN
   * ===================================================================== */
  var Engine = {
    ctx: null,
    stream: null,
    micSource: null,
    analyser: null,
    buf: null,
    detector: null,
    smoother: null,
    micOn: false,
    rafId: 0,
    wakeLock: null,
    listeners: [],
    frame: { freq: 0, prob: 0, rms: 0, db: -100, info: null, time: 0 },

    getContext: function () {
      if (!this.ctx) {
        var AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) {
          toast('Thiết bị không hỗ trợ Web Audio API.', true);
          throw new Error('No Web Audio');
        }
        this.ctx = new AC({ latencyHint: 'interactive' });
      }
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(function () {});
      return this.ctx;
    },

    startMic: function () {
      var self = this;
      if (self.micOn) return Promise.resolve(true);
      if (!window.isSecureContext && location.hostname !== 'localhost') {
        toast('Micro chỉ hoạt động qua HTTPS hoặc trong bản APK.', true, 5000);
        return Promise.resolve(false);
      }
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        toast('Trình duyệt này không hỗ trợ truy cập micro.', true, 5000);
        return Promise.resolve(false);
      }
      var ctx;
      try { ctx = self.getContext(); } catch (e) { return Promise.resolve(false); }

      return navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 1
        },
        video: false
      }).then(function (stream) {
        return ctx.resume().catch(function () {}).then(function () {
          self.stream = stream;
          self.micSource = ctx.createMediaStreamSource(stream);
          self.analyser = ctx.createAnalyser();
          self.analyser.fftSize = 2048;
          self.analyser.smoothingTimeConstant = 0;
          self.micSource.connect(self.analyser);
          self.buf = new Float32Array(self.analyser.fftSize);
          self.byteBuf = new Uint8Array(self.analyser.fftSize);
          self.detector = new PP.YinDetector(ctx.sampleRate, self.analyser.fftSize, {
            threshold: 0.15, minFreq: 60, maxFreq: 1100
          });
          self.smoother = new PP.PitchSmoother(5);
          self.micOn = true;

          var track = stream.getAudioTracks()[0];
          if (track) track.addEventListener('ended', function () { self.stopMic(); });

          self.requestWakeLock();
          self.loop();
          self.emitChange();
          return true;
        });
      }).catch(function (err) {
        var name = err && err.name;
        var msg;
        if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
          msg = 'Quyền micro bị từ chối. Vào Cài đặt → Ứng dụng → VocalLab → Quyền → bật Micro, rồi thử lại.';
        } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
          msg = 'Không tìm thấy micro trên thiết bị.';
        } else if (name === 'NotReadableError' || name === 'TrackStartError') {
          msg = 'Micro đang bị ứng dụng khác sử dụng. Hãy đóng ứng dụng đó rồi thử lại.';
        } else {
          msg = 'Không mở được micro: ' + (err && err.message ? err.message : name || 'lỗi không xác định');
        }
        toast(msg, true, 6000);
        return false;
      });
    },

    stopMic: function () {
      if (!this.micOn) return;
      this.micOn = false;
      cancelAnimationFrame(this.rafId);
      if (this.stream) this.stream.getTracks().forEach(function (t) { t.stop(); });
      try { this.micSource.disconnect(); } catch (e) { /* đã ngắt */ }
      this.stream = null;
      this.micSource = null;
      this.frame = { freq: 0, prob: 0, rms: 0, db: -100, info: null, time: performance.now() };
      this.releaseWakeLock();
      this.emitChange();
    },

    emitChange: function () {
      document.dispatchEvent(new CustomEvent('mic-change', { detail: { on: this.micOn } }));
    },

    requestWakeLock: function () {
      var self = this;
      if ('wakeLock' in navigator) {
        navigator.wakeLock.request('screen').then(function (lock) { self.wakeLock = lock; }).catch(function () {});
      }
    },
    releaseWakeLock: function () {
      if (this.wakeLock) { this.wakeLock.release().catch(function () {}); this.wakeLock = null; }
    },

    readTimeDomain: function () {
      if (this.analyser.getFloatTimeDomainData) {
        this.analyser.getFloatTimeDomainData(this.buf);
      } else {
        this.analyser.getByteTimeDomainData(this.byteBuf);
        for (var i = 0; i < this.byteBuf.length; i++) this.buf[i] = (this.byteBuf[i] - 128) / 128;
      }
    },

    loop: function () {
      var self = this;
      function tick() {
        if (!self.micOn) return;
        self.readTimeDomain();
        var r = PP.rms(self.buf);
        var freq = 0, prob = 0;
        if (r > 0.008) {
          var res = self.detector.detect(self.buf);
          if (res.freq && res.probability > 0.8) { freq = res.freq; prob = res.probability; }
        }
        var smooth = self.smoother.push(freq);
        self.frame = {
          freq: smooth,
          prob: prob,
          rms: r,
          db: PP.rmsToDb(r),
          info: smooth ? PP.noteInfo(smooth) : null,
          time: performance.now()
        };
        for (var i = 0; i < self.listeners.length; i++) {
          try { self.listeners[i](self.frame); } catch (e) { console.error(e); }
        }
        self.rafId = requestAnimationFrame(tick);
      }
      self.rafId = requestAnimationFrame(tick);
    },

    subscribe: function (fn) {
      var list = this.listeners;
      list.push(fn);
      return function () {
        var i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
      };
    }
  };

  function requireMic() { return Engine.startMic(); }

  // Nút bật/tắt micro trên thanh trên cùng
  var micBtn = $('#micToggle');
  micBtn.addEventListener('click', function () {
    if (Engine.micOn) Engine.stopMic(); else Engine.startMic();
  });
  document.addEventListener('mic-change', function (e) {
    micBtn.setAttribute('aria-pressed', e.detail.on ? 'true' : 'false');
    micBtn.querySelector('.mic-label').textContent = e.detail.on ? 'Micro đang bật' : 'Bật micro';
  });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && Engine.micOn) Engine.requestWakeLock();
  });

  /* =====================================================================
   * Synth Piano (OscillatorNode)
   * ===================================================================== */
  var Synth = {
    master: null,
    voices: [],

    output: function () {
      var ctx = Engine.getContext();
      if (!this.master) {
        this.master = ctx.createGain();
        this.master.gain.value = 0.6;
        var comp = ctx.createDynamicsCompressor();
        comp.threshold.value = -14;
        comp.ratio.value = 4;
        this.master.connect(comp);
        comp.connect(ctx.destination);
      }
      return this.master;
    },

    /**
     * Phát một nốt kiểu piano điện.
     * @param {number} midi số MIDI (60 = C4)
     * @param {number} duration giây
     * @param {number} [when] thời điểm tuyệt đối theo AudioContext, bỏ trống = ngay lập tức
     * @param {number} [velocity] 0..1
     */
    playNote: function (midi, duration, when, velocity) {
      var ctx = Engine.getContext();
      var out = this.output();
      duration = duration || 1;
      velocity = velocity == null ? 0.8 : velocity;
      var t0 = Math.max(ctx.currentTime + 0.01, when || 0);
      var f = PP.midiToFreq(midi);

      var filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.Q.value = 0.6;
      filter.frequency.setValueAtTime(Math.min(9000, f * 9), t0);
      filter.frequency.exponentialRampToValueAtTime(Math.max(500, f * 2.5), t0 + duration + 0.3);

      var env = ctx.createGain();
      filter.connect(env);
      env.connect(out);

      var partials = [[1, 1], [2, 0.42], [3, 0.2], [4, 0.11], [5, 0.055], [6, 0.03]];
      var oscs = [];
      partials.forEach(function (p, i) {
        var o = ctx.createOscillator();
        o.type = i === 0 ? 'triangle' : 'sine';
        o.frequency.value = f * p[0] * (1 + 0.0005 * i); // hơi lệch partial cho giống dây đàn
        var g = ctx.createGain();
        g.gain.value = p[1];
        o.connect(g);
        g.connect(filter);
        oscs.push(o);
      });

      var peak = 0.32 * velocity;
      var releaseStart = t0 + Math.max(0.08, duration);
      var decayEnd = Math.min(t0 + 0.35, releaseStart);
      env.gain.setValueAtTime(0.0001, t0);
      env.gain.exponentialRampToValueAtTime(peak, t0 + 0.008);
      env.gain.exponentialRampToValueAtTime(peak * 0.5, decayEnd);
      if (releaseStart > decayEnd) env.gain.exponentialRampToValueAtTime(peak * 0.3, releaseStart);
      env.gain.exponentialRampToValueAtTime(0.0001, releaseStart + 0.35);
      oscs.forEach(function (o) { o.start(t0); o.stop(releaseStart + 0.4); });

      var voices = this.voices;
      var voice = {
        stop: function () {
          var now = ctx.currentTime;
          try {
            env.gain.cancelScheduledValues(now);
            env.gain.setValueAtTime(Math.max(0.0001, env.gain.value), now);
            env.gain.exponentialRampToValueAtTime(0.0001, now + 0.06);
          } catch (e) { /* bỏ qua */ }
          oscs.forEach(function (o) { try { o.stop(now + 0.08); } catch (e) { /* đã dừng */ } });
        }
      };
      voices.push(voice);
      oscs[0].onended = function () {
        var i = voices.indexOf(voice);
        if (i >= 0) voices.splice(i, 1);
        try { env.disconnect(); } catch (e) { /* bỏ qua */ }
      };
      return voice;
    },

    stopAll: function () {
      this.voices.slice().forEach(function (v) { v.stop(); });
      this.voices = [];
    }
  };

  /* =====================================================================
   * Điều hướng tab
   * ===================================================================== */
  var viewHooks = {}; // { name: {show(), hide()} }

  function showView(name) {
    if (name === currentView) return;
    var prev = currentView;
    if (viewHooks[prev] && viewHooks[prev].hide) viewHooks[prev].hide();
    currentView = name;
    $$('.view').forEach(function (v) { v.classList.toggle('active', v.dataset.view === name); });
    $$('.tab').forEach(function (t) { t.classList.toggle('active', t.dataset.target === name); });
    window.scrollTo(0, 0);
    if (viewHooks[name] && viewHooks[name].show) viewHooks[name].show();
  }
  $$('.tab').forEach(function (t) {
    t.addEventListener('click', function () { showView(t.dataset.target); });
  });

  /* =====================================================================
   * MODULE A — Tuner
   * ===================================================================== */
  (function TunerModule() {
    var el = {
      note: $('#tunerNote'),
      sol: $('#tunerSolfege'),
      hz: $('#tunerHz'),
      cents: $('#tunerCents'),
      target: $('#tunerTarget'),
      status: $('#tunerStatus'),
      needle: $('#gaugeNeedle'),
      marker: $('#centsMarker')
    };
    var holdUntil = 0;
    var idle = true;

    function setIdle(text) {
      idle = true;
      el.note.textContent = '--';
      el.note.style.color = '';
      el.sol.textContent = text;
      el.hz.textContent = '0.0';
      el.cents.textContent = '0';
      el.target.textContent = '--';
      el.needle.style.transform = 'rotate(0deg)';
      el.needle.classList.add('off');
      el.marker.classList.remove('on');
      el.status.className = 'status-badge';
      el.status.textContent = Engine.micOn ? 'Đang nghe...' : 'Chưa có tín hiệu';
    }

    Engine.subscribe(function (frame) {
      if (currentView !== 'tuner') return;
      var info = frame.info;
      var now = frame.time;
      if (info && info.midi >= 36 && info.midi <= 84) { // C2..C6
        idle = false;
        holdUntil = now + 450;
        var c = info.cents;
        var cls = centsClass(c);
        el.note.textContent = info.label;
        el.note.style.color = COLORS[cls];
        el.sol.textContent = info.solfege + ' · ' + info.label + ' – ' + info.targetFreq.toFixed(1) + ' Hz';
        el.hz.textContent = info.freq.toFixed(1);
        el.cents.textContent = (c > 0 ? '+' : '') + c;
        el.target.textContent = info.targetFreq.toFixed(1);
        el.needle.classList.remove('off');
        el.needle.style.transform = 'rotate(' + (c * 1.2) + 'deg)';
        el.marker.classList.add('on');
        el.marker.style.left = (50 + c) + '%';
        var dir = c < 0 ? 'đang hát non (thấp)' : 'đang hát già (cao)';
        el.status.className = 'status-badge ' + cls;
        if (cls === 'green') el.status.textContent = '✓ Chuẩn';
        else if (cls === 'yellow') el.status.textContent = 'Hơi lệch – ' + dir;
        else el.status.textContent = 'Phô – ' + dir;
      } else if (!idle && now > holdUntil) {
        setIdle('Hãy hát một nốt');
      }
    });

    document.addEventListener('mic-change', function (e) {
      setIdle(e.detail.on ? 'Hãy hát một nốt' : 'Bấm "Bật micro" để bắt đầu');
    });

    viewHooks.tuner = {
      show: function () { if (!Engine.micOn) Engine.startMic(); }
    };
    setIdle('Bấm "Bật micro" để bắt đầu');
  })();

  /* =====================================================================
   * MODULE B — Vocal Range Finder
   * ===================================================================== */
  var VOICE_TYPES = [
    { name: 'Bass', vn: 'Nam trầm', low: 40, high: 64, desc: 'Giọng nam trầm – âm sắc dày, ấm, vững ở vùng thấp (khoảng E2–E4).' },
    { name: 'Baritone', vn: 'Nam trung', low: 45, high: 69, desc: 'Giọng nam trung – phổ biến nhất ở nam giới (khoảng A2–A4).' },
    { name: 'Tenor', vn: 'Nam cao', low: 48, high: 72, desc: 'Giọng nam cao – sáng, lên cao tốt (khoảng C3–C5).' },
    { name: 'Alto', vn: 'Nữ trầm', low: 53, high: 77, desc: 'Giọng nữ trầm – ấm, dày (khoảng F3–F5).' },
    { name: 'Soprano', vn: 'Nữ cao', low: 60, high: 84, desc: 'Giọng nữ cao – trong, sáng, lên rất cao (khoảng C4–C6).' }
  ];

  function classifyVoice(low, high) {
    var best = null, bestScore = Infinity;
    VOICE_TYPES.forEach(function (t) {
      var s = 1.5 * Math.pow(low - t.low, 2) + Math.pow(high - t.high, 2);
      if (s < bestScore) { bestScore = s; best = t; }
    });
    return best;
  }

  /** Quãng giọng dùng cho các bài tập (mặc định C3–F4 nếu chưa đo). */
  function getRange() {
    var r = Store.get('vocalRange', {});
    var low = r.low != null ? r.low : null;
    var high = r.high != null ? r.high : null;
    return {
      low: low != null ? low : 48,
      high: high != null ? high : 65,
      measured: low != null && high != null
    };
  }

  (function RangeModule() {
    var el = {
      btnLow: $('#btnMeasureLow'),
      btnHigh: $('#btnMeasureHigh'),
      lowRes: $('#lowResult'),
      highRes: $('#highResult'),
      live: $('#measureLive'),
      liveNote: $('#measureNote'),
      progress: $('#measureProgress'),
      text: $('#measureText'),
      piano: $('#pianoRange'),
      span: $('#rangeSpan'),
      oct: $('#rangeOctaves'),
      type: $('#rangeType'),
      desc: $('#rangeTypeDesc'),
      reset: $('#btnResetRange')
    };
    var measuring = false;
    var MEASURE_MS = 3000;
    var WAIT_MS = 8000;

    function buildPiano() {
      el.piano.innerHTML = '';
      for (var m = 36; m <= 84; m++) {
        var k = document.createElement('div');
        var isBlack = [1, 3, 6, 8, 10].indexOf(m % 12) >= 0;
        k.className = 'piano-key' + (isBlack ? ' black' : '');
        k.dataset.midi = m;
        if (m % 12 === 0) {
          var lbl = document.createElement('span');
          lbl.className = 'klabel';
          lbl.textContent = PP.midiToLabel(m);
          k.appendChild(lbl);
        }
        el.piano.appendChild(k);
      }
    }

    function render() {
      var r = Store.get('vocalRange', {});
      el.lowRes.textContent = r.low != null ? PP.midiToLabel(r.low) + ' · ' + PP.midiToFreq(r.low).toFixed(1) + ' Hz' : 'Chưa đo';
      el.highRes.textContent = r.high != null ? PP.midiToLabel(r.high) + ' · ' + PP.midiToFreq(r.high).toFixed(1) + ' Hz' : 'Chưa đo';
      $$('.piano-key').forEach(function (k) {
        var m = +k.dataset.midi;
        var lo = r.low != null ? r.low : (r.high != null ? r.high : 999);
        var hi = r.high != null ? r.high : (r.low != null ? r.low : -1);
        k.classList.toggle('in', m >= lo && m <= hi);
      });
      if (r.low != null && r.high != null) {
        var semis = r.high - r.low;
        var t = classifyVoice(r.low, r.high);
        el.span.textContent = PP.midiToLabel(r.low) + '–' + PP.midiToLabel(r.high);
        el.oct.textContent = (semis / 12).toFixed(1);
        el.type.textContent = t.name;
        el.desc.textContent = t.vn + ' (' + t.name + '): ' + t.desc + ' Quãng của bạn rộng ' + semis + ' nửa cung.';
        if (r.type !== t.name) { r.type = t.name; r.octaves = +(semis / 12).toFixed(2); Store.set('vocalRange', r); }
      } else {
        el.span.textContent = '--';
        el.oct.textContent = '--';
        el.type.textContent = '--';
        el.desc.textContent = 'Đo cả nốt trầm và nốt cao để xem phân loại giọng.';
      }
      document.dispatchEvent(new CustomEvent('range-change'));
    }

    function measure(kind) {
      if (measuring) return;
      requireMic().then(function (ok) {
        if (!ok) return;
        measuring = true;
        el.btnLow.disabled = true;
        el.btnHigh.disabled = true;
        el.live.classList.remove('hidden');
        el.progress.style.width = '0%';
        el.liveNote.textContent = '--';
        el.text.textContent = kind === 'low'
          ? 'Hạ giọng xuống nốt trầm nhất có thể và ngân đều...'
          : 'Lên nốt cao nhất mà bạn hát thoải mái và ngân đều...';

        var samples = [];
        var begin = performance.now();
        var startT = 0;
        var unsub = Engine.subscribe(function (frame) {
          var now = frame.time;
          if (frame.info && frame.prob > 0.85 && frame.info.midi >= 33 && frame.info.midi <= 88) {
            if (!startT) startT = now;
            samples.push(frame.info.midiFloat);
            el.liveNote.textContent = frame.info.label;
          }
          if (startT) {
            var p = (now - startT) / MEASURE_MS;
            el.progress.style.width = Math.min(100, p * 100) + '%';
            el.text.textContent = 'Giữ nốt... ' + Math.max(0, Math.ceil((MEASURE_MS - (now - startT)) / 1000)) + 's';
            if (p >= 1) finish();
          } else if (now - begin > WAIT_MS) {
            finish();
          }
        });

        function finish() {
          unsub();
          measuring = false;
          el.btnLow.disabled = false;
          el.btnHigh.disabled = false;
          el.live.classList.add('hidden');
          if (samples.length < 15) {
            toast('Chưa nghe rõ giọng. Hãy ngân to, rõ và đều hơn rồi đo lại.', true);
            return;
          }
          var value = kind === 'low' ? PP.percentile(samples, 10) : PP.percentile(samples, 90);
          var midi = Math.round(value);
          var r = Store.get('vocalRange', {});
          r[kind] = midi;
          if (r.low != null && r.high != null && r.low > r.high) {
            var tmp = r.low; r.low = r.high; r.high = tmp;
          }
          r.date = new Date().toISOString();
          Store.set('vocalRange', r);
          toast((kind === 'low' ? 'Nốt trầm nhất: ' : 'Nốt cao nhất: ') + PP.midiToLabel(midi));
          render();
        }
      });
    }

    el.btnLow.addEventListener('click', function () { measure('low'); });
    el.btnHigh.addEventListener('click', function () { measure('high'); });
    el.reset.addEventListener('click', function () {
      Store.remove('vocalRange');
      render();
      toast('Đã xoá kết quả đo.');
    });

    buildPiano();
    render();
  })();

  /* =====================================================================
   * MODULE C — Phòng luyện thanh
   * ===================================================================== */
  var currentDrill = 'breath';
  var drillHooks = {};

  function showDrill(name) {
    if (drillHooks[currentDrill] && drillHooks[currentDrill].stop) drillHooks[currentDrill].stop();
    currentDrill = name;
    $$('.seg').forEach(function (s) { s.classList.toggle('active', s.dataset.drill === name); });
    $$('.drill').forEach(function (d) { d.classList.toggle('active', d.id === 'drill-' + name); });
  }
  $$('.seg').forEach(function (s) {
    s.addEventListener('click', function () { showDrill(s.dataset.drill); });
  });
  viewHooks.drills = {
    hide: function () {
      Object.keys(drillHooks).forEach(function (k) { if (drillHooks[k].stop) drillHooks[k].stop(); });
    }
  };

  /* ---------- C1: Luyện cột hơi ---------- */
  (function BreathDrill() {
    var PHASES = [
      { key: 'inhale', name: 'Hít vào', dur: 4, cue: 72 },
      { key: 'hold', name: 'Giữ hơi', dur: 4, cue: 76 },
      { key: 'exhale', name: 'Xì hơi đều', dur: 20, cue: 67 }
    ];
    var SOUND_DB = -55;
    var el = {
      circle: $('#breathCircle'),
      phase: $('#breathPhase'),
      count: $('#breathCount'),
      dbFill: $('#dbFill'),
      dbValue: $('#dbValue'),
      round: $('#breathRound'),
      rounds: $('#breathRounds'),
      btn: $('#btnBreath'),
      result: $('#breathResult')
    };
    var running = false, raf = 0, round = 0, totalRounds = 3, phaseIdx = 0, phaseStart = 0;
    var exhaleDb = [], results = [];

    el.rounds.value = Store.get('breathRounds', 3);

    // Đồng hồ dB luôn cập nhật khi đang ở tab này
    Engine.subscribe(function (frame) {
      if (currentView !== 'drills' || currentDrill !== 'breath') return;
      var pct = clamp((frame.db + 70) / 60 * 100, 0, 100);
      el.dbFill.style.width = pct + '%';
      el.dbFill.style.background = frame.db > -12 ? COLORS.red : (frame.db > SOUND_DB ? COLORS.green : '#4b5280');
      el.dbValue.textContent = frame.db.toFixed(1) + ' dBFS';
    });
    document.addEventListener('mic-change', function (e) {
      if (!e.detail.on) { el.dbFill.style.width = '0%'; el.dbValue.textContent = '-- dB'; }
    });

    function setPhase(i) {
      phaseIdx = i;
      phaseStart = performance.now();
      var p = PHASES[i];
      el.circle.className = 'breath-circle ' + p.key;
      el.phase.textContent = p.name;
      if (p.key === 'exhale') exhaleDb = [];
      try { Synth.playNote(p.cue, 0.18, 0, 0.5); } catch (e) { /* không có audio */ }
    }

    function evaluateExhale() {
      var total = exhaleDb.length;
      var active = exhaleDb.filter(function (d) { return d > SOUND_DB; });
      if (!Engine.micOn || total === 0) {
        results.push({ round: round, noMic: true });
        return;
      }
      var sustain = (active.length / total) * PHASES[2].dur;
      var sd = stdDev(active);
      var stability = active.length > 10 ? clamp(Math.round(100 - sd * 8), 0, 100) : 0;
      var score = Math.round(0.6 * stability + 0.4 * (sustain / PHASES[2].dur) * 100);
      results.push({ round: round, sustain: sustain, sd: sd, stability: stability, score: score });
    }

    function showResults() {
      if (!results.length) return;
      var html = '';
      var scores = [];
      results.forEach(function (r) {
        if (r.noMic) {
          html += '<div>Hiệp ' + r.round + ': không có dữ liệu micro</div>';
        } else {
          scores.push(r.score);
          html += '<div>Hiệp ' + r.round + ': <b>' + r.score + '/100</b> · duy trì ' + r.sustain.toFixed(1) +
            's · dao động ±' + r.sd.toFixed(1) + ' dB</div>';
        }
      });
      if (scores.length) {
        var avg = Math.round(scores.reduce(function (a, b) { return a + b; }, 0) / scores.length);
        var verdict = avg >= 80 ? 'Cột hơi rất đều!' : avg >= 60 ? 'Khá tốt, cố giữ luồng hơi ổn định hơn.' : 'Cần luyện thêm: xì hơi nhẹ, đều và kéo dài.';
        html = '<strong>Điểm trung bình: ' + avg + '/100</strong><div class="hint" style="margin:4px 0 8px">' + verdict + '</div>' + html;
        var hist = Store.get('breathHistory', []);
        hist.push({ date: new Date().toISOString(), score: avg });
        Store.set('breathHistory', hist.slice(-50));
      }
      el.result.innerHTML = html;
      el.result.classList.remove('hidden');
    }

    function tick() {
      if (!running) return;
      var p = PHASES[phaseIdx];
      var elapsed = (performance.now() - phaseStart) / 1000;
      var remain = Math.max(0, Math.ceil(p.dur - elapsed));
      el.count.textContent = remain;
      var t = clamp(elapsed / p.dur, 0, 1);
      var scale = p.key === 'inhale' ? 0.8 + 0.3 * t : p.key === 'hold' ? 1.1 : 1.1 - 0.3 * t;
      el.circle.style.transform = 'scale(' + scale.toFixed(3) + ')';
      if (p.key === 'exhale' && Engine.micOn) exhaleDb.push(Engine.frame.db);

      if (elapsed >= p.dur) {
        if (phaseIdx < PHASES.length - 1) {
          setPhase(phaseIdx + 1);
        } else {
          evaluateExhale();
          showResults();
          if (round < totalRounds) {
            round++;
            el.round.textContent = 'Hiệp ' + round + '/' + totalRounds;
            setPhase(0);
          } else {
            stop(true);
            return;
          }
        }
      }
      raf = requestAnimationFrame(tick);
    }

    function start() {
      requireMic().then(function (ok) {
        if (!ok) toast('Không có micro: bài tập vẫn chạy nhưng không đo được độ đều hơi thở.', true);
        totalRounds = clamp(parseInt(el.rounds.value, 10) || 3, 1, 10);
        el.rounds.value = totalRounds;
        Store.set('breathRounds', totalRounds);
        running = true;
        round = 1;
        results = [];
        el.result.classList.add('hidden');
        el.btn.textContent = 'Dừng';
        el.btn.classList.remove('btn-primary');
        el.round.textContent = 'Hiệp 1/' + totalRounds;
        setPhase(0);
        raf = requestAnimationFrame(tick);
      });
    }

    function stop(finished) {
      if (!running) return;
      running = false;
      cancelAnimationFrame(raf);
      el.btn.textContent = 'Bắt đầu';
      el.btn.classList.add('btn-primary');
      el.circle.className = 'breath-circle';
      el.circle.style.transform = '';
      el.phase.textContent = finished === true ? 'Hoàn thành!' : 'Sẵn sàng';
      el.count.textContent = '--';
      el.round.textContent = '';
      if (finished === true) toast('Hoàn thành bài luyện cột hơi!');
    }

    el.btn.addEventListener('click', function () { if (running) stop(); else start(); });
    drillHooks.breath = { stop: function () { stop(); } };
  })();

  /* ---------- C2: Luyện bắt tông ---------- */
  (function MatchDrill() {
    var el = {
      target: $('#matchTarget'),
      sub: $('#matchTargetSub'),
      marker: $('#matchMarker'),
      live: $('#matchLive'),
      score: $('#matchScore'),
      btnNew: $('#btnMatchNew'),
      btnReplay: $('#btnMatchReplay'),
      btnSing: $('#btnMatchSing'),
      history: $('#matchHistory'),
      rangeHint: $('#matchRangeHint')
    };
    var target = null;
    var busy = false;
    var timer = 0;
    var unsub = null;
    var LISTEN_MS = 3000;
    var WAIT_MS = 6000;

    function updateRangeHint() {
      var r = getRange();
      el.rangeHint.textContent = r.measured
        ? 'Nốt ngẫu nhiên trong quãng giọng của bạn: ' + PP.midiToLabel(r.low) + ' – ' + PP.midiToLabel(r.high) + '.'
        : 'Chưa đo quãng giọng — đang dùng mặc định C3 – F4. Hãy đo ở tab "Quãng giọng" để bài tập vừa giọng hơn.';
    }
    document.addEventListener('range-change', updateRangeHint);

    function renderHistory() {
      var hist = Store.get('matchHistory', []);
      el.history.innerHTML = '';
      if (!hist.length) return;
      var last = hist.slice(-10);
      var avg = Math.round(last.reduce(function (a, b) { return a + b.score; }, 0) / last.length);
      var head = document.createElement('span');
      head.className = 'chip';
      head.innerHTML = 'TB 10 lượt: <b>' + avg + '</b>';
      el.history.appendChild(head);
      last.slice().reverse().forEach(function (h) {
        var c = document.createElement('span');
        c.className = 'chip';
        c.style.color = h.score >= 85 ? COLORS.green : h.score >= 60 ? COLORS.yellow : COLORS.red;
        c.textContent = h.label + ' ' + h.score;
        el.history.appendChild(c);
      });
    }

    function setButtons() {
      el.btnNew.disabled = busy;
      el.btnReplay.disabled = busy || target == null;
      el.btnSing.disabled = busy || target == null;
    }

    function pickNote() {
      var r = getRange();
      var lo = r.low + 2, hi = r.high - 2;
      if (hi <= lo) { lo = r.low; hi = r.high; }
      var m;
      var guard = 0;
      do {
        m = lo + Math.floor(Math.random() * (hi - lo + 1));
        guard++;
      } while (m === target && hi > lo && guard < 10);
      return m;
    }

    function playTarget(thenListen) {
      busy = true;
      setButtons();
      el.score.classList.add('hidden');
      el.sub.textContent = '🎹 Đang phát nốt mẫu... hãy lắng nghe';
      Synth.playNote(target, 1.3, 0, 0.9);
      clearTimeout(timer);
      timer = setTimeout(function () {
        if (thenListen) listen();
        else { busy = false; setButtons(); el.sub.textContent = PP.midiToSolfege(target) + ' · ' + PP.midiToFreq(target).toFixed(1) + ' Hz'; }
      }, 1700);
    }

    function listen() {
      busy = true;
      setButtons();
      el.score.classList.add('hidden');
      el.sub.textContent = '🎤 Đến lượt bạn — hát lại nốt này!';
      var samples = [];
      var begin = performance.now();
      var startT = 0;
      if (unsub) unsub();
      unsub = Engine.subscribe(function (frame) {
        var now = frame.time;
        if (frame.info && frame.prob > 0.85) {
          if (!startT) startT = now;
          samples.push(frame.info.midiFloat);
          var diff = (frame.info.midiFloat - target) * 100;
          var shift = Math.round(diff / 1200);
          var corrected = diff - shift * 1200;
          el.marker.classList.add('on');
          el.marker.style.left = clamp(50 + corrected, 0, 100) + '%';
          el.live.textContent = frame.info.label + ' (' + (corrected > 0 ? '+' : '') + Math.round(corrected) + '¢)';
          el.live.style.color = COLORS[centsClass(corrected)];
        }
        if (startT) {
          var left = Math.max(0, Math.ceil((LISTEN_MS - (now - startT)) / 1000));
          el.sub.textContent = '🎤 Giữ nốt... ' + left + 's';
          if (now - startT >= LISTEN_MS) done();
        } else if (now - begin > WAIT_MS) {
          done();
        }
      });

      function done() {
        if (unsub) { unsub(); unsub = null; }
        busy = false;
        setButtons();
        el.marker.classList.remove('on');
        el.live.textContent = '--';
        el.live.style.color = '';
        evaluate(samples);
      }
    }

    function evaluate(samples) {
      el.sub.textContent = PP.midiToSolfege(target) + ' · ' + PP.midiToFreq(target).toFixed(1) + ' Hz';
      if (samples.length < 10) {
        el.score.innerHTML = 'Không nghe rõ giọng. Bấm <b>Hát lại</b> và hát to, rõ hơn.';
        el.score.classList.remove('hidden');
        return;
      }
      // bỏ 20% đầu (phần vào nốt) để chấm phần giữ nốt
      var body = samples.slice(Math.floor(samples.length * 0.2));
      var med = PP.median(body);
      var diff = (med - target) * 100;
      var shift = Math.round(diff / 1200);
      var corrected = diff - shift * 1200;
      var abs = Math.abs(corrected);
      var score = abs <= 10 ? 100 : Math.max(0, Math.round(100 - (abs - 10) * 1.2));
      var wobble = stdDev(body) * 100;
      var cls = centsClass(corrected);
      var msg;
      if (cls === 'green') msg = 'Chuẩn tông!';
      else msg = corrected < 0 ? 'Bạn hát hơi non (thấp hơn) ' + Math.round(abs) + ' cents' : 'Bạn hát hơi già (cao hơn) ' + Math.round(abs) + ' cents';
      var octMsg = shift !== 0 ? '<div class="hint">Bạn hát lệch ' + Math.abs(shift) + ' quãng tám (' + (shift > 0 ? 'cao' : 'thấp') + ' hơn) — vẫn tính điểm theo cao độ tương ứng.</div>' : '';
      el.score.innerHTML = '<span class="big" style="color:' + COLORS[cls] + '">' + score + ' điểm</span>' +
        '<div>' + msg + '</div>' +
        '<div class="hint">Bạn hát: ' + PP.midiToLabel(med) + ' · độ rung ±' + Math.round(wobble) + ' cents</div>' + octMsg;
      el.score.classList.remove('hidden');

      var hist = Store.get('matchHistory', []);
      hist.push({ label: PP.midiToLabel(target), score: score, date: Date.now() });
      Store.set('matchHistory', hist.slice(-100));
      renderHistory();
    }

    el.btnNew.addEventListener('click', function () {
      requireMic().then(function (ok) {
        if (!ok) return;
        target = pickNote();
        el.target.textContent = PP.midiToLabel(target);
        playTarget(true);
      });
    });
    el.btnReplay.addEventListener('click', function () { if (target != null && !busy) playTarget(false); });
    el.btnSing.addEventListener('click', function () {
      if (target == null || busy) return;
      requireMic().then(function (ok) { if (ok) listen(); });
    });

    drillHooks.match = {
      stop: function () {
        clearTimeout(timer);
        if (unsub) { unsub(); unsub = null; }
        busy = false;
        setButtons();
        el.marker.classList.remove('on');
        if (target != null) el.sub.textContent = PP.midiToSolfege(target) + ' · ' + PP.midiToFreq(target).toFixed(1) + ' Hz';
      }
    };

    updateRangeHint();
    renderHistory();
    setButtons();
  })();

  /* ---------- C3: Chạy gam ---------- */
  (function ScaleDrill() {
    var STEPS = [0, 2, 4, 5, 7, 5, 4, 2, 0];
    var LABELS = ['Đô', 'Rê', 'Mi', 'Pha', 'Son', 'Pha', 'Mi', 'Rê', 'Đô'];
    var el = {
      notes: $('#scaleNotes'),
      root: $('#scaleRoot'),
      bpm: $('#scaleBpm'),
      bpmVal: $('#scaleBpmValue'),
      ascend: $('#scaleAscend'),
      btn: $('#btnScale'),
      result: $('#scaleResult')
    };
    var running = false, raf = 0, root = 48, roundNum = 0;
    var notes = [];        // [{midi, t, beat, samples:[]}]
    var roundEnd = 0;
    var unsub = null;
    var summaries = [];

    function fillRootOptions() {
      el.root.innerHTML = '';
      for (var m = 36; m <= 77; m++) {
        var o = document.createElement('option');
        o.value = m;
        o.textContent = PP.midiToLabel(m) + ' (' + PP.midiToSolfege(m) + ')';
        el.root.appendChild(o);
      }
      var saved = Store.get('scaleRoot', null);
      var r = getRange();
      var def = saved != null ? saved : clamp(r.low + 2, 36, 77);
      el.root.value = def;
      root = +el.root.value;
    }

    function renderChips() {
      el.notes.innerHTML = '';
      STEPS.forEach(function (s, i) {
        var d = document.createElement('div');
        d.className = 'scale-chip';
        d.innerHTML = '<span class="sn">' + LABELS[i] + '</span><span class="sl">' + PP.midiToLabel(root + s) + '</span>';
        el.notes.appendChild(d);
      });
    }

    function chips() { return el.notes.children; }

    function scheduleRound(startTime) {
      var bpm = +el.bpm.value;
      var beat = 60 / bpm;
      notes = STEPS.map(function (s, i) {
        var n = { midi: root + s, t: startTime + i * beat, beat: beat, samples: [], judged: false };
        Synth.playNote(n.midi, beat * 0.92, n.t, 0.8);
        return n;
      });
      roundEnd = startTime + STEPS.length * beat + beat; // nghỉ 1 phách
      roundNum++;
      renderChips();
    }

    function judge(i) {
      var n = notes[i];
      n.judged = true;
      var chip = chips()[i];
      if (!chip) return;
      chip.classList.remove('current');
      if (n.samples.length < 3) return;
      var med = PP.median(n.samples);
      n.cents = med;
      var cls = centsClass(med);
      chip.classList.add(cls === 'green' ? 'good' : cls === 'yellow' ? 'ok' : 'bad');
    }

    function summarizeRound() {
      var judged = notes.filter(function (n) { return n.cents != null; });
      var good = judged.filter(function (n) { return Math.abs(n.cents) < 15; }).length;
      var avg = judged.length ? judged.reduce(function (a, n) { return a + Math.abs(n.cents); }, 0) / judged.length : null;
      summaries.push({ round: roundNum, root: root, good: good, heard: judged.length, avg: avg });
      var html = '';
      summaries.slice(-6).forEach(function (s) {
        html += '<div>Lượt ' + s.round + ' (gốc ' + PP.midiToLabel(s.root) + '): ' +
          (s.heard ? '<b>' + s.good + '/9</b> nốt chuẩn · lệch TB ' + Math.round(s.avg) + ' cents' : 'không nghe thấy giọng') + '</div>';
      });
      el.result.innerHTML = html;
      el.result.classList.remove('hidden');
    }

    function tick() {
      if (!running) return;
      var ctx = Engine.ctx;
      var now = ctx.currentTime;
      var list = chips();
      for (var i = 0; i < notes.length; i++) {
        var n = notes[i];
        if (now >= n.t && now < n.t + n.beat) {
          if (list[i] && !list[i].classList.contains('current')) list[i].classList.add('current');
        } else if (now >= n.t + n.beat && !n.judged) {
          judge(i);
        }
      }
      if (now >= roundEnd - 0.05) {
        notes.forEach(function (n, idx) { if (!n.judged) judge(idx); });
        summarizeRound();
        if (el.ascend.checked) {
          var r = getRange();
          var maxTop = r.measured ? r.high : 79;
          if (root + 1 + 7 > maxTop) {
            stop();
            toast('Đã chạm nốt cao nhất trong quãng giọng của bạn. Nghỉ ngơi nhé!');
            return;
          }
          root++;
          el.root.value = root;
        }
        scheduleRound(roundEnd);
      }
      raf = requestAnimationFrame(tick);
    }

    function start() {
      requireMic().then(function (ok) {
        if (!ok) toast('Không có micro: vẫn phát gam nhưng không chấm điểm.', true);
        var ctx = Engine.getContext();
        running = true;
        roundNum = 0;
        summaries = [];
        root = +el.root.value;
        Store.set('scaleRoot', root);
        el.btn.textContent = 'Dừng';
        el.btn.classList.remove('btn-primary');
        el.result.classList.add('hidden');
        if (unsub) unsub();
        unsub = Engine.subscribe(function (frame) {
          if (!running || !frame.info || frame.prob < 0.85) return;
          var now = ctx.currentTime;
          for (var i = 0; i < notes.length; i++) {
            var n = notes[i];
            // Bỏ 30% đầu mỗi phách (thời gian vào nốt)
            if (now >= n.t + n.beat * 0.3 && now < n.t + n.beat) {
              var diff = (frame.info.midiFloat - n.midi) * 100;
              diff -= Math.round(diff / 1200) * 1200;
              n.samples.push(diff);
            }
          }
        });
        scheduleRound(ctx.currentTime + 0.3);
        raf = requestAnimationFrame(tick);
      });
    }

    function stop() {
      if (!running) return;
      running = false;
      cancelAnimationFrame(raf);
      if (unsub) { unsub(); unsub = null; }
      Synth.stopAll();
      el.btn.textContent = 'Bắt đầu chạy gam';
      el.btn.classList.add('btn-primary');
      Store.set('scaleRoot', +el.root.value);
      $$('.scale-chip.current').forEach(function (c) { c.classList.remove('current'); });
    }

    el.bpm.value = Store.get('scaleBpm', 90);
    el.bpmVal.textContent = el.bpm.value;
    el.bpm.addEventListener('input', function () {
      el.bpmVal.textContent = el.bpm.value;
      Store.set('scaleBpm', +el.bpm.value);
    });
    el.root.addEventListener('change', function () {
      root = +el.root.value;
      Store.set('scaleRoot', root);
      if (!running) renderChips();
    });
    el.btn.addEventListener('click', function () { if (running) stop(); else start(); });
    document.addEventListener('range-change', function () {
      if (!running && Store.get('scaleRoot', null) == null) {
        var r = getRange();
        el.root.value = clamp(r.low + 2, 36, 77);
        root = +el.root.value;
        renderChips();
      }
    });

    drillHooks.scale = { stop: stop };
    fillRootOptions();
    renderChips();
  })();

  /* =====================================================================
   * MODULE D — Phòng thu
   * ===================================================================== */
  (function StudioModule() {
    var el = {
      file: $('#beatFile'),
      name: $('#beatName'),
      audio: $('#beatAudio'),
      seek: $('#seekBar'),
      loopRegion: $('#loopRegion'),
      cur: $('#timeCur'),
      dur: $('#timeDur'),
      loopInfo: $('#loopInfo'),
      play: $('#btnPlay'),
      back: $('#btnBack5'),
      fwd: $('#btnFwd5'),
      a: $('#btnLoopA'),
      b: $('#btnLoopB'),
      clear: $('#btnLoopClear'),
      speed: $('#speedSlider'),
      speedVal: $('#speedValue'),
      beatVol: $('#beatVol'),
      vocalVol: $('#vocalVol'),
      canvas: $('#pitchCanvas'),
      wave: $('#waveCanvas'),
      graphNote: $('#graphNote'),
      rec: $('#btnRecord'),
      recTimer: $('#recTimer'),
      recList: $('#recList')
    };
    var audio = el.audio;
    var beatUrl = null, beatLoaded = false, beatFileName = '';
    var beatSource = null, beatGain = null, beatRecGain = null, recDest = null, vocalRecGain = null;
    var loopA = null, loopB = null;
    var seeking = false;
    var raf = 0;
    var history = [];        // [{t, m, c}]
    var HISTORY_MS = 8000;
    var recorder = null, recChunks = [], recStart = 0, recCount = 0;
    var recMime = '';

    /* ----- Đồ thị âm thanh ----- */
    function ensureGraph() {
      var ctx = Engine.getContext();
      if (!recDest) {
        recDest = ctx.createMediaStreamDestination();
        vocalRecGain = ctx.createGain();
        vocalRecGain.gain.value = +el.vocalVol.value;
        vocalRecGain.connect(recDest);
      }
      if (!beatSource) {
        beatSource = ctx.createMediaElementSource(audio);
        beatGain = ctx.createGain();
        beatGain.gain.value = +el.beatVol.value;
        beatRecGain = ctx.createGain();
        beatRecGain.gain.value = +el.beatVol.value;
        beatSource.connect(beatGain);
        beatGain.connect(ctx.destination);
        beatSource.connect(beatRecGain);
        beatRecGain.connect(recDest);
      }
    }

    function setTransportEnabled(on) {
      [el.play, el.back, el.fwd, el.a, el.b, el.seek].forEach(function (b) { b.disabled = !on; });
      el.clear.disabled = !on || (loopA == null && loopB == null);
    }

    /* ----- Nạp file beat ----- */
    el.file.addEventListener('change', function () {
      var f = el.file.files && el.file.files[0];
      if (!f) return;
      try { ensureGraph(); } catch (e) { return; }
      if (beatUrl) URL.revokeObjectURL(beatUrl);
      beatUrl = URL.createObjectURL(f);
      beatFileName = f.name.replace(/\.[^.]+$/, '');
      audio.pause();
      audio.src = beatUrl;
      audio.load();
      el.name.textContent = '🎵 ' + f.name;
      beatLoaded = false;
      clearLoop();
      setTransportEnabled(false);
      el.file.value = '';
    });

    audio.addEventListener('loadedmetadata', function () {
      beatLoaded = true;
      el.dur.textContent = fmtTime(audio.duration);
      applySpeed();
      setTransportEnabled(true);
      toast('Đã nạp beat. Bấm ▶ để phát.');
    });
    audio.addEventListener('error', function () {
      if (!audio.src) return;
      toast('Không đọc được file nhạc này. Hãy thử file .mp3 hoặc .wav khác.', true);
      setTransportEnabled(false);
    });
    audio.addEventListener('play', function () { el.play.textContent = '⏸'; el.play.setAttribute('aria-label', 'Tạm dừng'); });
    audio.addEventListener('pause', function () { el.play.textContent = '▶'; el.play.setAttribute('aria-label', 'Phát'); });
    audio.addEventListener('ended', function () {
      if (recorder && recorder.state === 'recording') stopRecording();
    });

    function togglePlay() {
      if (!beatLoaded) return;
      Engine.getContext();
      if (audio.paused) {
        audio.play().catch(function (e) { toast('Không phát được: ' + e.message, true); });
      } else {
        audio.pause();
      }
    }
    el.play.addEventListener('click', togglePlay);
    el.back.addEventListener('click', function () { audio.currentTime = Math.max(0, audio.currentTime - 5); });
    el.fwd.addEventListener('click', function () { audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 5); });

    el.seek.addEventListener('input', function () {
      seeking = true;
      if (audio.duration) el.cur.textContent = fmtTime(el.seek.value / 1000 * audio.duration);
    });
    el.seek.addEventListener('change', function () {
      if (audio.duration) audio.currentTime = el.seek.value / 1000 * audio.duration;
      seeking = false;
    });

    /* ----- Tốc độ phát ----- */
    function applySpeed() {
      var v = +el.speed.value;
      el.speedVal.textContent = v.toFixed(2) + 'x';
      if ('preservesPitch' in audio) audio.preservesPitch = true;
      if ('webkitPreservesPitch' in audio) audio.webkitPreservesPitch = true;
      audio.playbackRate = v;
    }
    el.speed.addEventListener('input', applySpeed);

    /* ----- Âm lượng ----- */
    el.beatVol.addEventListener('input', function () {
      if (beatGain) beatGain.gain.value = +el.beatVol.value;
      if (beatRecGain) beatRecGain.gain.value = +el.beatVol.value;
    });
    el.vocalVol.addEventListener('input', function () {
      if (vocalRecGain) vocalRecGain.gain.value = +el.vocalVol.value;
    });

    /* ----- A-B Loop ----- */
    function renderLoop() {
      var d = audio.duration;
      el.a.classList.toggle('active', loopA != null);
      el.b.classList.toggle('active', loopB != null);
      el.a.textContent = loopA != null ? '[A] ' + fmtTime(loopA) : '[A]';
      el.b.textContent = loopB != null ? '[B] ' + fmtTime(loopB) : '[B]';
      el.clear.disabled = !beatLoaded || (loopA == null && loopB == null);
      if (loopA != null && loopB != null && d) {
        el.loopRegion.classList.remove('hidden');
        el.loopRegion.style.left = (loopA / d * 100) + '%';
        el.loopRegion.style.width = ((loopB - loopA) / d * 100) + '%';
        el.loopInfo.textContent = '🔁 ' + fmtTime(loopA) + ' → ' + fmtTime(loopB);
      } else {
        el.loopRegion.classList.add('hidden');
        el.loopInfo.textContent = loopA != null ? 'A: ' + fmtTime(loopA) : '';
      }
    }
    function clearLoop() { loopA = null; loopB = null; renderLoop(); }

    el.a.addEventListener('click', function () {
      loopA = audio.currentTime;
      if (loopB != null && loopB <= loopA + 0.3) loopB = null;
      renderLoop();
    });
    el.b.addEventListener('click', function () {
      var t = audio.currentTime;
      if (loopA == null) loopA = 0;
      if (t <= loopA + 0.3) { toast('Điểm B phải nằm sau điểm A.', true); return; }
      loopB = t;
      renderLoop();
      audio.currentTime = loopA;
      toast('Đang lặp đoạn ' + fmtTime(loopA) + ' → ' + fmtTime(loopB));
    });
    el.clear.addEventListener('click', clearLoop);

    /* ----- Canvas ----- */
    function sizeCanvas(c) {
      var dpr = window.devicePixelRatio || 1;
      var rect = c.getBoundingClientRect();
      if (!rect.width) return;
      var w = Math.round(rect.width * dpr), h = Math.round(rect.height * dpr);
      if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    }
    function resizeAll() { sizeCanvas(el.canvas); sizeCanvas(el.wave); }
    window.addEventListener('resize', resizeAll);

    function graphRange() {
      var r = getRange();
      var lo = r.low - 3, hi = r.high + 3;
      if (hi - lo < 14) { var mid = (hi + lo) / 2; lo = mid - 7; hi = mid + 7; }
      return { lo: Math.floor(lo), hi: Math.ceil(hi) };
    }

    function drawPitch() {
      var c = el.canvas, g = c.getContext('2d');
      var W = c.width, H = c.height;
      if (!W || !H) return;
      var dpr = window.devicePixelRatio || 1;
      var range = graphRange();
      var rows = range.hi - range.lo;
      var leftPad = 34 * dpr;
      function yOf(m) { return H - ((m - range.lo) / rows) * H; }

      g.clearRect(0, 0, W, H);
      // Lưới nốt
      g.font = (10 * dpr) + 'px system-ui, sans-serif';
      g.textBaseline = 'middle';
      for (var m = range.lo; m <= range.hi; m++) {
        var y = yOf(m);
        var pc = ((m % 12) + 12) % 12;
        if ([1, 3, 6, 8, 10].indexOf(pc) >= 0) {
          g.fillStyle = 'rgba(255,255,255,0.025)';
          g.fillRect(leftPad, y - H / rows / 2, W - leftPad, H / rows);
        }
        g.strokeStyle = pc === 0 ? 'rgba(124,140,255,0.45)' : 'rgba(255,255,255,0.06)';
        g.lineWidth = pc === 0 ? 1.5 * dpr : 1;
        g.beginPath(); g.moveTo(leftPad, y); g.lineTo(W, y); g.stroke();
        if (pc === 0 || pc === 4 || pc === 7) {
          g.fillStyle = pc === 0 ? '#aab4ff' : '#6b7299';
          g.fillText(PP.midiToLabel(m), 4 * dpr, y);
        }
      }

      // Đường cao độ
      var now = performance.now();
      var plotW = W - leftPad - 10 * dpr;
      function xOf(t) { return leftPad + plotW - ((now - t) / HISTORY_MS) * plotW; }
      g.lineWidth = 3.5 * dpr;
      g.lineCap = 'round';
      for (var i = 1; i < history.length; i++) {
        var p0 = history[i - 1], p1 = history[i];
        if (p0.m == null || p1.m == null || p1.t - p0.t > 150) continue;
        g.strokeStyle = COLORS[centsClass(p1.c)];
        g.beginPath();
        g.moveTo(xOf(p0.t), yOf(p0.m));
        g.lineTo(xOf(p1.t), yOf(p1.m));
        g.stroke();
      }
      // Điểm hiện tại
      var last = history[history.length - 1];
      if (last && last.m != null && now - last.t < 200) {
        g.fillStyle = '#fff';
        g.beginPath();
        g.arc(xOf(last.t), yOf(last.m), 5 * dpr, 0, Math.PI * 2);
        g.fill();
      }
      if (!Engine.micOn) {
        g.fillStyle = '#9aa1c7';
        g.font = (14 * dpr) + 'px system-ui, sans-serif';
        g.textAlign = 'center';
        g.fillText('Bật micro để vẽ đường cao độ', W / 2, H / 2);
        g.textAlign = 'left';
      }
    }

    function drawWave() {
      var c = el.wave, g = c.getContext('2d');
      var W = c.width, H = c.height;
      if (!W || !H) return;
      g.clearRect(0, 0, W, H);
      g.strokeStyle = 'rgba(255,255,255,0.08)';
      g.beginPath(); g.moveTo(0, H / 2); g.lineTo(W, H / 2); g.stroke();
      if (!Engine.micOn || !Engine.buf) return;
      var buf = Engine.buf;
      var step = buf.length / W;
      g.strokeStyle = '#a78bfa';
      g.lineWidth = 1.5 * (window.devicePixelRatio || 1);
      g.beginPath();
      for (var x = 0; x < W; x++) {
        var v = buf[Math.floor(x * step)] || 0;
        var y = H / 2 - v * H * 1.6;
        if (x === 0) g.moveTo(x, y); else g.lineTo(x, y);
      }
      g.stroke();
    }

    Engine.subscribe(function (frame) {
      if (currentView !== 'studio') return;
      var info = frame.info;
      history.push({ t: frame.time, m: info ? info.midiFloat : null, c: info ? info.cents : 0 });
      var cutoff = frame.time - HISTORY_MS - 200;
      while (history.length && history[0].t < cutoff) history.shift();
      el.graphNote.textContent = info ? info.label + ' ' + (info.cents > 0 ? '+' : '') + info.cents + '¢' : '--';
      el.graphNote.style.color = info ? COLORS[centsClass(info.cents)] : '';
    });

    function loop() {
      if (currentView !== 'studio') return;
      // Thời gian & thanh trượt
      if (beatLoaded && audio.duration) {
        if (!seeking) {
          el.seek.value = Math.round(audio.currentTime / audio.duration * 1000);
          el.cur.textContent = fmtTime(audio.currentTime);
        }
        // A-B loop
        if (loopA != null && loopB != null && !audio.paused && audio.currentTime >= loopB) {
          audio.currentTime = loopA;
        }
      }
      if (recorder && recorder.state === 'recording') {
        var s = (performance.now() - recStart) / 1000;
        var mm = Math.floor(s / 60), ss = Math.floor(s % 60);
        el.recTimer.textContent = (mm < 10 ? '0' : '') + mm + ':' + (ss < 10 ? '0' : '') + ss;
      }
      drawPitch();
      drawWave();
      raf = requestAnimationFrame(loop);
    }

    viewHooks.studio = {
      show: function () {
        resizeAll();
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(loop);
      },
      hide: function () {
        cancelAnimationFrame(raf);
      }
    };

    // Vòng lặp nền cho A-B loop khi đang ở tab khác
    setInterval(function () {
      if (currentView === 'studio') return;
      if (loopA != null && loopB != null && !audio.paused && audio.currentTime >= loopB) audio.currentTime = loopA;
    }, 50);

    /* ----- Ghi âm ----- */
    function pickMime() {
      if (!window.MediaRecorder) return null;
      var types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/ogg'];
      for (var i = 0; i < types.length; i++) {
        if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(types[i])) return types[i];
      }
      return '';
    }
    function extFor(mime) {
      if (/mp4/.test(mime)) return 'm4a';
      if (/ogg/.test(mime)) return 'ogg';
      return 'webm';
    }

    function startRecording() {
      requireMic().then(function (ok) {
        if (!ok) return;
        recMime = pickMime();
        if (recMime === null) { toast('Thiết bị không hỗ trợ ghi âm (MediaRecorder).', true); return; }
        try { ensureGraph(); } catch (e) { return; }
        Engine.micSource.connect(vocalRecGain);
        var opts = { audioBitsPerSecond: 128000 };
        if (recMime) opts.mimeType = recMime;
        try {
          recorder = new MediaRecorder(recDest.stream, opts);
        } catch (e) {
          try { recorder = new MediaRecorder(recDest.stream); } catch (e2) {
            toast('Không khởi tạo được bộ ghi âm: ' + e2.message, true);
            try { Engine.micSource.disconnect(vocalRecGain); } catch (e3) { /* bỏ qua */ }
            return;
          }
        }
        recChunks = [];
        recorder.ondataavailable = function (e) { if (e.data && e.data.size) recChunks.push(e.data); };
        recorder.onstop = onRecordingStop;
        recorder.start(250);
        recStart = performance.now();
        el.rec.textContent = '⏹ Dừng ghi';
        el.rec.classList.add('recording');
        el.recTimer.classList.remove('hidden');
        el.recTimer.textContent = '00:00';
        if (beatLoaded && audio.paused) audio.play().catch(function () {});
      });
    }

    function stopRecording() {
      if (recorder && recorder.state !== 'inactive') recorder.stop();
      if (beatLoaded && !audio.paused) audio.pause();
    }

    function onRecordingStop() {
      var vocalSrc = Engine.micSource;
      if (vocalSrc) { try { vocalSrc.disconnect(vocalRecGain); } catch (e) { /* bỏ qua */ } }
      el.rec.textContent = '⏺ Ghi âm';
      el.rec.classList.remove('recording');
      el.recTimer.classList.add('hidden');
      var durSec = (performance.now() - recStart) / 1000;
      var type = (recorder && recorder.mimeType) || recMime || 'audio/webm';
      recorder = null;
      if (!recChunks.length) { toast('Bản ghi trống.', true); return; }
      var blob = new Blob(recChunks, { type: type });
      recChunks = [];
      addRecording(blob, durSec, type);
    }

    function addRecording(blob, durSec, type) {
      recCount++;
      var d = new Date();
      var stamp = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + '_' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
      var base = (beatFileName ? beatFileName.replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 40) + ' ' : '') + 'VocalLab ' + stamp;
      var filename = base.replace(/\s+/g, '_') + '.' + extFor(type);
      var url = URL.createObjectURL(blob);

      var placeholder = el.recList.querySelector('.hint');
      if (placeholder) placeholder.remove();

      var item = document.createElement('div');
      item.className = 'rec-item';
      var title = document.createElement('div');
      title.className = 'rec-title';
      title.textContent = 'Bản thu #' + recCount + ' · ' + fmtTime(durSec) + ' · ' + d.toLocaleTimeString('vi-VN');
      var player = document.createElement('audio');
      player.controls = true;
      player.preload = 'metadata';
      player.src = url;
      var row = document.createElement('div');
      row.className = 'btn-row';
      var save = document.createElement('button');
      save.className = 'btn btn-primary';
      save.type = 'button';
      save.textContent = '⬇ Lưu về máy';
      save.addEventListener('click', function () { saveBlob(blob, filename); });
      var share = document.createElement('button');
      share.className = 'btn';
      share.type = 'button';
      share.textContent = '↗ Chia sẻ';
      share.addEventListener('click', function () { shareBlob(blob, filename); });
      var del = document.createElement('button');
      del.className = 'btn btn-ghost';
      del.type = 'button';
      del.textContent = '🗑';
      del.setAttribute('aria-label', 'Xoá bản thu');
      del.addEventListener('click', function () {
        player.pause();
        URL.revokeObjectURL(url);
        item.remove();
        if (!el.recList.children.length) el.recList.innerHTML = '<p class="hint">Chưa có bản ghi nào.</p>';
      });
      row.appendChild(save);
      if (isNative() || (navigator.canShare && window.File)) row.appendChild(share);
      row.appendChild(del);
      item.appendChild(title);
      item.appendChild(player);
      item.appendChild(row);
      el.recList.insertBefore(item, el.recList.firstChild);
      toast('Đã ghi xong! Nghe lại bên dưới.');
    }

    function pad(n) { return (n < 10 ? '0' : '') + n; }

    el.rec.addEventListener('click', function () {
      if (recorder && recorder.state === 'recording') stopRecording();
      else startRecording();
    });
    document.addEventListener('mic-change', function (e) {
      if (!e.detail.on && recorder && recorder.state === 'recording') stopRecording();
      if (!e.detail.on) history = [];
    });
  })();

  /* =====================================================================
   * Lưu / chia sẻ file (Web + Capacitor native)
   * ===================================================================== */
  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(String(r.result).split(',')[1] || ''); };
      r.onerror = function () { reject(r.error); };
      r.readAsDataURL(blob);
    });
  }

  function nativePlugins() {
    var cap = window.Capacitor;
    var p = (cap && cap.Plugins) || {};
    return { fs: p.Filesystem, share: p.Share };
  }

  function saveBlob(blob, filename) {
    if (isNative()) {
      var plugins = nativePlugins();
      if (plugins.fs) {
        return blobToBase64(blob).then(function (data) {
          return plugins.fs.writeFile({ path: 'VocalLab/' + filename, data: data, directory: 'DOCUMENTS', recursive: true })
            .then(function () {
              toast('Đã lưu: Documents/VocalLab/' + filename, false, 5000);
            })
            .catch(function () {
              // Một số máy chặn ghi thư mục công khai → lưu tạm và mở bảng chia sẻ
              return shareBlob(blob, filename);
            });
        }).catch(function (e) { toast('Lưu thất bại: ' + (e && e.message), true); });
      }
    }
    // Trình duyệt: tải file trực tiếp
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
    return Promise.resolve();
  }

  function shareBlob(blob, filename) {
    if (isNative()) {
      var plugins = nativePlugins();
      if (plugins.fs && plugins.share) {
        return blobToBase64(blob).then(function (data) {
          return plugins.fs.writeFile({ path: filename, data: data, directory: 'CACHE' });
        }).then(function (res) {
          return plugins.share.share({ title: filename, text: 'Bản thu từ VocalLab', files: [res.uri], dialogTitle: 'Lưu hoặc chia sẻ bản thu' });
        }).catch(function (e) {
          if (e && /cancel/i.test(e.message || '')) return;
          toast('Không chia sẻ được: ' + (e && e.message), true);
        });
      }
    }
    try {
      var file = new File([blob], filename, { type: blob.type });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        return navigator.share({ files: [file], title: filename }).catch(function () {});
      }
    } catch (e) { /* không hỗ trợ */ }
    toast('Thiết bị không hỗ trợ chia sẻ — đang tải file xuống.');
    return saveBlob(blob, filename);
  }

  /* =====================================================================
   * Khởi động
   * ===================================================================== */
  // Mở khoá AudioContext ở lần chạm đầu tiên (chính sách autoplay của Android/Chrome)
  function unlockAudio() {
    try { Engine.getContext(); } catch (e) { /* bỏ qua */ }
    document.removeEventListener('touchend', unlockAudio, true);
    document.removeEventListener('click', unlockAudio, true);
  }
  document.addEventListener('touchend', unlockAudio, true);
  document.addEventListener('click', unlockAudio, true);

  // Service Worker để chạy offline khi dùng dạng PWA (không cần trong APK)
  if ('serviceWorker' in navigator && !isNative() && /^https?:$/.test(location.protocol)) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('sw.js').catch(function () {});
    });
  }
})();
