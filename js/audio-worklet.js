/**
 * Runs on the audio thread: collects the microphone's samples into blocks of
 * 4096 and hands each block to the page.
 */
class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Float32Array(4096);
    this.at = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (channel) {
      for (let i = 0; i < channel.length; i++) {
        this.block[this.at++] = channel[i];
        if (this.at === this.block.length) {
          this.port.postMessage(this.block, [this.block.buffer]);
          this.block = new Float32Array(4096);
          this.at = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('capture', Capture);
