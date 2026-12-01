// Synthesized Web Audio sound effects (no external audio assets required)

class SoundController {
  constructor() {
    this.ctx = null;
    this.muted = false;
  }

  ensureContext() {
    if (this.muted) return null;
    if (typeof window === 'undefined') return null;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!this.ctx) {
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  toggleMute() {
    this.muted = !this.muted;
    return this.muted;
  }

  playTone(freq, duration, type = 'sine', volume = 0.08, delay = 0) {
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(volume, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  playSelect() {
    this.playTone(520, 0.07, 'triangle', 0.06);
  }

  playFlag() {
    this.playTone(390, 0.06, 'sine', 0.05);
  }

  playReveal() {
    this.playTone(620, 0.09, 'sine', 0.07, 0);
    this.playTone(780, 0.11, 'sine', 0.05, 0.04);
  }

  playStore() {
    this.playTone(523.25, 0.12, 'triangle', 0.07, 0);
    this.playTone(659.25, 0.16, 'triangle', 0.08, 0.08);
  }

  playMine() {
    this.playTone(130, 0.28, 'sawtooth', 0.09, 0);
    this.playTone(85, 0.35, 'triangle', 0.09, 0.05);
  }

  playTick() {
    this.playTone(880, 0.04, 'sine', 0.03);
  }

  playGameOver() {
    this.playTone(440, 0.16, 'triangle', 0.07, 0);
    this.playTone(554.37, 0.16, 'triangle', 0.07, 0.1);
    this.playTone(659.25, 0.28, 'triangle', 0.08, 0.2);
  }
}

export const sound = new SoundController();
