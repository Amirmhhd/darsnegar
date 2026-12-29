// AudioWorklet processor: downmix to mono, resample to 16 kHz, emit
// 150 ms Float32 chunks (2400 samples) as transferable buffers.
// Runs on the audio rendering thread: preallocated buffers, no per-block
// allocation except the chunk buffer that is transferred out.

const TARGET_RATE = 16000;
const CHUNK_SAMPLES = 2400; // 150 ms at 16 kHz
const IN_CAPACITY = 32768; // >2 chunks even at 96 kHz input

class PcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / TARGET_RATE; // input samples per output sample
    this.inBuf = new Float32Array(IN_CAPACITY);
    this.inLen = 0;
    this.pos = 0; // fractional read position inside inBuf
    this.needed = Math.ceil(this.step * CHUNK_SAMPLES) + 2;
  }

  process(inputs) {
    const channels = inputs[0];
    if (!channels || channels.length === 0 || channels[0].length === 0) {
      return true; // silence / no input yet; stay alive
    }
    const frames = channels[0].length;
    const chCount = channels.length;

    // Downmix into the preallocated buffer. If it ever fills (consumer
    // stalled), drop the oldest input rather than growing.
    if (this.inLen + frames > IN_CAPACITY) {
      const drop = this.inLen + frames - IN_CAPACITY;
      this.inBuf.copyWithin(0, drop, this.inLen);
      this.inLen -= drop;
      this.pos = Math.max(0, this.pos - drop);
    }
    const inv = 1 / chCount;
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      for (let c = 0; c < chCount; c++) sum += channels[c][i];
      this.inBuf[this.inLen + i] = sum * inv;
    }
    this.inLen += frames;

    while (this.inLen - this.pos >= this.needed) {
      const out = new Float32Array(CHUNK_SAMPLES);
      let sumSq = 0;
      let p = this.pos;
      for (let i = 0; i < CHUNK_SAMPLES; i++) {
        const idx = Math.floor(p);
        const frac = p - idx;
        const a = this.inBuf[idx];
        const b = this.inBuf[idx + 1] ?? a;
        const v = a + (b - a) * frac; // linear interpolation resample
        out[i] = v;
        sumSq += v * v;
        p += this.step;
      }
      const consumed = Math.floor(p);
      this.inBuf.copyWithin(0, consumed, this.inLen);
      this.inLen -= consumed;
      this.pos = p - consumed;
      this.port.postMessage(
        { pcm: out, rms: Math.sqrt(sumSq / CHUNK_SAMPLES) },
        [out.buffer],
      );
    }
    return true;
  }
}

registerProcessor('darsnegar-pcm', PcmProcessor);
