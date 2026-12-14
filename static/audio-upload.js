// One bounded, cancellable upload queue per session. PCM frames remain 20ms;
// HTTP requests combine up to five frames to avoid 50 sequential RTTs/second.
class AudioUploadQueue {
  constructor(sessionId, request, onError, options = {}) {
    this.sessionId = sessionId;
    this.request = request;
    this.onError = onError;
    this.frames = [];
    this.pendingSamples = 0;
    this.limit = options.limit ?? 16000;
    this.delay = options.delay ?? 40;
    this.closed = false;
    this.controller = new AbortController();
    this.running = null;
    this.timer = null;
  }

  enqueue(frame) {
    if (this.closed) return;
    if (this.pendingSamples + frame.length > this.limit) {
      this.fail(new Error("音频上传积压超过 1 秒，请检查网络后重新连接"));
      return;
    }
    this.frames.push(frame);
    this.pendingSamples += frame.length;
    if (!this.timer && !this.running) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flush();
      }, this.delay);
    }
  }

  async send(url, body = {}) {
    if (this.closed) return false;
    try {
      const result = await this.request(url, {...body, session_id: this.sessionId}, this.controller.signal);
      return this.closed ? false : result;
    } catch (error) {
      this.fail(error);
      return false;
    }
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.closed) return Promise.resolve(false);
    if (this.running) return this.running;
    this.running = this.drain().finally(() => { this.running = null; });
    return this.running;
  }

  async drain() {
    while (this.frames.length && !this.closed) {
      const frames = this.frames.splice(0, 5);
      const size = frames.reduce((sum, frame) => sum + frame.length, 0);
      const bytes = new Uint8Array(size * 2);
      const view = new DataView(bytes.buffer);
      let offset = 0;
      for (const frame of frames) {
        for (const sample of frame) {
          view.setInt16(offset, sample, true);
          offset += 2;
        }
      }
      const audio = btoa(String.fromCharCode(...bytes));
      if (!await this.send("/api/audio", {audio})) return false;
      this.pendingSamples -= size;
    }
    return !this.closed;
  }

  async commit() {
    if (!await this.flush()) return false;
    return this.send("/api/commit");
  }

  fail(error) {
    if (this.closed) return;
    this.close();
    this.onError(error);
  }

  close() {
    this.closed = true;
    this.controller.abort();
    clearTimeout(this.timer);
    this.timer = null;
    this.frames = [];
    this.pendingSamples = 0;
  }
}

if (typeof module !== "undefined") module.exports = {AudioUploadQueue};
