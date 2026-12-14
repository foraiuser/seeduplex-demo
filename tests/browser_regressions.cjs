const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const {AudioUploadQueue} = require('../static/audio-upload.js');
const tick = () => new Promise(resolve => setImmediate(resolve));

test('upload batches PCM in order before committing', async () => {
  const calls = [];
  const q = new AudioUploadQueue('session-A', async (url, body) => {
    calls.push({url, body}); return {ok: true};
  }, assert.fail, {delay: 1000});
  for (let i = 0; i < 12; i++) q.enqueue(new Int16Array(320).fill(i));
  await q.commit();
  assert.deepEqual(calls.map(call => call.url), ['/api/audio', '/api/audio', '/api/audio', '/api/commit']);
  const bytes = Buffer.concat(calls.slice(0, 3).map(call => Buffer.from(call.body.audio, 'base64')));
  for (let i = 0; i < 12; i++) assert.equal(bytes.readInt16LE(i * 640), i);
  assert(calls.every(call => call.body.session_id === 'session-A'));
  q.close();
});

test('closing aborts in-flight request and cancels all queued old audio', async () => {
  let finish, signal;
  const calls = [];
  const old = new AudioUploadQueue('old', async (url, body, activeSignal) => {
    calls.push(body.session_id); signal = activeSignal;
    await new Promise(resolve => {finish = resolve;}); return {ok: true};
  }, assert.fail, {delay: 1000});
  for (let i = 0; i < 10; i++) old.enqueue(new Int16Array(320));
  const draining = old.flush();
  old.close();
  assert(signal.aborted);
  finish();
  assert.equal(await draining, false);
  const current = new AudioUploadQueue('new', async (_, body) => {
    calls.push(body.session_id); return {ok: true};
  }, assert.fail, {delay: 1000});
  current.enqueue(new Int16Array(320));
  await current.flush();
  assert.deepEqual(calls, ['old', 'new']);
  current.close();
});

test('slow network has a bounded backlog and reports once', async () => {
  const errors = [];
  const q = new AudioUploadQueue('slow', async () => {throw new Error('failed');}, e => errors.push(e), {delay: 1000});
  for (let i = 0; i < 100; i++) q.enqueue(new Int16Array(320));
  assert(q.closed);
  assert.equal(errors.length, 1);
  assert.equal(q.pendingSamples, 0);
  assert.equal(await q.commit(), false);
});

test('request failure cancels the rest of an audio batch', async () => {
  let requests = 0, errors = 0;
  const q = new AudioUploadQueue('failed', async () => {requests++; throw new Error('session closed');}, () => errors++, {delay: 1000});
  for (let i = 0; i < 10; i++) q.enqueue(new Int16Array(320));
  await q.flush();
  assert.equal(requests, 1);
  assert.equal(errors, 1);
});

function browser() {
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, {value: '0', textContent: '', checked: false, disabled: false, classList: {add(){}, remove(){}}, addEventListener(){}, querySelector(){return null;}, appendChild(){}});
    return nodes.get(id);
  };
  const calls = [];
  const track = {stopped: false, stop(){this.stopped = true;}, addEventListener(){}};
  class Context {
    state = 'running'; sampleRate = 16000;
    async resume(){}
    async close(){this.state = 'closed';}
    addEventListener(){}
    createMediaStreamSource(){return {connect(){}, disconnect(){}};}
    createScriptProcessor(){return {connect(){}, disconnect(){}};}
  }
  const ctx = vm.createContext({
    console, AudioUploadQueue, AbortController, AbortSignal, btoa, atob,
    setTimeout, clearTimeout, setInterval, clearInterval, performance,
    document: {getElementById: node, querySelector: node},
    window: {addEventListener(){}}, AudioContext: Context,
    navigator: {mediaDevices: {async getUserMedia(){return {getTracks: () => [track], getAudioTracks: () => [track]};}}},
    EventSource: class {close(){this.closed = true;}},
    fetch: async (url, options) => {
      calls.push({url, options});
      return {ok: true, json: async () => url === '/api/config' ? {configured: true} : {ok: true, session_id: 'browser-session'}};
    },
  });
  vm.runInContext(fs.readFileSync(require.resolve('../static/app.js'), 'utf8'), ctx);
  return {ctx, nodes, track, calls, run: code => vm.runInContext(code, ctx)};
}

test('microphone permission precedes session creation; rejected permission opens no session', async () => {
  const b = browser(); await tick();
  b.run('navigator.mediaDevices.getUserMedia = async () => {throw new Error("permission denied");}');
  await b.run('connect()');
  assert(!b.calls.some(call => call.url === '/api/session'));
  assert.equal(b.run('sessionId'), '');
});

test('late microphone permission after cleanup stops tracks without creating a session', async () => {
  const b = browser(); await tick();
  b.run('let permissionResolve; navigator.mediaDevices.getUserMedia = () => new Promise(resolve => {permissionResolve = resolve;})');
  const opening = b.run('connect()');
  await b.run('cleanupSession()');
  b.ctx.testTrack = b.track;
  b.run('permissionResolve({getTracks: () => [testTrack]})');
  await opening;
  assert(b.track.stopped);
  assert(!b.calls.some(call => call.url === '/api/session'));
});

test('SSE failure cancels uploads while preserving microphone for recovery', async () => {
  const b = browser(); await tick();
  await b.run('connect()');
  const oldSource = b.run('eventSource');
  oldSource.onerror(); await tick();
  assert.equal(b.run('sessionId'), '');
  assert.equal(b.run('upload'), null);
  assert(oldSource.closed);
  assert(!b.track.stopped);
  assert.match(b.nodes.get('status').textContent, /恢复/);
  assert.equal(b.run('reconnectAttempts'), 1);
  await b.run('closeSession()');
  assert(b.track.stopped);
});

test('transient close reconnects using the existing dialog and microphone', async () => {
  const b = browser(); await tick();
  await b.run('connect()');
  b.run('els.dialogId.value = "original-dialog"');
  await b.run('failSession("test EOF", true)');
  await new Promise(resolve => setTimeout(resolve, 550));
  await tick();
  assert.equal(b.run('sessionId'), 'browser-session');
  const creates = b.calls.filter(call => call.url === '/api/session');
  assert.equal(creates.length, 2);
  assert.equal(JSON.parse(creates[1].options.body).dialog_id, 'original-dialog');
  assert(!b.track.stopped);
  assert.match(b.nodes.get('events').textContent, /连接已恢复/);
  await b.run('closeSession()');
});

test('manual close cancels scheduled recovery', async () => {
  const b = browser(); await tick();
  await b.run('connect()');
  await b.run('failSession("test EOF", true)');
  await b.run('closeSession()');
  await new Promise(resolve => setTimeout(resolve, 550));
  assert.equal(b.calls.filter(call => call.url === '/api/session').length, 1);
  assert.equal(b.run('sessionId'), '');
});

test('policy failure does not reconnect and recovery attempts are capped', async () => {
  const b = browser(); await tick();
  await b.run('connect()');
  await b.run('failSession("policy", false)');
  assert.equal(b.run('reconnectTimer'), null);
  assert(b.track.stopped);
  await b.run('connect()');
  b.run('reconnectAttempts = 3');
  await b.run('failSession("again EOF", true)');
  assert.equal(b.run('reconnectTimer'), null);
  await b.run('closeSession()');
});

test('delayed transcription cannot interrupt or destroy current playback', async () => {
  const b = browser(); await tick();
  await b.run('connect()');
  b.run('assistantSpeaking = true; const beforePlayback = playbackContext');
  const events = b.run('eventSource');
  events.onmessage({data: JSON.stringify({type:'conversation.item.input_audio_transcription.started'})});
  assert.equal(b.run('assistantSpeaking'), true);
  assert.equal(b.run('playbackContext === beforePlayback'), true);
  assert(!b.calls.some(call => call.url === '/api/cancel'));
  await b.run('closeSession()');
});

test('automatic recovery preserves a manually muted microphone', async () => {
  const b = browser(); await tick();
  await b.run('connect()');
  b.run('muted = true');
  await b.run('failSession("EOF", true)');
  await new Promise(resolve => setTimeout(resolve, 550));
  await tick();
  assert.equal(b.run('muted'), true);
  assert.equal(b.nodes.get('muteBtn').textContent, '打开麦克风');
  assert(b.calls.some(call => call.url === '/api/mute'));
  await b.run('closeSession()');
});

function transcriptHarness(b) {
  b.run('const renderedUserTurns = []; addTurn = () => {const node = {textContent: ""}; renderedUserTurns.push(node); return node;}');
  const source = b.run('eventSource');
  return (type, fields) => source.onmessage({data: JSON.stringify({type: `conversation.item.input_audio_transcription.${type}`, ...fields})});
}

test('cumulative user hypotheses replace text and final correction is authoritative', async () => {
  const b = browser(); await tick(); await b.run('connect()');
  const emit = transcriptHarness(b);
  emit('started', {item_id: 'question'});
  for (const delta of ['那明天', '那明天的', '那明天的天气', '那明天的天气怎么样呀', '那明天的天气怎么样呀']) {
    emit('delta', {item_id: 'question', content_index: 1, delta});
  }
  emit('completed', {item_id: 'question', content_index: 1, text: '明天的天气怎么样呀？'});
  emit('completed', {item_id: 'question', content_index: 1, text: '明天的天气怎么样呀？'});
  assert.equal(b.run('renderedUserTurns.length'), 1);
  assert.equal(b.run('renderedUserTurns[0].textContent'), '明天的天气怎么样呀？');
  await b.run('closeSession()');
});

test('non-prefix ASR revisions overwrite the previous hypothesis', async () => {
  const b = browser(); await tick(); await b.run('connect()');
  const emit = transcriptHarness(b);
  emit('delta', {item_id: 'revision', delta: '明天的天汽'});
  emit('delta', {item_id: 'revision', delta: '明天的天气'});
  emit('completed', {item_id: 'revision'});
  assert.equal(b.run('renderedUserTurns[0].textContent'), '明天的天气');
  await b.run('closeSession()');
});

test('late completed event corrects its own item without merging different turns', async () => {
  const b = browser(); await tick(); await b.run('connect()');
  const emit = transcriptHarness(b);
  emit('delta', {item_id: 'one', delta: '第一个问'});
  emit('started', {item_id: 'two'});
  emit('delta', {item_id: 'two', delta: '第二个问'});
  emit('completed', {item_id: 'one', text: '第一个问题。'});
  emit('completed', {item_id: 'two', text: '第二个问题。'});
  assert.equal(b.run('renderedUserTurns.length'), 2);
  assert.equal(b.run('renderedUserTurns[0].textContent'), '第一个问题。');
  assert.equal(b.run('renderedUserTurns[1].textContent'), '第二个问题。');
  await b.run('closeSession()');
});

test('final content index change replaces the whole utterance rather than duplicating it', async () => {
  const b = browser(); await tick(); await b.run('connect()');
  const emit = transcriptHarness(b);
  emit('delta', {item_id: 'segments', content_index: 0, delta: '明天'});
  emit('delta', {item_id: 'segments', content_index: 0, delta: '明天的天气怎么样'});
  emit('completed', {item_id: 'segments', content_index: 1, text: '明天的天气怎么样？'});
  assert.equal(b.run('renderedUserTurns[0].textContent'), '明天的天气怎么样？');
  await b.run('closeSession()');
});

test('VAD commit queues the entire last capture callback before commit', async () => {
  const b = browser(); await tick();
  await b.run('connect()');
  b.run('maybeAutoCommit = () => requestCommit("test tail"); captureProcessor.onaudioprocess({inputBuffer: {getChannelData: () => new Float32Array(2048).fill(.5)}})');
  await tick(); await tick();
  const audio = b.calls.filter(call => call.url === '/api/audio');
  const bytes = Buffer.concat(audio.map(call => Buffer.from(JSON.parse(call.options.body).audio, 'base64')));
  assert.equal(bytes.length, 2240 * 2); // Last 128 samples padded to a 320-sample frame.
  assert.equal(bytes.readInt16LE(2047 * 2), 16383);
  const ordered = b.calls.filter(call => call.url === '/api/audio' || call.url === '/api/commit');
  assert.equal(ordered.at(-1).url, '/api/commit');
  await b.run('cleanupSession()');
});

test('standalone text narration opens a session without microphone permission', async () => {
  const b = browser(); await tick();
  assert.equal(b.nodes.get('sayBtn').disabled, false);
  b.run('navigator.mediaDevices.getUserMedia = async () => {throw new Error("must not request microphone");}; els.sayText.value = "指定文字测试"');
  await b.run('playText()');
  assert.equal(b.run('sessionMode'), 'narration');
  assert.equal(b.run('mediaStream'), null);
  const created = b.calls.find(call => call.url === '/api/session');
  assert.equal(JSON.parse(created.options.body).web_search_enabled, false);
  assert.equal(JSON.parse(b.calls.find(call => call.url === '/api/say').options.body).text, '指定文字测试');
  assert.equal(b.run('capturePaused'), true);
  await b.run('closeSession()');
});

test('narration waits for prior cancellation and clears stale audio filters', async () => {
  const b = browser(); await tick(); await b.run('connect()');
  b.run('els.sayText.value = "新的播报"; pendingCancel = true; discardAudioUntilNextResponse = true; canceledResponseId = "old"');
  const playing = b.run('playText()');
  await tick();
  assert(!b.calls.some(call => call.url === '/api/say'));
  b.run('eventSource.onmessage({data:JSON.stringify({type:"response.canceled"})})');
  await playing;
  assert(b.calls.some(call => call.url === '/api/say'));
  assert.equal(b.run('pendingCancel'), false);
  assert.equal(b.run('discardAudioUntilNextResponse'), false);
  assert.equal(b.run('canceledResponseId'), '');
  assert(!b.calls.some(call => call.url === '/api/cancel')); // Don't send a duplicate cancel.
  await b.run('closeSession()');
});

test('narration pauses microphone, then restores upload only after playback completes', async () => {
  const b = browser(); await tick(); await b.run('connect()');
  b.run('els.sayText.value = "播报"');
  await b.run('playText()');
  assert.equal(b.run('capturePaused'), true);
  assert(b.calls.some(call => call.url === '/api/mute'));
  b.run('eventSource.onmessage({data:JSON.stringify({type:"response.output_audio.started",response_id:"text"})})');
  b.run('eventSource.onmessage({data:JSON.stringify({type:"input_audio_buffer.committed"})})');
  await tick();
  assert.equal(b.run('capturePaused'), true);
  b.run('eventSource.onmessage({data:JSON.stringify({type:"response.output_audio.done",response_id:"text"})})');
  await tick();
  assert.equal(b.run('narrationActive'), false);
  assert.equal(b.run('capturePaused'), false);
  assert(b.calls.some(call => call.url === '/api/unmute'));
  assert.equal(b.nodes.get('sayBtn').disabled, false);
  await b.run('closeSession()');
});

test('canceling playback keeps the user-activated AudioContext available', async () => {
  const b = browser(); await tick(); await b.run('connect()');
  b.run('const contextBeforeCancel = playbackContext; assistantSpeaking = true; requestCancel()');
  assert.equal(b.run('playbackContext === contextBeforeCancel'), true);
  assert.equal(b.run('playbackContext.state'), 'running');
  await b.run('closeSession()');
});

test('late UI refresh does not disable stop after narration audio has started', async () => {
  const b = browser(); await tick(); await b.run('connect({mode:"narration"})');
  b.run('narrationActive = true; narrationPending = true; eventSource.onmessage({data:JSON.stringify({type:"response.output_audio.started",response_id:"text"})}); updateControls(true)');
  assert.equal(b.nodes.get('cancelBtn').disabled, false);
  assert.equal(b.nodes.get('cancelBtn').textContent, '停止播报');
  await b.run('closeSession()');
});

test('switching text-only session to chat recreates it with the search tool', async () => {
  const b = browser(); await tick();
  await b.run('connect({mode:"narration"})');
  b.run('els.webSearchEnabled.checked = true');
  await b.run('connect()');
  const created = b.calls.filter(call => call.url === '/api/session');
  assert.equal(created.length, 2);
  assert.equal(JSON.parse(created[1].options.body).web_search_enabled, true);
  assert.notEqual(b.run('mediaStream'), null);
  await b.run('closeSession()');
});
