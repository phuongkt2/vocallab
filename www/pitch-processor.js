/*
 * pitch-processor.js — VocalLab
 * Thuật toán YIN phát hiện tần số cơ bản + các hàm tiện ích về nốt nhạc.
 * Không phụ thuộc thư viện ngoài, chạy hoàn toàn offline.
 */
(function (global) {
  'use strict';

  var NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  var SOLFEGE = ['Đô', 'Đô#', 'Rê', 'Rê#', 'Mi', 'Pha', 'Pha#', 'Son', 'Son#', 'La', 'La#', 'Si'];
  var A4_FREQ = 440;
  var A4_MIDI = 69;

  /* ---------------- Tiện ích nốt nhạc ---------------- */

  function freqToMidi(freq) {
    return A4_MIDI + 12 * Math.log2(freq / A4_FREQ);
  }

  function midiToFreq(midi) {
    return A4_FREQ * Math.pow(2, (midi - A4_MIDI) / 12);
  }

  function midiToLabel(midi) {
    var m = Math.round(midi);
    var name = NOTE_NAMES[((m % 12) + 12) % 12];
    var octave = Math.floor(m / 12) - 1;
    return name + octave;
  }

  function midiToSolfege(midi) {
    var m = Math.round(midi);
    return SOLFEGE[((m % 12) + 12) % 12];
  }

  /** Thông tin đầy đủ của một tần số: nốt gần nhất + độ lệch cents. */
  function noteInfo(freq) {
    if (!freq || freq <= 0) return null;
    var midiFloat = freqToMidi(freq);
    var midi = Math.round(midiFloat);
    var cents = Math.round((midiFloat - midi) * 100);
    return {
      freq: freq,
      midiFloat: midiFloat,
      midi: midi,
      cents: cents,
      name: NOTE_NAMES[((midi % 12) + 12) % 12],
      octave: Math.floor(midi / 12) - 1,
      label: midiToLabel(midi),
      solfege: midiToSolfege(midi),
      targetFreq: midiToFreq(midi)
    };
  }

  function rms(buf) {
    var sum = 0;
    for (var i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    return Math.sqrt(sum / buf.length);
  }

  /** Đổi RMS (0..1) sang dBFS (-100..0). */
  function rmsToDb(value) {
    if (value <= 0.00001) return -100;
    return Math.max(-100, 20 * Math.log10(value));
  }

  function median(arr) {
    if (!arr.length) return 0;
    var s = arr.slice().sort(function (a, b) { return a - b; });
    var mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  }

  function percentile(arr, p) {
    if (!arr.length) return 0;
    var s = arr.slice().sort(function (a, b) { return a - b; });
    var idx = Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))));
    return s[idx];
  }

  /* ---------------- Bộ phát hiện YIN ---------------- */

  /**
   * @param {number} sampleRate
   * @param {number} bufferSize  kích thước khung (fftSize của AnalyserNode)
   * @param {object} opts {threshold, minFreq, maxFreq}
   */
  function YinDetector(sampleRate, bufferSize, opts) {
    opts = opts || {};
    this.sampleRate = sampleRate;
    this.bufferSize = bufferSize;
    this.threshold = opts.threshold != null ? opts.threshold : 0.12;
    this.minFreq = opts.minFreq != null ? opts.minFreq : 60;
    this.maxFreq = opts.maxFreq != null ? opts.maxFreq : 1100;
    this.half = Math.floor(bufferSize / 2);
    this.yin = new Float32Array(this.half);
  }

  /**
   * Trả về {freq, probability}. freq = 0 khi không tìm thấy cao độ rõ ràng.
   */
  YinDetector.prototype.detect = function (buf) {
    var sr = this.sampleRate;
    var W = this.half;
    var y = this.yin;
    var tauMin = Math.max(2, Math.floor(sr / this.maxFreq));
    var tauMax = Math.min(W - 2, Math.floor(sr / this.minFreq));
    var tau, i, sum, d;

    // Bước 1+2: hàm sai phân
    y[0] = 0;
    for (tau = 1; tau <= tauMax; tau++) {
      sum = 0;
      for (i = 0; i < W; i++) {
        d = buf[i] - buf[i + tau];
        sum += d * d;
      }
      y[tau] = sum;
    }

    // Bước 3: chuẩn hoá trung bình tích luỹ (CMNDF)
    y[0] = 1;
    var running = 0;
    for (tau = 1; tau <= tauMax; tau++) {
      running += y[tau];
      y[tau] = running > 0 ? (y[tau] * tau) / running : 1;
    }

    // Bước 4: ngưỡng tuyệt đối
    var tauEst = -1;
    for (tau = tauMin; tau <= tauMax; tau++) {
      if (y[tau] < this.threshold) {
        while (tau + 1 <= tauMax && y[tau + 1] < y[tau]) tau++;
        tauEst = tau;
        break;
      }
    }
    if (tauEst === -1) return { freq: 0, probability: 0 };

    // Bước 5: nội suy parabol để tăng độ chính xác
    var better = tauEst;
    if (tauEst > 1 && tauEst < tauMax) {
      var s0 = y[tauEst - 1], s1 = y[tauEst], s2 = y[tauEst + 1];
      var denom = s0 - 2 * s1 + s2;
      if (denom !== 0) better = tauEst + (s0 - s2) / (2 * denom);
    }

    var freq = sr / better;
    if (freq < this.minFreq || freq > this.maxFreq) return { freq: 0, probability: 0 };
    return { freq: freq, probability: Math.max(0, Math.min(1, 1 - y[tauEst])) };
  };

  /* ---------------- Bộ làm mượt ---------------- */

  /** Lọc trung vị trên N khung gần nhất, tự reset khi im lặng. */
  function PitchSmoother(size) {
    this.size = size || 5;
    this.values = [];
    this.silentFrames = 0;
  }
  PitchSmoother.prototype.push = function (freq) {
    if (!freq) {
      this.silentFrames++;
      if (this.silentFrames > 4) this.values = [];
      return 0;
    }
    this.silentFrames = 0;
    // Bỏ khung nhảy quãng tám đột ngột so với trung vị hiện tại
    if (this.values.length >= 3) {
      var med = median(this.values);
      var jump = Math.abs(12 * Math.log2(freq / med));
      if (jump > 10 && this.values.length < this.size) {
        this.values = [];
      }
    }
    this.values.push(freq);
    if (this.values.length > this.size) this.values.shift();
    return median(this.values);
  };

  global.PitchProcessor = {
    NOTE_NAMES: NOTE_NAMES,
    SOLFEGE: SOLFEGE,
    freqToMidi: freqToMidi,
    midiToFreq: midiToFreq,
    midiToLabel: midiToLabel,
    midiToSolfege: midiToSolfege,
    noteInfo: noteInfo,
    rms: rms,
    rmsToDb: rmsToDb,
    median: median,
    percentile: percentile,
    YinDetector: YinDetector,
    PitchSmoother: PitchSmoother
  };
})(typeof window !== 'undefined' ? window : globalThis);
