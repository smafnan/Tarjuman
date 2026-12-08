/**
 * Plays sound that arrives in pieces as one steady stream.
 *
 * In the desktop app the sound of a calling program is captured outside the page and arrives
 * here as 16-bit mono samples, a few milliseconds at a time, at the rate this context runs at.
 * The pieces never arrive evenly, and nothing arrives while the program is quiet, but what
 * listens to this stream (speech detection, the live engine) needs a sample for every moment:
 * it measures pauses by counting samples. So this plays what it has, and silence otherwise.
 *
 * It runs on the audio thread, driven by the audio clock: no timers, which a window hidden
 * behind the call would slow down.
 */

/** What is kept in hand before playing starts, against pieces that arrive unevenly. */
const CUSHION_SECONDS = 0.08;
/** More than this in hand means the stream fell behind (the app stood still): skip ahead. */
const MOST_SECONDS = 0.5;
const RING_SECONDS = 2;

class PcmSource extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ring = new Float32Array(Math.round(RING_SECONDS * sampleRate));
    this.cushion = Math.round(CUSHION_SECONDS * sampleRate);
    this.most = Math.round(MOST_SECONDS * sampleRate);
    /** Where the next sample is read, and how many are waiting. */
    this.read = 0;
    this.waiting = 0;
    this.playing = false;
    // The sound comes straight from the app on a port of its own, handed over once: it does
    // not pass through the page, which may be busy drawing.
    this.port.onmessage = (event) => {
      const feed = event.data && event.data.feed;
      if (feed) feed.onmessage = (message) => this.push(message.data);
    };
  }

  /** @param {ArrayBuffer} buffer 16-bit samples, little-endian. */
  push(buffer) {
    if (!(buffer instanceof ArrayBuffer)) return;
    let samples = new Int16Array(buffer, 0, buffer.byteLength >> 1);
    const ring = this.ring;
    // More than fits: only the newest is of use.
    if (this.waiting + samples.length > ring.length) {
      this.read = 0;
      this.waiting = 0;
      if (samples.length > this.most) samples = samples.subarray(samples.length - this.most);
    }
    let write = (this.read + this.waiting) % ring.length;
    for (let i = 0; i < samples.length; i++) {
      ring[write] = samples[i] / 32768;
      write = write + 1 === ring.length ? 0 : write + 1;
    }
    this.waiting += samples.length;
    if (this.waiting > this.most) {
      // Catch up to now. What is skipped is lost, but staying behind would delay every
      // sentence from here on.
      this.read = (this.read + this.waiting - this.cushion) % ring.length;
      this.waiting = this.cushion;
    }
  }

  process(_inputs, outputs) {
    const out = outputs[0] && outputs[0][0];
    if (!out) return true;
    if (!this.playing) {
      // Silence (the block arrives zeroed) until there is a cushion again.
      if (this.waiting < this.cushion) return true;
      this.playing = true;
    }
    const ring = this.ring;
    const take = Math.min(out.length, this.waiting);
    let read = this.read;
    for (let i = 0; i < take; i++) {
      out[i] = ring[read];
      read = read + 1 === ring.length ? 0 : read + 1;
    }
    this.read = read;
    this.waiting -= take;
    // Ran dry: the program is quiet, or its sound is late. The rest of the block is silence.
    if (take < out.length) this.playing = false;
    return true;
  }
}

registerProcessor('tarjuman-pcm-source', PcmSource);
