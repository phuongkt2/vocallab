/*
 * studio.js — VocalLab, Module D: Phòng thu
 * Beat, đổi tông, khử giọng ca sĩ, tốc độ, lặp A-B, lời bài hát (LRC), đường cao độ,
 * ghi âm có hiệu ứng + bù độ trễ, lưu bản thu lâu dài (IndexedDB).
 */
(function () {
  'use strict';
  var VL = window.VL;
  var PP = VL.PP, Engine = VL.Engine, Store = VL.Store, toast = VL.toast, COLORS = VL.COLORS;
  var centsClass = VL.centsClass, fmtTime = VL.fmtTime, clamp = VL.clamp;
  function $(s) { return document.querySelector(s); }

  var el = {
    file: $('#beatFile'), name: $('#beatName'), audio: $('#beatAudio'),
    seek: $('#seekBar'), loopRegion: $('#loopRegion'), cur: $('#timeCur'), dur: $('#timeDur'), loopInfo: $('#loopInfo'),
    play: $('#btnPlay'), back: $('#btnBack5'), fwd: $('#btnFwd5'),
    a: $('#btnLoopA'), b: $('#btnLoopB'), clear: $('#btnLoopClear'),
    speed: $('#speedSlider'), speedVal: $('#speedValue'),
    shift: $('#keyShift'), shiftVal: $('#keyShiftValue'), shiftDown: $('#btnKeyDown'), shiftUp: $('#btnKeyUp'), shiftReset: $('#btnKeyReset'),
    karaoke: $('#vocalRemove'),
    beatVol: $('#beatVol'), vocalVol: $('#vocalVol'),
    lyricsPrev: $('#lyricsPrev'), lyricsCur: $('#lyricsCur'), lyricsNext: $('#lyricsNext'), lyricsBox: $('#lyricsBox'),
    lyricsText: $('#lyricsText'), lyricsFile: $('#lyricsFile'), lyricsSave: $('#btnLyricsSave'), lyricsStamp: $('#btnLyricsStamp'),
    lyricsClear: $('#btnLyricsClear'), lyricsHint: $('#lyricsHint'),
    canvas: $('#pitchCanvas'), wave: $('#waveCanvas'), graphNote: $('#graphNote'),
    fx: $('#fxPreset'), monitor: $('#monitorToggle'), latency: $('#latencySlider'), latencyVal: $('#latencyValue'), calibrate: $('#btnCalibrate'),
    rec: $('#btnRecord'), recTimer: $('#recTimer'), recList: $('#recList')
  };
  var audio = el.audio;

  var beatUrl = null, beatLoaded = false, beatFileName = '';
  var loopA = null, loopB = null, seeking = false, raf = 0;
  var history = [];
  var HISTORY_MS = 8000;
  var recorder = null, recChunks = [], recStart = 0, recMime = '';

  /* =====================================================================
   * Đồ thị âm thanh
   * beat → [khử giọng] → [đổi tông] → beatOut ─┬→ loa
   *                                            └→ trễ bù → beatRec → recDest
   * mic → lọc + nén + presence ─┬→ dry ─┬→ vocalOut ─┬→ vocalRec → recDest
   *                             └→ reverb → wet ┘    └→ monitor → loa
   * ===================================================================== */
  var G = null;
  var workletReady = null;

  function loadWorklets(ctx) {
    if (workletReady) return workletReady;
    if (!ctx.audioWorklet) { workletReady = Promise.resolve(false); return workletReady; }
    workletReady = ctx.audioWorklet.addModule('audio-worklets.js').then(function () { return true; })
      .catch(function (e) { console.warn('AudioWorklet lỗi', e); return false; });
    return workletReady;
  }

  function makeImpulse(ctx, seconds, decay) {
    var rate = ctx.sampleRate;
    var len = Math.floor(rate * seconds);
    var ir = ctx.createBuffer(2, len, rate);
    for (var c = 0; c < 2; c++) {
      var d = ir.getChannelData(c);
      for (var i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
    }
    return ir;
  }

  var FX = {
    off: { presence: 0, wet: 0, ratio: 1, ir: 0 },
    light: { presence: 2, wet: 0.14, ratio: 2.5, ir: 1.2 },
    studio: { presence: 4, wet: 0.22, ratio: 4, ir: 1.7 },
    hall: { presence: 3, wet: 0.4, ratio: 3, ir: 3.2 }
  };

  function ensureGraph() {
    var ctx = Engine.getContext();
    if (G) return Promise.resolve(G);
    return loadWorklets(ctx).then(function (hasWorklet) {
      if (G) return G;
      G = {};
      G.recDest = ctx.createMediaStreamDestination();

      // --- beat ---
      G.beatSource = ctx.createMediaElementSource(audio);
      G.dry = ctx.createGain();
      G.kara = ctx.createGain();
      G.kara.gain.value = 0;
      G.beatSource.connect(G.dry);

      // khử giọng: (L - R) + bass (L + R) dưới 180 Hz
      var split = ctx.createChannelSplitter(2);
      var inv = ctx.createGain(); inv.gain.value = -1;
      var side = ctx.createGain(); side.gain.value = 1;
      var bassSum = ctx.createGain(); bassSum.gain.value = 0.5;
      var bassLp = ctx.createBiquadFilter(); bassLp.type = 'lowpass'; bassLp.frequency.value = 180;
      G.beatSource.connect(split);
      split.connect(side, 0);
      split.connect(inv, 1);
      inv.connect(side);
      split.connect(bassSum, 0);
      split.connect(bassSum, 1);
      bassSum.connect(bassLp);
      side.connect(G.kara);
      bassLp.connect(G.kara);

      G.mix = ctx.createGain();
      G.dry.connect(G.mix);
      G.kara.connect(G.mix);

      if (hasWorklet) {
        G.shifter = new AudioWorkletNode(ctx, 'pitch-shift', {
          numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit'
        });
        G.mix.connect(G.shifter);
        G.beatOut = G.shifter;
      } else {
        G.beatOut = G.mix;
      }

      G.beatGain = ctx.createGain();
      G.beatOut.connect(G.beatGain);
      G.beatGain.connect(ctx.destination);
      G.beatDelay = ctx.createDelay(1.0);
      G.beatRec = ctx.createGain();
      G.beatOut.connect(G.beatDelay);
      G.beatDelay.connect(G.beatRec);
      G.beatRec.connect(G.recDest);

      // --- giọng ---
      G.hp = ctx.createBiquadFilter(); G.hp.type = 'highpass'; G.hp.frequency.value = 80;
      G.comp = ctx.createDynamicsCompressor();
      G.comp.threshold.value = -24; G.comp.attack.value = 0.005; G.comp.release.value = 0.15;
      G.presence = ctx.createBiquadFilter(); G.presence.type = 'highshelf'; G.presence.frequency.value = 3500;
      G.vDry = ctx.createGain();
      G.conv = ctx.createConvolver();
      G.vWet = ctx.createGain();
      G.vocalOut = ctx.createGain();
      G.hp.connect(G.comp); G.comp.connect(G.presence);
      G.presence.connect(G.vDry); G.vDry.connect(G.vocalOut);
      G.presence.connect(G.conv); G.conv.connect(G.vWet); G.vWet.connect(G.vocalOut);
      G.vocalRec = ctx.createGain();
      G.vocalOut.connect(G.vocalRec);
      G.vocalRec.connect(G.recDest);
      G.monitor = ctx.createGain(); G.monitor.gain.value = 0;
      G.vocalOut.connect(G.monitor);
      G.monitor.connect(ctx.destination);
      G.irCache = {};
      G.micLinked = null;

      applyKaraoke(); applyShift(); applyVolumes(); applyFx(); applyLatency(); applyMonitor();
      return G;
    });
  }

  function linkMic() {
    if (!G || !Engine.micSource) return;
    if (G.micLinked === Engine.micSource) return;
    try { if (G.micLinked) G.micLinked.disconnect(G.hp); } catch (e) { /* đã ngắt */ }
    Engine.micSource.connect(G.hp);
    G.micLinked = Engine.micSource;
  }

  /* ----- Đổi tông & khử giọng ----- */
  function shiftLabel(n) {
    if (n === 0) return 'Tông gốc';
    var s = (n > 0 ? '+' : '') + n;
    var whole = Math.abs(n) / 2;
    return s + ' (' + (n > 0 ? 'cao hơn ' : 'thấp hơn ') + (whole % 1 === 0 ? whole + ' cung' : Math.floor(whole) > 0 ? Math.floor(whole) + ' cung rưỡi' : 'nửa cung') + ')';
  }
  function applyShift() {
    var n = +el.shift.value;
    el.shiftVal.textContent = shiftLabel(n);
    if (G && G.shifter) G.shifter.parameters.get('ratio').value = Math.pow(2, n / 12);
    if (G && !G.shifter && n !== 0) toast('Thiết bị không hỗ trợ đổi tông (AudioWorklet).', true);
  }
  function setShift(n) {
    el.shift.value = clamp(n, -6, 6);
    applyShift();
    if (beatFileName) Store.set('keyShift:' + beatFileName, +el.shift.value);
  }
  el.shift.addEventListener('input', function () { setShift(+el.shift.value); });
  el.shiftDown.addEventListener('click', function () { setShift(+el.shift.value - 1); });
  el.shiftUp.addEventListener('click', function () { setShift(+el.shift.value + 1); });
  el.shiftReset.addEventListener('click', function () { setShift(0); });

  function applyKaraoke() {
    if (!G) return;
    var on = el.karaoke.checked;
    G.dry.gain.value = on ? 0 : 1;
    G.kara.gain.value = on ? 1 : 0;
  }
  el.karaoke.addEventListener('change', function () {
    applyKaraoke();
    if (el.karaoke.checked) toast('Đã bật khử giọng: hiệu quả nhất với bài thu âm stereo, giọng ca sĩ nằm giữa.');
  });

  /* ----- Âm lượng, hiệu ứng, monitor, độ trễ ----- */
  function applyVolumes() {
    if (!G) return;
    G.beatGain.gain.value = +el.beatVol.value;
    G.beatRec.gain.value = +el.beatVol.value;
    G.vocalRec.gain.value = +el.vocalVol.value;
  }
  el.beatVol.addEventListener('input', applyVolumes);
  el.vocalVol.addEventListener('input', applyVolumes);

  function applyFx() {
    Store.set('fxPreset', el.fx.value);
    if (!G) return;
    var p = FX[el.fx.value] || FX.off;
    G.presence.gain.value = p.presence;
    G.comp.ratio.value = p.ratio;
    G.vDry.gain.value = 1;
    G.vWet.gain.value = p.wet;
    if (p.ir) {
      var key = String(p.ir);
      if (!G.irCache[key]) G.irCache[key] = makeImpulse(Engine.ctx, p.ir, 2.6);
      if (G.conv.buffer !== G.irCache[key]) G.conv.buffer = G.irCache[key];
    }
  }
  el.fx.value = Store.get('fxPreset', 'light');
  el.fx.addEventListener('change', applyFx);

  function applyMonitor() {
    if (!G) return;
    G.monitor.gain.value = el.monitor.checked ? 0.9 : 0;
    if (el.monitor.checked) { requireMicLinked(); }
  }
  function requireMicLinked() {
    VL.requireMic().then(function (ok) { if (ok) ensureGraph().then(linkMic); });
  }
  el.monitor.addEventListener('change', function () {
    if (el.monitor.checked) toast('Chỉ bật khi đeo tai nghe — nếu không loa sẽ hú.', true, 4500);
    ensureGraph().then(applyMonitor);
  });

  function defaultLatency() {
    var ctx = Engine.ctx;
    var est = ctx ? ((ctx.baseLatency || 0.01) + (ctx.outputLatency || 0.03)) * 1000 + 40 : 120;
    return Math.round(clamp(est, 40, 400) / 10) * 10;
  }
  function applyLatency() {
    var ms = +el.latency.value;
    el.latencyVal.textContent = ms + ' ms';
    Store.set('latencyMs', ms);
    if (G) G.beatDelay.delayTime.value = ms / 1000;
  }
  el.latency.addEventListener('input', applyLatency);

  /* ----- Tự đo độ trễ: phát tiếng "tách" ra loa, đo lúc micro nghe thấy ----- */
  var calibrating = false;
  el.calibrate.addEventListener('click', function () {
    if (calibrating) return;
    VL.requireMic().then(function (ok) {
      if (!ok) return;
      var ctx = Engine.getContext();
      loadWorklets(ctx).then(function (has) {
        if (!has) { toast('Thiết bị không hỗ trợ tự đo, hãy chỉnh tay.', true); return; }
        calibrating = true;
        el.calibrate.disabled = true;
        el.calibrate.textContent = 'Đang đo... giữ yên lặng';
        var probe = new AudioWorkletNode(ctx, 'onset-probe');
        var sink = ctx.createGain(); sink.gain.value = 0;
        Engine.micSource.connect(probe); probe.connect(sink); sink.connect(ctx.destination);
        var results = [];
        var noise = 0, t0 = performance.now();
        var unsub = Engine.subscribe(function (f) { if (performance.now() - t0 < 400) noise = Math.max(noise, f.rms); });

        function finish() {
          unsub();
          try { Engine.micSource.disconnect(probe); } catch (e) { /* bỏ qua */ }
          probe.disconnect();
          calibrating = false;
          el.calibrate.disabled = false;
          el.calibrate.textContent = '🎯 Tự đo độ trễ';
          var good = results.filter(function (v) { return v > 0.005 && v < 0.8; });
          if (good.length < 3) { toast('Không đo được. Tháo tai nghe, tăng âm lượng loa và thử lại.', true, 5000); return; }
          var ms = Math.round(PP.median(good) * 1000 / 10) * 10;
          el.latency.value = clamp(ms, 0, 500);
          applyLatency();
          toast('Độ trễ đo được: ' + ms + ' ms. Bản thu sẽ được căn khớp với beat.', false, 4500);
        }

        function shot(i) {
          if (i >= 6) { finish(); return; }
          var threshold = Math.max(0.06, noise * 1.6 * 4);
          var at = ctx.currentTime + 0.25;
          var got = false;
          probe.port.onmessage = function (e) { got = true; results.push(e.data.frame / ctx.sampleRate - at); };
          probe.port.postMessage({ armFrame: Math.floor((at - 0.002) * ctx.sampleRate), threshold: threshold });
          var o = ctx.createOscillator(), g = ctx.createGain();
          o.type = 'square'; o.frequency.value = 1500;
          g.gain.setValueAtTime(0.0001, at);
          g.gain.exponentialRampToValueAtTime(0.9, at + 0.002);
          g.gain.exponentialRampToValueAtTime(0.0001, at + 0.04);
          o.connect(g); g.connect(ctx.destination);
          o.start(at); o.stop(at + 0.05);
          setTimeout(function () {
            if (!got) probe.port.postMessage({ armFrame: -1 });
            shot(i + 1);
          }, 900);
        }
        setTimeout(function () { shot(0); }, 450);
      });
    });
  });

  /* =====================================================================
   * Nạp beat & điều khiển phát
   * ===================================================================== */
  function setTransportEnabled(on) {
    [el.play, el.back, el.fwd, el.a, el.b, el.seek].forEach(function (b) { b.disabled = !on; });
    el.clear.disabled = !on || (loopA == null && loopB == null);
  }

  el.file.addEventListener('change', function () {
    var f = el.file.files && el.file.files[0];
    if (!f) return;
    ensureGraph().then(function () {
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
      el.shift.value = Store.get('keyShift:' + beatFileName, 0);
      applyShift();
      loadLyrics();
    });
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
  audio.addEventListener('ended', function () { if (recorder && recorder.state === 'recording') stopRecording(); });

  el.play.addEventListener('click', function () {
    if (!beatLoaded) return;
    Engine.getContext();
    if (audio.paused) audio.play().catch(function (e) { toast('Không phát được: ' + e.message, true); });
    else audio.pause();
  });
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

  function applySpeed() {
    var v = +el.speed.value;
    el.speedVal.textContent = v.toFixed(2) + 'x';
    if ('preservesPitch' in audio) audio.preservesPitch = true;
    if ('webkitPreservesPitch' in audio) audio.webkitPreservesPitch = true;
    audio.playbackRate = v;
  }
  el.speed.addEventListener('input', applySpeed);

  /* ----- A-B ----- */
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

  /* =====================================================================
   * Lời bài hát (LRC hoặc văn bản thường)
   * ===================================================================== */
  var lyrics = { timed: false, lines: [] };

  function parseLyrics(text) {
    var out = [], offset = 0, timed = false;
    var om = text.match(/\[offset:\s*([+-]?\d+)\]/i);
    if (om) offset = parseInt(om[1], 10) / 1000;
    text.split(/\r?\n/).forEach(function (raw) {
      var re = /\[(\d{1,2}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g, m, times = [];
      while ((m = re.exec(raw))) times.push(parseInt(m[1], 10) * 60 + parseFloat(m[2].replace(':', '.')));
      var words = raw.replace(/\[[^\]]*\]/g, '').trim();
      if (times.length) {
        timed = true;
        times.forEach(function (t) { out.push({ t: Math.max(0, t - offset), text: words }); });
      } else if (words && !/^\[[a-z]+:/i.test(raw.trim())) {
        out.push({ t: null, text: words });
      }
    });
    if (timed) {
      var timedLines = out.filter(function (l) { return l.t != null; }).sort(function (a, b) { return a.t - b.t; });
      return { timed: true, lines: timedLines };
    }
    return { timed: false, lines: out };
  }

  function lyricsKey() { return 'lyrics:' + (beatFileName || '_'); }
  function loadLyrics() {
    el.lyricsText.value = Store.get(lyricsKey(), '');
    lyrics = parseLyrics(el.lyricsText.value);
    renderLyrics(true);
  }
  function saveLyrics(silent) {
    Store.set(lyricsKey(), el.lyricsText.value);
    lyrics = parseLyrics(el.lyricsText.value);
    renderLyrics(true);
    if (!silent) toast(lyrics.lines.length ? 'Đã lưu lời bài hát (' + lyrics.lines.length + ' dòng).' : 'Đã xoá lời bài hát.');
  }

  var lastLyricIdx = -2;
  function renderLyrics(force) {
    if (!lyrics.lines.length) {
      el.lyricsBox.classList.add('empty');
      el.lyricsPrev.textContent = '';
      el.lyricsCur.textContent = 'Chưa có lời — mở "Soạn lời bài hát" bên dưới';
      el.lyricsNext.textContent = '';
      el.lyricsHint.textContent = '';
      lastLyricIdx = -2;
      return;
    }
    el.lyricsBox.classList.remove('empty');
    if (!lyrics.timed) {
      if (force) {
        el.lyricsPrev.textContent = '';
        el.lyricsCur.textContent = lyrics.lines[0].text;
        el.lyricsNext.textContent = lyrics.lines[1] ? lyrics.lines[1].text : '';
        el.lyricsHint.textContent = 'Lời chưa có mốc thời gian: bấm "⏱ Chấm dòng" đúng lúc mỗi câu bắt đầu để tự tạo LRC.';
      }
      return;
    }
    el.lyricsHint.textContent = '';
    var t = audio.currentTime + 0.15, idx = -1;
    for (var i = 0; i < lyrics.lines.length; i++) { if (lyrics.lines[i].t <= t) idx = i; else break; }
    if (idx === lastLyricIdx && !force) return;
    lastLyricIdx = idx;
    el.lyricsPrev.textContent = idx > 0 ? lyrics.lines[idx - 1].text : '';
    el.lyricsCur.textContent = idx >= 0 ? lyrics.lines[idx].text : '♪';
    el.lyricsNext.textContent = lyrics.lines[idx + 1] ? lyrics.lines[idx + 1].text : '';
  }

  function stampTime(sec) {
    var m = Math.floor(sec / 60), s = sec - m * 60;
    return '[' + (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s.toFixed(2) + ']';
  }
  el.lyricsStamp.addEventListener('click', function () {
    if (!beatLoaded) { toast('Hãy nạp beat và phát nhạc trước.', true); return; }
    var rows = el.lyricsText.value.split(/\r?\n/);
    var timeRe = /^\s*\[\d{1,2}:\d{1,2}/;
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].trim() && !timeRe.test(rows[i]) && !/^\s*\[[a-z]+:/i.test(rows[i])) {
        rows[i] = stampTime(audio.currentTime) + rows[i].trim();
        el.lyricsText.value = rows.join('\n');
        saveLyrics(true);
        toast('Đã chấm: ' + rows[i]);
        return;
      }
    }
    toast('Tất cả các dòng đã có mốc thời gian.');
  });
  el.lyricsSave.addEventListener('click', function () { saveLyrics(false); });
  el.lyricsClear.addEventListener('click', function () { el.lyricsText.value = ''; saveLyrics(false); });
  el.lyricsFile.addEventListener('change', function () {
    var f = el.lyricsFile.files && el.lyricsFile.files[0];
    if (!f) return;
    f.text().then(function (txt) {
      el.lyricsText.value = txt;
      saveLyrics(false);
    });
    el.lyricsFile.value = '';
  });
  audio.addEventListener('seeked', function () { renderLyrics(true); });

  /* =====================================================================
   * Đồ thị cao độ & sóng âm
   * ===================================================================== */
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
    var r = VL.getRange();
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
    var now = performance.now();
    var plotW = W - leftPad - 10 * dpr;
    function xOf(t) { return leftPad + plotW - ((now - t) / HISTORY_MS) * plotW; }
    g.lineWidth = 3.5 * dpr;
    g.lineCap = 'round';
    for (var i = 1; i < history.length; i++) {
      var p0 = history[i - 1], p1 = history[i];
      if (p0.m == null || p1.m == null || p1.t - p0.t > 150) continue;
      g.strokeStyle = COLORS[centsClass(p1.c)];
      g.beginPath(); g.moveTo(xOf(p0.t), yOf(p0.m)); g.lineTo(xOf(p1.t), yOf(p1.m)); g.stroke();
    }
    var last = history[history.length - 1];
    if (last && last.m != null && now - last.t < 200) {
      g.fillStyle = '#fff';
      g.beginPath(); g.arc(xOf(last.t), yOf(last.m), 5 * dpr, 0, Math.PI * 2); g.fill();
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
    var buf = Engine.buf, step = buf.length / W;
    g.strokeStyle = '#a78bfa';
    g.lineWidth = 1.5 * (window.devicePixelRatio || 1);
    g.beginPath();
    for (var x = 0; x < W; x++) {
      var y = H / 2 - (buf[Math.floor(x * step)] || 0) * H * 1.6;
      if (x === 0) g.moveTo(x, y); else g.lineTo(x, y);
    }
    g.stroke();
  }

  Engine.subscribe(function (frame) {
    if (VL.currentView() !== 'studio') return;
    var info = frame.info;
    history.push({ t: frame.time, m: info ? info.midiFloat : null, c: info ? info.cents : 0 });
    var cutoff = frame.time - HISTORY_MS - 200;
    while (history.length && history[0].t < cutoff) history.shift();
    el.graphNote.textContent = info ? info.label + ' ' + (info.cents > 0 ? '+' : '') + info.cents + '¢' : '--';
    el.graphNote.style.color = info ? COLORS[centsClass(info.cents)] : '';
  });

  function loop() {
    if (VL.currentView() !== 'studio') return;
    if (beatLoaded && audio.duration) {
      if (!seeking) {
        el.seek.value = Math.round(audio.currentTime / audio.duration * 1000);
        el.cur.textContent = fmtTime(audio.currentTime);
      }
      if (loopA != null && loopB != null && !audio.paused && audio.currentTime >= loopB) audio.currentTime = loopA;
      if (lyrics.timed) renderLyrics(false);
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

  VL.viewHooks.studio = {
    show: function () { resizeAll(); cancelAnimationFrame(raf); raf = requestAnimationFrame(loop); },
    hide: function () { cancelAnimationFrame(raf); }
  };

  setInterval(function () {
    if (VL.currentView() === 'studio') return;
    if (loopA != null && loopB != null && !audio.paused && audio.currentTime >= loopB) audio.currentTime = loopA;
  }, 50);

  /* =====================================================================
   * Ghi âm + lưu IndexedDB
   * ===================================================================== */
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
  function pad(n) { return (n < 10 ? '0' : '') + n; }

  function startRecording() {
    VL.requireMic().then(function (ok) {
      if (!ok) return;
      recMime = pickMime();
      if (recMime === null) { toast('Thiết bị không hỗ trợ ghi âm (MediaRecorder).', true); return; }
      ensureGraph().then(function () {
        linkMic();
        var opts = { audioBitsPerSecond: 160000 };
        if (recMime) opts.mimeType = recMime;
        try {
          recorder = new MediaRecorder(G.recDest.stream, opts);
        } catch (e) {
          try { recorder = new MediaRecorder(G.recDest.stream); } catch (e2) {
            toast('Không khởi tạo được bộ ghi âm: ' + e2.message, true);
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
    });
  }

  function stopRecording() {
    if (recorder && recorder.state !== 'inactive') recorder.stop();
    if (beatLoaded && !audio.paused) audio.pause();
  }

  function onRecordingStop() {
    el.rec.textContent = '⏺ Ghi âm';
    el.rec.classList.remove('recording');
    el.recTimer.classList.add('hidden');
    var durSec = (performance.now() - recStart) / 1000;
    var type = (recorder && recorder.mimeType) || recMime || 'audio/webm';
    recorder = null;
    if (!recChunks.length) { toast('Bản ghi trống.', true); return; }
    var blob = new Blob(recChunks, { type: type });
    recChunks = [];
    var d = new Date();
    var stamp = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + '_' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
    var base = (beatFileName ? beatFileName.replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 40) + ' ' : '') + 'VocalLab ' + stamp;
    var rec = {
      name: base,
      filename: base.replace(/\s+/g, '_') + '.' + extFor(type),
      blob: blob,
      type: type,
      duration: durSec,
      date: d.getTime(),
      beat: beatFileName,
      shift: +el.shift.value,
      fx: el.fx.value
    };
    VL.logActivity('record', { seconds: Math.round(durSec) });
    if (window.VLdb) {
      window.VLdb.add(rec).then(function (id) {
        rec.id = id;
        renderRecording(rec, true);
        toast('Đã ghi và lưu vào thư viện bản thu.');
      }).catch(function () {
        renderRecording(rec, true);
        toast('Đã ghi (không lưu được lâu dài trên máy này).', true);
      });
    } else {
      renderRecording(rec, true);
    }
  }

  function emptyHint() {
    if (!el.recList.querySelector('.rec-item')) el.recList.innerHTML = '<p class="hint">Chưa có bản ghi nào.</p>';
  }

  function renderRecording(rec, prepend) {
    var placeholder = el.recList.querySelector('p.hint');
    if (placeholder) placeholder.remove();
    var url = URL.createObjectURL(rec.blob);
    var item = document.createElement('div');
    item.className = 'rec-item';

    var title = document.createElement('input');
    title.className = 'rec-name';
    title.value = rec.name;
    title.setAttribute('aria-label', 'Tên bản thu');
    title.addEventListener('change', function () {
      rec.name = title.value.trim() || rec.name;
      rec.filename = rec.name.replace(/[^\p{L}\p{N} _-]/gu, '').trim().replace(/\s+/g, '_') + '.' + extFor(rec.type);
      if (window.VLdb && rec.id != null) window.VLdb.put(rec).catch(function () {});
    });
    var meta = document.createElement('div');
    meta.className = 'rec-meta';
    var dt = new Date(rec.date);
    meta.textContent = fmtTime(rec.duration) + ' · ' + dt.toLocaleDateString('vi-VN') + ' ' + dt.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }) +
      (rec.shift ? ' · tông ' + (rec.shift > 0 ? '+' : '') + rec.shift : '');

    var player = document.createElement('audio');
    player.controls = true;
    player.preload = 'metadata';
    player.src = url;

    var row = document.createElement('div');
    row.className = 'btn-row';
    function btn(cls, text, fn, label) {
      var b = document.createElement('button');
      b.className = 'btn ' + cls; b.type = 'button'; b.textContent = text;
      if (label) b.setAttribute('aria-label', label);
      b.addEventListener('click', fn);
      row.appendChild(b);
      return b;
    }
    btn('btn-primary', '⬇ Lưu về máy', function () { VL.saveBlob(rec.blob, rec.filename); });
    if (VL.isNative() || (navigator.canShare && window.File)) btn('', '↗ Chia sẻ', function () { VL.shareBlob(rec.blob, rec.filename); });
    var del = btn('btn-ghost', '🗑', function () {
      if (del.dataset.confirm !== '1') {
        del.dataset.confirm = '1';
        del.textContent = 'Xoá?';
        setTimeout(function () { del.dataset.confirm = ''; del.textContent = '🗑'; }, 3000);
        return;
      }
      player.pause();
      URL.revokeObjectURL(url);
      item.remove();
      if (window.VLdb && rec.id != null) window.VLdb.remove(rec.id).catch(function () {});
      emptyHint();
    }, 'Xoá bản thu');

    item.appendChild(title);
    item.appendChild(meta);
    item.appendChild(player);
    item.appendChild(row);
    if (prepend) el.recList.insertBefore(item, el.recList.firstChild);
    else el.recList.appendChild(item);
  }

  el.rec.addEventListener('click', function () {
    if (recorder && recorder.state === 'recording') stopRecording();
    else startRecording();
  });
  document.addEventListener('mic-change', function (e) {
    if (!e.detail.on && recorder && recorder.state === 'recording') stopRecording();
    if (!e.detail.on) history = [];
    if (e.detail.on && G) linkMic();
  });

  /* ----- Khởi tạo ----- */
  el.latency.value = Store.get('latencyMs', null) != null ? Store.get('latencyMs', 0) : defaultLatency();
  applyLatency();
  applyShift();
  loadLyrics();
  if (window.VLdb) {
    window.VLdb.list().then(function (rows) {
      rows.forEach(function (r) { renderRecording(r, false); });
    }).catch(function () { /* không có IndexedDB */ });
  }
})();
