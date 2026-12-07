/*
 * extras.js — VocalLab
 *  - Đo rung giọng (vibrato) trong tab Chỉnh tông
 *  - Đếm thời gian luyện tập mỗi ngày
 *  - Bài tập: Luyện quãng (nghe & nhận biết), Máy đếm nhịp
 *  - Tab Tiến bộ: chuỗi ngày, lịch luyện tập, biểu đồ điểm, lịch sử quãng giọng
 */
(function () {
  'use strict';
  var VL = window.VL;
  var PP = VL.PP, Engine = VL.Engine, Synth = VL.Synth, Store = VL.Store, toast = VL.toast;
  var COLORS = VL.COLORS, clamp = VL.clamp;
  function $(s) { return document.querySelector(s); }
  function $$(s) { return Array.prototype.slice.call(document.querySelectorAll(s)); }
  function dayKey(t) {
    var d = new Date(t);
    return d.getFullYear() + '-' + (d.getMonth() < 9 ? '0' : '') + (d.getMonth() + 1) + '-' + (d.getDate() < 10 ? '0' : '') + d.getDate();
  }

  /* =====================================================================
   * Rung giọng (vibrato)
   * ===================================================================== */
  (function Vibrato() {
    var box = $('#vibratoInfo');
    var WINDOW = 1500;
    var buf = [];
    var lastShown = 0;

    function analyse() {
      var n = buf.length;
      if (n < 40) return null;
      var span = (buf[n - 1].t - buf[0].t) / 1000;
      if (span < 1.1) return null;
      var vals = buf.map(function (p) { return p.m; });
      var mean = vals.reduce(function (a, b) { return a + b; }, 0) / n;
      if (vals.some(function (v) { return Math.abs(v - mean) > 1.2; })) return null; // không phải giữ một nốt
      // khử xu hướng tuyến tính
      var tMean = buf.reduce(function (a, p) { return a + p.t; }, 0) / n;
      var num = 0, den = 0;
      buf.forEach(function (p) { num += (p.t - tMean) * (p.m - mean); den += (p.t - tMean) * (p.t - tMean); });
      var slope = den ? num / den : 0;
      var res = buf.map(function (p) { return (p.m - mean - slope * (p.t - tMean)) * 100; });
      // làm mượt nhẹ để bỏ nhiễu khung
      var sm = res.map(function (v, i) {
        var a = res[Math.max(0, i - 1)], b = res[Math.min(n - 1, i + 1)];
        return (a + v + b) / 3;
      });
      var crossings = 0;
      for (var i = 1; i < n; i++) if ((sm[i - 1] < 0) !== (sm[i] < 0)) crossings++;
      var rate = crossings / 2 / span;
      var extent = VL.stdDev(sm) * Math.SQRT2;
      return { rate: rate, extent: extent };
    }

    Engine.subscribe(function (frame) {
      if (VL.currentView() !== 'tuner') return;
      var now = frame.time;
      if (frame.info) buf.push({ t: now, m: frame.info.midiFloat });
      else buf = [];
      while (buf.length && now - buf[0].t > WINDOW) buf.shift();
      if (now - lastShown < 250) return;
      lastShown = now;
      var r = analyse();
      if (!r) {
        if (!frame.info) { box.textContent = 'Rung giọng: ngân dài một nốt để đo'; box.className = 'vibrato'; }
        return;
      }
      var label, cls;
      if (r.extent < 12) { label = 'giọng thẳng, chưa rung'; cls = 'flat'; }
      else if (r.rate > 8) { label = 'rung nhanh, hơi run'; cls = 'warn'; }
      else if (r.rate < 4) { label = 'rung chậm, dễ thành lắc giọng'; cls = 'warn'; }
      else if (r.extent > 110) { label = 'rung quá rộng'; cls = 'warn'; }
      else { label = 'rung đẹp'; cls = 'good'; }
      box.className = 'vibrato ' + cls;
      box.textContent = 'Rung giọng: ' + (r.extent < 12 ? '' : r.rate.toFixed(1) + ' lần/giây · ±' + Math.round(r.extent) + ' cents · ') + label;
    });
  })();

  /* =====================================================================
   * Thời gian luyện tập (tính khi micro đang bật)
   * ===================================================================== */
  var practice = Store.get('practiceTime', {});
  var unsaved = 0;
  setInterval(function () {
    if (!Engine.micOn || document.visibilityState !== 'visible') return;
    var k = dayKey(Date.now());
    practice[k] = (practice[k] || 0) + 1;
    if (++unsaved >= 10) { Store.set('practiceTime', practice); unsaved = 0; }
  }, 1000);
  document.addEventListener('visibilitychange', function () { if (unsaved) { Store.set('practiceTime', practice); unsaved = 0; } });
  document.addEventListener('mic-change', function () { if (unsaved) { Store.set('practiceTime', practice); unsaved = 0; } });

  /* =====================================================================
   * Luyện quãng
   * ===================================================================== */
  (function IntervalDrill() {
    var INTERVALS = [
      { s: 1, name: '2 thứ' }, { s: 2, name: '2 trưởng' }, { s: 3, name: '3 thứ' }, { s: 4, name: '3 trưởng' },
      { s: 5, name: '4 đúng' }, { s: 6, name: '4 tăng' }, { s: 7, name: '5 đúng' }, { s: 8, name: '6 thứ' },
      { s: 9, name: '6 trưởng' }, { s: 10, name: '7 thứ' }, { s: 11, name: '7 trưởng' }, { s: 12, name: 'Quãng 8' }
    ];
    var LEVELS = { easy: [4, 5, 7, 12], mid: [2, 3, 4, 5, 7, 9, 12], hard: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] };
    var el = {
      level: $('#intLevel'), dir: $('#intDir'), grid: $('#intGrid'), btnNew: $('#btnIntNew'), btnReplay: $('#btnIntReplay'),
      status: $('#intStatus'), score: $('#intScore')
    };
    var q = null, answered = false, correct = 0, total = 0, streak = 0;

    el.level.value = Store.get('intLevel', 'easy');
    el.dir.value = Store.get('intDir', 'up');

    function buildGrid() {
      var allowed = LEVELS[el.level.value] || LEVELS.easy;
      el.grid.innerHTML = '';
      INTERVALS.forEach(function (it) {
        if (allowed.indexOf(it.s) < 0) return;
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn int-btn';
        b.textContent = it.name;
        b.dataset.s = it.s;
        b.addEventListener('click', function () { answer(it.s, b); });
        el.grid.appendChild(b);
      });
    }

    function play() {
      if (!q) return;
      var ctx = Engine.getContext();
      var t = ctx.currentTime + 0.05;
      var a = q.root, b = q.root + q.s;
      if (q.dir === 'down') { a = q.root + q.s; b = q.root; }
      if (q.dir === 'harm') {
        Synth.playNote(a, 1.4, t, 0.7);
        Synth.playNote(b, 1.4, t, 0.7);
      } else {
        Synth.playNote(a, 0.8, t, 0.8);
        Synth.playNote(b, 1.0, t + 0.85, 0.8);
      }
    }

    function newQuestion() {
      var allowed = LEVELS[el.level.value] || LEVELS.easy;
      var r = VL.getRange();
      var s = allowed[Math.floor(Math.random() * allowed.length)];
      var lo = r.low, hi = Math.max(r.low + 1, r.high - s);
      var root = lo + Math.floor(Math.random() * (hi - lo + 1));
      var dir = el.dir.value === 'mix' ? ['up', 'down', 'harm'][Math.floor(Math.random() * 3)] : el.dir.value;
      q = { s: s, root: root, dir: dir };
      answered = false;
      $$('.int-btn').forEach(function (b) { b.classList.remove('right', 'wrong'); b.disabled = false; });
      el.status.textContent = dir === 'harm' ? '🎹 Hai nốt vang cùng lúc — đó là quãng mấy?' : '🎹 Nghe hai nốt ' + (dir === 'up' ? 'đi lên' : 'đi xuống') + ' — đó là quãng mấy?';
      el.btnReplay.disabled = false;
      play();
    }

    function answer(s, btn) {
      if (!q || answered) return;
      answered = true;
      total++;
      var ok = s === q.s;
      if (ok) { correct++; streak++; } else streak = 0;
      btn.classList.add(ok ? 'right' : 'wrong');
      $$('.int-btn').forEach(function (b) {
        if (+b.dataset.s === q.s) b.classList.add('right');
        b.disabled = true;
      });
      var name = INTERVALS.filter(function (i) { return i.s === q.s; })[0].name;
      var lowN = PP.midiToLabel(q.root), highN = PP.midiToLabel(q.root + q.s);
      el.status.innerHTML = (ok ? '✅ Chính xác! ' : '❌ Chưa đúng. ') + 'Đáp án: <b>quãng ' + name + '</b> (' + lowN + ' – ' + highN + ', ' + q.s + ' nửa cung)';
      el.score.textContent = 'Đúng ' + correct + '/' + total + (streak > 1 ? ' · chuỗi ' + streak + ' 🔥' : '');
      VL.logActivity('interval', { ok: ok ? 1 : 0, s: q.s });
      setTimeout(play, 350);
    }

    el.level.addEventListener('change', function () { Store.set('intLevel', el.level.value); buildGrid(); q = null; el.btnReplay.disabled = true; el.status.textContent = 'Bấm "Câu mới" để bắt đầu.'; });
    el.dir.addEventListener('change', function () { Store.set('intDir', el.dir.value); });
    el.btnNew.addEventListener('click', newQuestion);
    el.btnReplay.addEventListener('click', play);
    VL.drillHooks.interval = { stop: function () { Synth.stopAll(); } };
    buildGrid();
  })();

  /* =====================================================================
   * Máy đếm nhịp
   * ===================================================================== */
  (function Metronome() {
    var el = {
      bpm: $('#metroBpm'), bpmVal: $('#metroBpmValue'), minus: $('#btnMetroMinus'), plus: $('#btnMetroPlus'),
      beats: $('#metroBeats'), accent: $('#metroAccent'), btn: $('#btnMetro'), tap: $('#btnTap'), dots: $('#metroDots')
    };
    var running = false, timer = 0, nextTime = 0, beat = 0, queue = [], raf = 0, taps = [];

    el.bpm.value = Store.get('metroBpm', 80);
    el.beats.value = Store.get('metroBeats', 4);

    function renderDots() {
      var n = +el.beats.value;
      el.dots.innerHTML = '';
      for (var i = 0; i < n; i++) {
        var d = document.createElement('span');
        d.className = 'metro-dot' + (i === 0 ? ' first' : '');
        el.dots.appendChild(d);
      }
    }
    function setBpm(v) {
      el.bpm.value = clamp(Math.round(v), 30, 240);
      el.bpmVal.textContent = el.bpm.value;
      Store.set('metroBpm', +el.bpm.value);
    }

    function click(time, accent) {
      var ctx = Engine.ctx;
      var o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'square';
      o.frequency.value = accent ? 1760 : 1100;
      g.gain.setValueAtTime(0.0001, time);
      g.gain.exponentialRampToValueAtTime(accent ? 0.5 : 0.3, time + 0.002);
      g.gain.exponentialRampToValueAtTime(0.0001, time + 0.05);
      o.connect(g); g.connect(ctx.destination);
      o.start(time); o.stop(time + 0.06);
    }

    function schedule() {
      var ctx = Engine.ctx;
      while (nextTime < ctx.currentTime + 0.12) {
        var n = +el.beats.value;
        var b = beat % n;
        click(nextTime, b === 0 && el.accent.checked);
        queue.push({ t: nextTime, b: b });
        nextTime += 60 / +el.bpm.value;
        beat++;
      }
    }

    function draw() {
      if (!running) return;
      var now = Engine.ctx.currentTime;
      var cur = null;
      while (queue.length && queue[0].t <= now) cur = queue.shift();
      if (cur) {
        var dots = el.dots.children;
        for (var i = 0; i < dots.length; i++) dots[i].classList.toggle('on', i === cur.b);
      }
      raf = requestAnimationFrame(draw);
    }

    function start() {
      var ctx = Engine.getContext();
      running = true;
      beat = 0; queue = [];
      nextTime = ctx.currentTime + 0.1;
      timer = setInterval(schedule, 25);
      schedule();
      raf = requestAnimationFrame(draw);
      el.btn.textContent = '■ Dừng';
      el.btn.classList.remove('btn-primary');
    }
    function stop() {
      if (!running) return;
      running = false;
      clearInterval(timer);
      cancelAnimationFrame(raf);
      el.btn.textContent = '▶ Bắt đầu';
      el.btn.classList.add('btn-primary');
      $$('.metro-dot').forEach(function (d) { d.classList.remove('on'); });
    }

    el.bpm.addEventListener('input', function () { setBpm(+el.bpm.value); });
    el.minus.addEventListener('click', function () { setBpm(+el.bpm.value - 1); });
    el.plus.addEventListener('click', function () { setBpm(+el.bpm.value + 1); });
    el.beats.addEventListener('change', function () { Store.set('metroBeats', +el.beats.value); renderDots(); });
    el.btn.addEventListener('click', function () { if (running) stop(); else start(); });
    el.tap.addEventListener('click', function () {
      var now = performance.now();
      taps = taps.filter(function (t) { return now - t < 2500; });
      taps.push(now);
      if (taps.length >= 2) {
        var gaps = [];
        for (var i = 1; i < taps.length; i++) gaps.push(taps[i] - taps[i - 1]);
        setBpm(60000 / PP.median(gaps));
      }
    });
    VL.drillHooks.metro = { stop: stop };
    setBpm(+el.bpm.value);
    renderDots();
  })();

  /* =====================================================================
   * Tab Tiến bộ
   * ===================================================================== */
  (function Progress() {
    var el = {
      streak: $('#progStreak'), week: $('#progWeek'), today: $('#progToday'),
      cal: $('#progCalendar'), charts: $('#progCharts'), range: $('#progRange'), rangeHint: $('#progRangeHint'),
      exportBtn: $('#btnExport'), resetBtn: $('#btnResetProgress')
    };
    var TYPES = {
      match: { name: 'Bắt tông', unit: 'điểm', color: '#7c8cff', val: function (e) { return e.score; } },
      breath: { name: 'Cột hơi', unit: 'điểm', color: '#34d399', val: function (e) { return e.score; } },
      scale: { name: 'Chạy gam (% nốt chuẩn)', unit: '%', color: '#fbbf24', val: function (e) { return e.total ? Math.round(e.good / e.total * 100) : null; } }
    };

    function activeDays() {
      var days = {};
      var p = Store.get('practiceTime', {});
      Object.keys(p).forEach(function (k) { if (p[k] >= 60) days[k] = (days[k] || 0) + p[k]; });
      Store.get('activityLog', []).forEach(function (e) {
        var k = dayKey(e.t);
        days[k] = (days[k] || 0) + 30;
      });
      return days;
    }

    function streakCount(days) {
      var n = 0, t = Date.now();
      if (!days[dayKey(t)]) t -= 86400000; // chưa luyện hôm nay vẫn giữ chuỗi từ hôm qua
      while (days[dayKey(t)]) { n++; t -= 86400000; }
      return n;
    }

    function fmtMin(sec) {
      var m = Math.round(sec / 60);
      return m >= 60 ? Math.floor(m / 60) + 'g ' + (m % 60) + 'p' : m + ' phút';
    }

    function renderCalendar(days) {
      el.cal.innerHTML = '';
      var today = new Date(); today.setHours(12, 0, 0, 0);
      var mondayOffset = (today.getDay() + 6) % 7;            // số ngày từ thứ Hai tuần này
      var start = new Date(today.getTime() - (mondayOffset + 28) * 86400000);
      var p = Store.get('practiceTime', {});
      ['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'CN'].forEach(function (d) {
        var h = document.createElement('span'); h.className = 'cal-head'; h.textContent = d; el.cal.appendChild(h);
      });
      for (var d = 0; d < 35; d++) {
        var t = start.getTime() + d * 86400000;
        var k = dayKey(t);
        var c = document.createElement('span');
        if (t > today.getTime()) { c.className = 'cal-cell blank'; el.cal.appendChild(c); continue; }
        var lvl = !days[k] ? 0 : days[k] < 300 ? 1 : days[k] < 900 ? 2 : 3;
        c.className = 'cal-cell l' + lvl + (k === dayKey(Date.now()) ? ' today' : '');
        c.title = k + (p[k] ? ' · ' + fmtMin(p[k]) : '');
        c.textContent = new Date(t).getDate();
        el.cal.appendChild(c);
      }
    }

    function drawChart(canvas, points, color, maxY) {
      var dpr = window.devicePixelRatio || 1;
      var rect = canvas.getBoundingClientRect();
      canvas.width = Math.round(rect.width * dpr);
      canvas.height = Math.round(rect.height * dpr);
      var g = canvas.getContext('2d'), W = canvas.width, H = canvas.height;
      var pad = 8 * dpr;
      g.clearRect(0, 0, W, H);
      g.strokeStyle = 'rgba(255,255,255,0.07)';
      g.lineWidth = 1;
      [0, 0.5, 1].forEach(function (f) {
        var y = pad + (H - 2 * pad) * f;
        g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke();
      });
      if (!points.length) return;
      function x(i) { return points.length === 1 ? W / 2 : pad + (W - 2 * pad) * i / (points.length - 1); }
      function y(v) { return H - pad - (H - 2 * pad) * clamp(v / maxY, 0, 1); }
      g.strokeStyle = color;
      g.lineWidth = 2.5 * dpr;
      g.lineJoin = 'round';
      g.beginPath();
      points.forEach(function (v, i) { if (i === 0) g.moveTo(x(i), y(v)); else g.lineTo(x(i), y(v)); });
      g.stroke();
      g.fillStyle = color;
      points.forEach(function (v, i) { g.beginPath(); g.arc(x(i), y(v), 3 * dpr, 0, Math.PI * 2); g.fill(); });
    }

    function render() {
      var log = Store.get('activityLog', []);
      var p = Store.get('practiceTime', {});
      var days = activeDays();
      el.streak.textContent = streakCount(days) + ' ngày';
      var weekSec = 0;
      for (var i = 0; i < 7; i++) weekSec += p[dayKey(Date.now() - i * 86400000)] || 0;
      el.week.textContent = fmtMin(weekSec);
      var todayKey = dayKey(Date.now());
      el.today.textContent = log.filter(function (e) { return dayKey(e.t) === todayKey; }).length + ' bài';
      renderCalendar(days);

      // Biểu đồ
      el.charts.innerHTML = '';
      Object.keys(TYPES).forEach(function (type) {
        var cfg = TYPES[type];
        var pts = log.filter(function (e) { return e.type === type; }).map(cfg.val).filter(function (v) { return v != null; }).slice(-30);
        var card = document.createElement('div');
        card.className = 'chart-card';
        var avg = pts.length ? Math.round(pts.reduce(function (a, b) { return a + b; }, 0) / pts.length) : null;
        var recent = pts.slice(-5), older = pts.slice(-10, -5);
        var trend = '';
        if (recent.length && older.length) {
          var d = recent.reduce(function (a, b) { return a + b; }, 0) / recent.length - older.reduce(function (a, b) { return a + b; }, 0) / older.length;
          trend = d > 2 ? ' · <span class="c-green">▲ ' + Math.round(d) + '</span>' : d < -2 ? ' · <span class="c-red">▼ ' + Math.round(-d) + '</span>' : ' · ổn định';
        }
        card.innerHTML = '<div class="chart-head"><b>' + cfg.name + '</b><span>' + (pts.length ? 'TB ' + avg + ' ' + cfg.unit + ' · ' + pts.length + ' lần' + trend : 'Chưa có dữ liệu') + '</span></div>';
        var cv = document.createElement('canvas');
        cv.className = 'chart-canvas';
        card.appendChild(cv);
        el.charts.appendChild(card);
        requestAnimationFrame(function () { drawChart(cv, pts, cfg.color, 100); });
      });

      // Luyện quãng
      var ints = log.filter(function (e) { return e.type === 'interval'; }).slice(-50);
      var ic = document.createElement('div');
      ic.className = 'chart-card';
      ic.innerHTML = '<div class="chart-head"><b>Luyện quãng</b><span>' + (ints.length ? 'Đúng ' + ints.filter(function (e) { return e.ok; }).length + '/' + ints.length + ' câu gần nhất' : 'Chưa có dữ liệu') + '</span></div>';
      el.charts.appendChild(ic);

      // Lịch sử quãng giọng
      var ranges = log.filter(function (e) { return e.type === 'range'; });
      el.range.innerHTML = '';
      if (!ranges.length) {
        el.range.innerHTML = '<p class="hint">Chưa có lần đo nào. Hãy đo ở tab Quãng giọng.</p>';
      } else {
        ranges.slice(-8).reverse().forEach(function (r, i, arr) {
          var row = document.createElement('div');
          row.className = 'range-row';
          var prev = arr[i + 1];
          var span = r.high - r.low;
          var diff = prev ? span - (prev.high - prev.low) : 0;
          row.innerHTML = '<span>' + new Date(r.t).toLocaleDateString('vi-VN') + '</span><b>' + PP.midiToLabel(r.low) + ' – ' + PP.midiToLabel(r.high) + '</b><span>' + span + ' nửa cung' +
            (diff > 0 ? ' <span class="c-green">+' + diff + '</span>' : diff < 0 ? ' <span class="c-red">' + diff + '</span>' : '') + '</span>';
          el.range.appendChild(row);
        });
      }
      var last = ranges[ranges.length - 1];
      var age = last ? (Date.now() - last.t) / 86400000 : null;
      el.rangeHint.textContent = !last ? '' : age > 30 ? 'Đã ' + Math.floor(age) + ' ngày từ lần đo trước — nên đo lại để xem quãng giọng có rộng ra không.' : 'Nên đo lại quãng giọng mỗi tháng một lần.';
    }

    el.exportBtn.addEventListener('click', function () {
      var data = {
        exported: new Date().toISOString(),
        vocalRange: Store.get('vocalRange', {}),
        activityLog: Store.get('activityLog', []),
        practiceTime: Store.get('practiceTime', {})
      };
      var blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      VL.saveBlob(blob, 'VocalLab_tien_bo_' + dayKey(Date.now()) + '.json');
    });
    var resetArmed = false;
    el.resetBtn.addEventListener('click', function () {
      if (!resetArmed) {
        resetArmed = true;
        el.resetBtn.textContent = 'Bấm lần nữa để xoá';
        setTimeout(function () { resetArmed = false; el.resetBtn.textContent = 'Xoá dữ liệu tiến bộ'; }, 3000);
        return;
      }
      Store.remove('activityLog');
      Store.remove('practiceTime');
      practice = {};
      resetArmed = false;
      el.resetBtn.textContent = 'Xoá dữ liệu tiến bộ';
      render();
      toast('Đã xoá dữ liệu tiến bộ.');
    });

    VL.viewHooks.progress = { show: function () { if (unsaved) { Store.set('practiceTime', practice); unsaved = 0; } render(); } };
    document.addEventListener('activity-logged', function () { if (VL.currentView() === 'progress') render(); });
  })();
})();
