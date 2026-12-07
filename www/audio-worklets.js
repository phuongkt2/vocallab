/*
 * audio-worklets.js — VocalLab
 * Chạy trong AudioWorkletGlobalScope.
 *  - 'pitch-shift': đổi tông (giữ nguyên tốc độ) bằng 2 đầu đọc trễ đan chéo (granular).
 *  - 'onset-probe': tìm mẫu đầu tiên vượt ngưỡng sau một thời điểm, dùng để đo độ trễ loa → micro.
 */

class PitchShiftProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: 'ratio', defaultValue: 1, minValue: 0.25, maxValue: 4, automationRate: 'k-rate' }];
  }

  constructor() {
    super();
    this.win = Math.round(sampleRate * 0.07);   // cửa sổ 70 ms
    this.len = this.win * 4;
    this.buf = [new Float32Array(this.len), new Float32Array(this.len)];
    this.w = 0;
    this.phase = 0;
  }

  read(ch, delay) {
    let pos = this.w - delay;
    while (pos < 0) pos += this.len;
    const i = Math.floor(pos);
    const f = pos - i;
    const b = this.buf[ch];
    const a = b[i % this.len];
    const c = b[(i + 1) % this.len];
    return a + (c - a) * f;
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    const n = output[0].length;
    const ratio = parameters.ratio[0];
    const hasIn = input && input.length > 0;

    for (let i = 0; i < n; i++) {
      const l = hasIn ? input[0][i] : 0;
      const r = hasIn ? input[input.length > 1 ? 1 : 0][i] : 0;
      this.buf[0][this.w] = l;
      this.buf[1][this.w] = r;

      if (Math.abs(ratio - 1) < 1e-4) {
        output[0][i] = l;
        if (output.length > 1) output[1][i] = r;
      } else {
        const p1 = this.phase;
        const p2 = (this.phase + 0.5) % 1;
        const s1 = Math.sin(Math.PI * p1);
        const s2 = Math.sin(Math.PI * p2);
        const g1 = s1 * s1;
        const g2 = s2 * s2;
        const d1 = 1 + p1 * this.win;
        const d2 = 1 + p2 * this.win;
        output[0][i] = this.read(0, d1) * g1 + this.read(0, d2) * g2;
        if (output.length > 1) output[1][i] = this.read(1, d1) * g1 + this.read(1, d2) * g2;
        this.phase += (1 - ratio) / this.win;
        this.phase -= Math.floor(this.phase);
      }
      this.w = (this.w + 1) % this.len;
    }
    return true;
  }
}

class OnsetProbeProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.armFrame = -1;
    this.threshold = 0.2;
    this.port.onmessage = (e) => {
      this.armFrame = e.data.armFrame;
      this.threshold = e.data.threshold || 0.2;
    };
  }

  process(inputs) {
    const input = inputs[0];
    if (this.armFrame >= 0 && input && input[0]) {
      const ch = input[0];
      for (let i = 0; i < ch.length; i++) {
        const frame = currentFrame + i;
        if (frame < this.armFrame) continue;
        if (Math.abs(ch[i]) > this.threshold) {
          this.port.postMessage({ frame: frame });
          this.armFrame = -1;
          break;
        }
      }
    }
    return true;
  }
}

registerProcessor('pitch-shift', PitchShiftProcessor);
registerProcessor('onset-probe', OnsetProbeProcessor);
