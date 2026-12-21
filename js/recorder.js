/**
 * The microphone, as a stream of 32 kHz mono audio.
 *
 *   const rec = new Recorder();
 *   await rec.open();                      asks for the microphone
 *   await rec.start(onAudio, onLevel);     onAudio(Float32Array at 32 kHz), onLevel(0..1)
 *   rec.stop();
 */
import { SR } from './engine.js';
import { StreamConverter } from './resample.js';

export class Recorder {
  constructor() {
    this.stream = null;
    this.ctx = null;
    this.onLost = null;   // the microphone was taken away (a call, another app)
  }

  async open() {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('This browser cannot use the microphone here. The page must be opened over https.');
    }
    // The phone's voice processing is made for speech and removes birdsong: all off
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
    this.stream.getAudioTracks()[0]?.addEventListener('ended', () => this.onLost?.());
  }

  async start(onAudio, onLevel) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    this.ctx = new Ctx({ latencyHint: 'playback' });
    await this.ctx.audioWorklet.addModule(new URL('./audio-worklet.js', import.meta.url));
    const source = this.ctx.createMediaStreamSource(this.stream);
    const capture = new AudioWorkletNode(this.ctx, 'capture', {
      numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit',
    });
    // Through a muted output, so every browser keeps the graph running
    const mute = this.ctx.createGain();
    mute.gain.value = 0;
    source.connect(capture).connect(mute).connect(this.ctx.destination);

    const converter = new StreamConverter(Math.round(this.ctx.sampleRate), SR);
    capture.port.onmessage = ({ data }) => {
      if (onLevel) {
        let sum = 0;
        for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
        onLevel(Math.sqrt(sum / data.length));
      }
      const out = converter.process(data);
      if (out.length) onAudio(out);
    };
    if (this.ctx.state !== 'running') await this.ctx.resume();
  }

  /** After the page was hidden: the browser may have paused the audio. */
  async resume() {
    if (this.ctx && this.ctx.state !== 'running') await this.ctx.resume().catch(() => {});
  }

  stop() {
    this.stream?.getTracks().forEach(t => t.stop());
    this.ctx?.close().catch(() => {});
    this.stream = this.ctx = null;
  }
}

/** A whole audio file as 32 kHz mono samples. */
export async function decodeFile(arrayBuffer) {
  const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const ctx = new Offline(1, 1, SR);
  const audio = await ctx.decodeAudioData(arrayBuffer);
  let mono = audio.getChannelData(0);
  if (audio.numberOfChannels > 1) {
    mono = new Float32Array(audio.length);
    for (let c = 0; c < audio.numberOfChannels; c++) {
      const ch = audio.getChannelData(c);
      for (let i = 0; i < ch.length; i++) mono[i] += ch[i] / audio.numberOfChannels;
    }
  }
  if (Math.round(audio.sampleRate) === SR) return mono;
  // A browser that decoded at the file's own rate
  const conv = new StreamConverter(Math.round(audio.sampleRate), SR);
  const a = conv.process(mono), b = conv.flush();
  const out = new Float32Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}
