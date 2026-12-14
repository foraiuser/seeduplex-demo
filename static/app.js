const $ = id => document.getElementById(id);
const els = {
  status: $("status"), statusDot: $("statusDot"), logId: $("logId"),
  keyState: $("keyState"), voice: $("voice"), dialogId: $("dialogId"),
  speed: $("speed"), speedValue: $("speedValue"),
  loudness: $("loudness"), loudnessValue: $("loudnessValue"),
  autoCommit: $("autoCommit"), silenceMs: $("silenceMs"),
  silenceMsValue: $("silenceMsValue"), noiseThreshold: $("noiseThreshold"),
  noiseThresholdValue: $("noiseThresholdValue"),
  maxUtterance: $("maxUtterance"), maxUtteranceValue: $("maxUtteranceValue"),
  localBargeIn: $("localBargeIn"), bargeInMs: $("bargeInMs"),
  bargeInMsValue: $("bargeInMsValue"),
  webSearchEnabled: $("webSearchEnabled"), webSearchState: $("webSearchState"), webSources: $("webSources"),
  instructions: $("instructions"), connectBtn: $("connectBtn"),
  muteBtn: $("muteBtn"), commitBtn: $("commitBtn"),
  cancelBtn: $("cancelBtn"), closeBtn: $("closeBtn"),
  conversation: $("conversation"), events: $("events"),
  duration: $("duration"), sayText: $("sayText"), sayBtn: $("sayBtn"),
  clearEventsBtn: $("clearEventsBtn"), wave: document.querySelector(".wave"),
};

let sessionId = "";
let eventSource = null;
let mediaStream = null;
let captureContext = null;
let captureSource = null;
let captureProcessor = null;
let muted = false;
let startedAt = 0;
let timer = null;
let upload = null;
let sessionEpoch = 0;
let connecting = false;
let lastEventAt = 0;
let eventWatchdog = null;
let configured = false;
let serverAudioPaused = false;
let outputAudioDone = true;
let microphoneEpoch = 0;
let reconnectTimer = null;
let reconnectAttempts = 0;
let recoveryEpoch = 0;
let reconnecting = false;
let sessionMode = "chat";
let narrationPending = false;
let narrationActive = false;
let narrationAudioReceived = false;
let narrationStartTimer = null;
let cancelWaiter = null;
let playbackContext = null;
let playbackCursor = 0;
let currentUserTranscript = null;
const userTranscriptTurns = new Map();
let currentAiNode = null;
let autoCanceled = false;
let captureSamples = [];
let assistantSpeaking = false;
let capturePaused = false;
let resumeCaptureTimer = null;
let discardAudioUntilNextResponse = false;
let pendingCommit = false;
let pendingCancel = false;
let currentResponseId = "";
let canceledResponseId = "";
let speechDetected = false;
let speechStartedAt = 0;
let lastVoiceAt = 0;
let lastAutoCommitAt = 0;
let noiseFloor = 0.008;
let bargeInStartedAt = 0;
let lastBargeInAt = 0;
const activePlaybackSources = new Set();

function setStatus(text, state = "") {
  els.status.textContent = text;
  els.statusDot.className = `dot ${state}`;
}

function log(message) {
  const stamp = new Date().toLocaleTimeString("zh-CN", {hour12: false});
  els.events.textContent += `[${stamp}] ${message}\n`;
  if (els.events.textContent.length > 40000) els.events.textContent = els.events.textContent.slice(-30000);
  els.events.scrollTop = els.events.scrollHeight;
}

async function post(url, body, signal) {
  const response = await fetch(url, {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(25000),
  });
  const result = await response.json();
  if (!response.ok || result.ok === false) {
    const error = new Error(result.error || response.statusText);
    error.retryable = result.retryable === true;
    throw error;
  }
  return result;
}

async function loadConfig() {
  const response = await fetch("/api/config");
  const config = await response.json();
  if (!response.ok || config.ok === false) throw new Error(config.error || "配置读取失败");
  configured = !!config.configured;
  els.voice.value = config.voice || "zh_female_xiaohe_uranus_bigtts";
  els.instructions.value = config.instructions || "";
  els.speed.value = String(config.speed ?? 20);
  els.speedValue.textContent = els.speed.value;
  els.loudness.value = String(config.loudness ?? 6);
  els.loudnessValue.textContent = els.loudness.value;
  els.webSearchEnabled.checked = config.web_search_enabled !== false;
  els.webSearchState.textContent = config.web_search_configured === false ? "豆包搜索 · 凭据未配置" : "豆包搜索";
  els.keyState.textContent = config.configured
    ? "Key 已配置"
    : "Key 未配置";
  els.keyState.className = `pill ${config.configured ? "ok" : "error"}`;
  if (!config.configured) {
    setStatus("请先配置 API Key", "error");
    els.connectBtn.disabled = true;
  }
  updateControls(!!sessionId);
}

function updateControls(connected) {
  els.connectBtn.disabled = (connected && sessionMode === "chat") || connecting || narrationPending || narrationActive || !configured;
  els.muteBtn.disabled = !connected || !mediaStream || narrationPending || narrationActive;
  els.commitBtn.disabled = !connected || !mediaStream || narrationPending || narrationActive;
  els.cancelBtn.disabled = !connected || !assistantSpeaking || pendingCancel;
  els.cancelBtn.textContent = narrationActive ? "停止播报" : "打断回答";
  els.closeBtn.disabled = !connected;
  els.sayBtn.disabled = !configured || connecting || reconnecting || narrationPending || narrationActive;
  els.sayBtn.textContent = narrationPending ? "正在准备…" : narrationActive ? "正在播报…" : "立即播报";
  els.voice.disabled = connected;
  els.dialogId.disabled = connected;
  els.webSearchEnabled.disabled = connected;
}

function startTimer() {
  startedAt = Date.now();
  clearInterval(timer);
  timer = setInterval(() => {
    const seconds = Math.floor((Date.now() - startedAt) / 1000);
    els.duration.textContent =
      `${String(Math.floor(seconds / 60)).padStart(2, "0")}:` +
      `${String(seconds % 60).padStart(2, "0")}`;
  }, 500);
}

function stopTimer() {
  clearInterval(timer);
  timer = null;
}

function addTurn(role, text = "") {
  const empty = els.conversation.querySelector(".empty");
  if (empty) empty.remove();
  const node = document.createElement("div");
  node.className = `turn ${role === "AI" ? "ai" : ""}`;
  node.innerHTML = `<div class="role">${role}</div><p></p>`;
  node.querySelector("p").textContent = text;
  els.conversation.appendChild(node);
  els.conversation.scrollTop = els.conversation.scrollHeight;
  return node.querySelector("p");
}

function updateUserTranscript(event, final = false) {
  const itemId = String(event.item_id || "");
  let turn = itemId ? userTranscriptTurns.get(itemId) : currentUserTranscript;
  // Seeduplex ASR delta is a complete, revisable hypothesis for a content
  // segment. It is not an append-only token delta like the AI's text stream.
  const text = final ? (event.transcript ?? event.text) : event.delta;
  if (!turn && typeof text === "string" && text.length) {
    turn = {node: addTurn("YOU")};
    if (itemId) {
      userTranscriptTurns.set(itemId, turn);
      if (userTranscriptTurns.size > 100) userTranscriptTurns.delete(userTranscriptTurns.keys().next().value);
    }
  }
  if (!turn) return;
  if (typeof text === "string") {
    // completed may change content_index (observed: delta=0, completed=1).
    // Both fields are full utterance text, never separate appendable segments.
    turn.node.textContent = text;
  }
  if (!final) currentUserTranscript = turn;
  else if (currentUserTranscript === turn) currentUserTranscript = null;
}

function appendAi(text, final = false) {
  if (!currentAiNode) currentAiNode = addTurn("AI");
  currentAiNode.textContent += text || "";
  if (final) currentAiNode = null;
}

function floatToPcm16(input) {
  const output = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const value = Math.max(-1, Math.min(1, input[i]));
    output[i] = value < 0 ? value * 32768 : value * 32767;
  }
  return output;
}

function resample(input, sourceRate, targetRate) {
  if (sourceRate === targetRate) return input;
  const length = Math.round(input.length * targetRate / sourceRate);
  const output = new Float32Array(length);
  const ratio = sourceRate / targetRate;
  for (let i = 0; i < length; i++) {
    const index = i * ratio;
    const left = Math.floor(index);
    const right = Math.min(input.length - 1, left + 1);
    const mix = index - left;
    output[i] = input[left] * (1 - mix) + input[right] * mix;
  }
  return output;
}

function rms(samples) {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / Math.max(1, samples.length));
}

function maybeAutoCommit(samples) {
  if (!els.autoCommit.checked || pendingCommit || assistantSpeaking || muted) return;
  const now = performance.now();
  const level = rms(samples);
  // 空闲时缓慢估计环境底噪，避免固定阈值在不同麦克风上失效。
  if (!speechDetected) noiseFloor = noiseFloor * .98 + Math.min(level, .08) * .02;
  const configured = Number(els.noiseThreshold.value);
  const threshold = Math.max(configured, noiseFloor * 2.2);
  const speaking = level >= threshold;
  const maxMs = Number(els.maxUtterance.value) * 1000;
  if (
    speechDetected &&
    now - speechStartedAt >= maxMs &&
    now - lastAutoCommitAt >= 1500
  ) {
    lastAutoCommitAt = now;
    speechDetected = false;
    requestCommit(`自动判停：达到最长单轮${els.maxUtterance.value}s`);
    return;
  }
  if (speaking) {
    if (!speechDetected) {
      speechDetected = true;
      speechStartedAt = now;
      log(`• 本地检测到说话 rms=${level.toFixed(3)} threshold=${threshold.toFixed(3)}`);
    }
    lastVoiceAt = now;
    return;
  }
  if (!speechDetected || now - lastAutoCommitAt < 1500) return;
  const silenceMs = Number(els.silenceMs.value);
  if (now - lastVoiceAt >= silenceMs) {
    lastAutoCommitAt = now;
    speechDetected = false;
    requestCommit(`自动判停：连续静音${silenceMs}ms`);
  }
}

function maybeLocalBargeIn(samples) {
  if (
    !els.localBargeIn.checked ||
    !assistantSpeaking ||
    pendingCancel ||
    muted ||
    !sessionId
  ) {
    bargeInStartedAt = 0;
    return;
  }
  const now = performance.now();
  const level = rms(samples);
  // 播放期间会有扬声器回声；插话门限比自动判停更严格。
  const configured = Number(els.noiseThreshold.value);
  const threshold = Math.max(configured * 1.35, noiseFloor * 3.2, 0.032);
  if (level < threshold) {
    bargeInStartedAt = 0;
    return;
  }
  if (!bargeInStartedAt) bargeInStartedAt = now;
  if (
    now - bargeInStartedAt >= Number(els.bargeInMs.value) &&
    now - lastBargeInAt >= 1200
  ) {
    lastBargeInAt = now;
    bargeInStartedAt = 0;
    log(`• 本地检测到插话 rms=${level.toFixed(3)} threshold=${threshold.toFixed(3)}`);
    requestCancel("本地插话检测");
  }
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function startMicrophone(epoch) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
  if (epoch !== sessionEpoch) {
    stream.getTracks().forEach(track => track.stop());
    return false;
  }
  mediaStream = stream;
  const generation = ++microphoneEpoch;
  captureContext = new AudioContext();
  await captureContext.resume();
  if (epoch !== sessionEpoch) return false;
  captureContext.addEventListener("statechange", () => {
    if (generation !== microphoneEpoch || !sessionId) return;
    if (captureContext?.state === "suspended") {
      upload?.send("/api/mute");
      setStatus("麦克风采集已暂停，请返回页面", "error");
    }
  });
  for (const track of stream.getAudioTracks()) {
    track.addEventListener("ended", () => {
      if (generation === microphoneEpoch && sessionId) failSession("麦克风已断开，请检查设备后重新连接");
    });
  }
  captureSource = captureContext.createMediaStreamSource(mediaStream);
  captureProcessor = captureContext.createScriptProcessor(2048, 1, 1);
  captureProcessor.onaudioprocess = event => {
    if (generation !== microphoneEpoch || !sessionId || capturePaused || narrationPending || narrationActive || !upload) return;
    const original = event.inputBuffer.getChannelData(0);
    const resampled = resample(original, captureContext.sampleRate, 16000);
    if (muted) return;
    if (serverAudioPaused) {
      serverAudioPaused = false;
      setStatus("正在听", "live");
      log("✓ 麦克风音频已恢复");
    }
    maybeLocalBargeIn(resampled);
    const samples = resampled;
    captureSamples.push(...samples);
    while (captureSamples.length >= 320) {
      const frame = new Float32Array(captureSamples.splice(0, 320));
      const pcm = floatToPcm16(frame);
      upload.enqueue(pcm);
    }
    // Queue this callback's final audio before VAD queues a commit.
    maybeAutoCommit(resampled);
  };
  captureSource.connect(captureProcessor);
  captureProcessor.connect(captureContext.destination);
  els.wave.classList.add("live");
  return true;
}

async function stopMicrophone() {
  microphoneEpoch++;
  if (captureProcessor) {
    captureProcessor.disconnect();
    captureProcessor.onaudioprocess = null;
  }
  if (captureSource) captureSource.disconnect();
  if (mediaStream) mediaStream.getTracks().forEach(track => track.stop());
  const context = captureContext;
  mediaStream = captureContext = captureSource = captureProcessor = null;
  captureSamples = [];
  speechDetected = false;
  speechStartedAt = 0;
  lastVoiceAt = 0;
  bargeInStartedAt = 0;
  els.wave.classList.remove("live");
  if (context) await context.close().catch(() => {});
}

function ensurePlaybackContext() {
  if (!playbackContext) {
    playbackContext = new AudioContext({sampleRate: 24000});
    playbackCursor = playbackContext.currentTime;
  }
  if (playbackContext.state === "suspended") playbackContext.resume();
}

function playPcm16(base64) {
  if (discardAudioUntilNextResponse || !base64) return;
  ensurePlaybackContext();
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const view = new DataView(bytes.buffer);
  const samples = new Float32Array(Math.floor(bytes.length / 2));
  for (let i = 0; i < samples.length; i++) {
    samples[i] = view.getInt16(i * 2, true) / 32768;
  }
  const buffer = playbackContext.createBuffer(1, samples.length, 24000);
  buffer.copyToChannel(samples, 0);
  const source = playbackContext.createBufferSource();
  source.buffer = buffer;
  source.connect(playbackContext.destination);
  const context = playbackContext;
  activePlaybackSources.add(source);
  source.addEventListener("ended", () => {
    activePlaybackSources.delete(source);
    source.disconnect();
    if (context === playbackContext && outputAudioDone && activePlaybackSources.size === 0) {
      assistantSpeaking = false;
      els.cancelBtn.disabled = true;
      if (narrationActive) finishNarration();
      else if (sessionId) setStatus(mediaStream ? "正在听" : "可继续播报文字", "live");
    }
  }, {once: true});
  playbackCursor = Math.max(playbackCursor, playbackContext.currentTime + .03);
  source.start(playbackCursor);
  playbackCursor += buffer.duration;
}

function stopPlayback({closeContext = false} = {}) {
  for (const source of activePlaybackSources) {
    try { source.stop(0); } catch {}
    try { source.disconnect(); } catch {}
  }
  activePlaybackSources.clear();
  if (playbackContext && closeContext) {
    playbackContext.close().catch(() => {});
    playbackContext = null;
    playbackCursor = 0;
  }
  if (playbackContext) playbackCursor = playbackContext.currentTime;
}

function connectEvents() {
  const epoch = sessionEpoch;
  const source = new EventSource(`/api/events?session_id=${encodeURIComponent(sessionId)}`);
  const transport = upload;
  eventSource = source;
  lastEventAt = Date.now();
  eventWatchdog = setInterval(() => {
    if (epoch === sessionEpoch && Date.now() - lastEventAt > 20000) failSession("事件连接超时", true);
    if (sessionId && Date.now() - startedAt > 30000) reconnectAttempts = 0;
  }, 5000);
  source.onmessage = message => {
    if (epoch !== sessionEpoch) return;
    lastEventAt = Date.now();
    const event = JSON.parse(message.data);
    const type = event.type || "unknown";
    if (type !== "response.output_audio.delta" && type !== "response.output_text.delta" && type !== "local.ping") {
      log(`↓ ${type}`);
    }
    if (event.log_id) els.logId.textContent = `Logid：${event.log_id}`;
    switch (type) {
      case "local.connected":
        setStatus("已连接", "live");
        break;
      case "session.created":
        if (event.session?.id) els.dialogId.value = event.session.id;
        break;
      case "input_audio_buffer.committed":
        pendingCommit = false;
        clearTimeout(resumeCaptureTimer);
        els.commitBtn.disabled = false;
        els.commitBtn.textContent = "强制判停";
        setStatus("已判停，等待回答", "live");
        log("✓ 服务端已确认判停");
        speechDetected = false;
        if (!narrationPending && !narrationActive) {
          transport.send("/api/unmute")
            .then(result => { if (result && epoch === sessionEpoch) capturePaused = false; });
        }
        break;
      case "conversation.item.input_audio_transcription.started":
        // Transcription events can arrive after the answer starts. They are
        // not fresh microphone evidence and must never cancel playback.
        // Local VAD handles barge-in; native response.canceled is authoritative.
        currentUserTranscript = userTranscriptTurns.get(String(event.item_id || "")) || null;
        if (!assistantSpeaking) setStatus("正在听", "live");
        break;
      case "conversation.item.input_audio_transcription.delta":
        updateUserTranscript(event);
        break;
      case "conversation.item.input_audio_transcription.completed":
        updateUserTranscript(event, true);
        autoCanceled = false;
        setStatus("思考中", "live");
        break;
      case "response.output_text.delta":
        appendAi(event.delta || "");
        break;
      case "response.output_text.done":
        if (!currentAiNode) appendAi(event.text || "");
        appendAi("", true);
        break;
      case "response.output_audio.started":
        currentResponseId = String(event.response_id || "");
        if (pendingCancel || (canceledResponseId && currentResponseId === canceledResponseId)) {
          discardAudioUntilNextResponse = true;
          break;
        }
        if (canceledResponseId && currentResponseId !== canceledResponseId) {
          canceledResponseId = "";
        }
        discardAudioUntilNextResponse = false;
        outputAudioDone = false;
        assistantSpeaking = true;
        if (narrationActive) {
          narrationPending = false;
          updateControls(true);
        }
        els.cancelBtn.disabled = false;
        setStatus(narrationActive ? "正在播报文字" : "正在回答", "live");
        break;
      case "response.output_audio.delta":
        if (narrationActive && event.delta) {
          narrationAudioReceived = true;
          clearTimeout(narrationStartTimer);
          narrationStartTimer = null;
        }
        if (!discardAudioUntilNextResponse) playPcm16(event.delta || "");
        break;
      case "response.output_audio.done":
        if (canceledResponseId && String(event.response_id || "") === canceledResponseId) break;
        outputAudioDone = true;
        if (activePlaybackSources.size === 0) {
          assistantSpeaking = false;
          els.cancelBtn.disabled = true;
          if (narrationActive) finishNarration();
          else setStatus(mediaStream ? "正在听" : "可继续播报文字", "live");
        }
        break;
      case "response.done":
        if (!assistantSpeaking && !narrationPending && !narrationActive) setStatus(mediaStream ? "正在听" : "可继续播报文字", "live");
        break;
      case "local.web_search.started":
        setStatus("正在联网搜索", "live");
        log("… 豆包搜索正在检索公开网页");
        break;
      case "local.web_search.completed":
        setStatus("网页资料已返回", "live");
        log(`✓ 联网搜索返回 ${event.source_count || 0} 条资料，用时 ${event.elapsed_ms || 0}ms`);
        els.webSources.textContent = "";
        for (const source of event.sources || []) {
          if (!/^https?:\/\//.test(source.url || "")) continue;
          const link = document.createElement("a");
          link.href = source.url;
          link.textContent = source.title || source.url;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          els.webSources.appendChild(link);
        }
        break;
      case "local.web_search.error":
        setStatus("联网搜索暂不可用", "error");
        log(`网页搜索失败: ${event.error || "unknown"}`);
        break;
      case "response.canceled":
        stopPlayback();
        pendingCancel = false;
        assistantSpeaking = false;
        els.cancelBtn.disabled = true;
        els.cancelBtn.textContent = "打断回答";
        log("✓ 服务端已确认打断");
        if (!autoCanceled) setStatus("已打断", "live");
        autoCanceled = false;
        if (cancelWaiter) { cancelWaiter(true); cancelWaiter = null; }
        if (narrationActive && !narrationPending) finishNarration(true);
        break;
      case "local.interruption_context_set":
        log("✓ 模型已获知上一轮回答被用户打断");
        break;
      case "local.interruption_context_cleared":
        log("✓ 中断语义已消费，恢复普通会话");
        break;
      case "local.audio_paused":
        serverAudioPaused = true;
        if (mediaStream && !narrationPending && !narrationActive) setStatus("麦克风上行暂停，等待恢复", "error");
        log(event.message);
        break;
      case "error":
      case "local.error":
        failSession(typeof event.error === "string" ? event.error : JSON.stringify(event.error || event), event.retryable === true);
        break;
      case "local.closed":
        failSession("语音连接已关闭，请重新连接");
        break;
    }
  };
  source.onerror = () => {
    if (epoch === sessionEpoch) failSession("事件流断开", true);
  };
}

async function connect({automatic = false, mode = "chat"} = {}) {
  if (connecting || !configured) return;
  if (sessionId) {
    if (mode === "chat" && !mediaStream && !narrationPending && !narrationActive) {
      // A narration session has no tools. Recreate it with the selected chat
      // tools rather than attaching a microphone to a tool-less session.
      await closeSession();
      return connect({automatic, mode});
    }
    return;
  }
  if (!automatic) cancelRecovery();
  const epoch = ++sessionEpoch;
  connecting = true;
  sessionMode = mode;
  try {
    els.connectBtn.disabled = true;
    setStatus("连接中");
    ensurePlaybackContext();
    // Ask permission before opening a paid upstream session.
    if (mediaStream?.getAudioTracks().some(track => track.readyState === "ended")) {
      throw new Error("麦克风已断开，请检查设备后重新连接");
    }
    if (mode === "chat" && !mediaStream && !await startMicrophone(epoch)) return;
    const result = await post("/api/session", {
      voice: els.voice.value.trim(),
      dialog_id: els.dialogId.value.trim(),
      speed: Number(els.speed.value),
      loudness: Number(els.loudness.value),
      instructions: els.instructions.value,
      web_search_enabled: mode === "chat" && els.webSearchEnabled.checked,
    });
    if (epoch !== sessionEpoch) {
      post("/api/close", {session_id: result.session_id}).catch(() => {});
      return;
    }
    sessionId = result.session_id;
    connecting = false;
    upload = new AudioUploadQueue(sessionId, post, error => {
      if (epoch === sessionEpoch) failSession(error.message, error.retryable === true || error.name === "TypeError" || error.name === "TimeoutError");
    });
    els.logId.textContent = `Logid：${result.log_id || "—"}`;
    updateControls(true);
    startTimer();
    connectEvents();
    if (muted || mode === "narration") await upload.send("/api/mute");
    setStatus(mode === "narration" ? "文字播报连接已就绪" : muted ? "麦克风已关闭" : "正在听", "live");
    log(`session=${sessionId} voice=${result.voice}`);
    if (automatic) log("✓ 连接已恢复，已续接原对话，可以继续说话");
  } catch (error) {
    if (epoch === sessionEpoch) await failSession(`连接失败：${error.message}`, error.retryable === true || error.name === "TypeError" || error.name === "TimeoutError");
  }
}

async function closeSession() {
  cancelRecovery();
  const closing = sessionId;
  const cleanup = cleanupSession();
  if (closing) await post("/api/close", {session_id: closing}).catch(() => {});
  await cleanup;
}

function cancelRecovery() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  recoveryEpoch++;
  reconnectAttempts = 0;
  reconnecting = false;
}

async function failSession(message, retryable = false) {
  const closing = sessionId;
  const recoveringMode = sessionMode;
  const retry = retryable && reconnectAttempts < 3;
  const recovery = ++recoveryEpoch;
  const cleanup = cleanupSession({preserveMedia: retry});
  log(message);
  setStatus(retry ? "连接中断，正在恢复…" : "连接已断开，请重新连接", "error");
  if (closing) post("/api/close", {session_id: closing}).catch(() => {});
  await cleanup;
  if (recovery !== recoveryEpoch) return;
  if (retry) {
    reconnecting = true;
    const attempt = ++reconnectAttempts;
    const delay = [500, 1500, 3000][attempt - 1];
    updateControls(false);
    els.connectBtn.disabled = true;
    els.closeBtn.disabled = false;
    log(`… 正在续接对话，第 ${attempt}/3 次重连`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (recovery !== recoveryEpoch) return;
      reconnecting = false;
      connect({automatic: true, mode: recoveringMode});
    }, delay);
  } else if (retryable) {
    log("重连未成功，请检查网络后点击开始实时对话");
  }
}

async function cleanupSession({preserveMedia = false} = {}) {
  const epoch = ++sessionEpoch;
  connecting = false;
  upload?.close();
  upload = null;
  clearInterval(eventWatchdog);
  eventWatchdog = null;
  if (eventSource) eventSource.close();
  eventSource = null;
  sessionId = "";
  const microphoneStopped = preserveMedia ? Promise.resolve() : stopMicrophone();
  if (!preserveMedia) stopPlayback({closeContext: true});
  if (cancelWaiter) { cancelWaiter(false); cancelWaiter = null; }
  clearTimeout(narrationStartTimer);
  narrationStartTimer = null;
  narrationPending = narrationActive = false;
  narrationAudioReceived = false;
  assistantSpeaking = preserveMedia && activePlaybackSources.size > 0;
  captureSamples = [];
  capturePaused = false;
  if (!preserveMedia) muted = false;
  serverAudioPaused = false;
  outputAudioDone = true;
  autoCanceled = false;
  els.muteBtn.textContent = muted ? "打开麦克风" : "关闭麦克风";
  els.commitBtn.textContent = "强制判停";
  els.cancelBtn.textContent = "打断回答";
  currentAiNode = currentUserTranscript = null;
  userTranscriptTurns.clear();
  pendingCommit = false;
  pendingCancel = false;
  currentResponseId = "";
  canceledResponseId = "";
  discardAudioUntilNextResponse = false;
  clearTimeout(resumeCaptureTimer);
  speechDetected = false;
  bargeInStartedAt = 0;
  lastBargeInAt = lastAutoCommitAt = 0;
  noiseFloor = .008;
  stopTimer();
  setStatus("未连接");
  els.duration.textContent = "00:00";
  await microphoneStopped;
  if (epoch === sessionEpoch) updateControls(false);
}

els.speed.addEventListener("input", () => els.speedValue.textContent = els.speed.value);
els.loudness.addEventListener("input", () => els.loudnessValue.textContent = els.loudness.value);
els.silenceMs.addEventListener("input", () => els.silenceMsValue.textContent = `${els.silenceMs.value}ms`);
els.noiseThreshold.addEventListener("input", () => els.noiseThresholdValue.textContent = Number(els.noiseThreshold.value).toFixed(3));
els.maxUtterance.addEventListener("input", () => els.maxUtteranceValue.textContent = `${els.maxUtterance.value}s`);
els.bargeInMs.addEventListener("input", () => els.bargeInMsValue.textContent = `${els.bargeInMs.value}ms`);
els.connectBtn.addEventListener("click", connect);
els.closeBtn.addEventListener("click", closeSession);
els.muteBtn.addEventListener("click", () => {
  const transport = upload;
  const epoch = sessionEpoch;
  muted = !muted;
  captureSamples = [];
  if (muted) transport?.flush().then(result => {
    if (result && muted && epoch === sessionEpoch) transport.send("/api/mute");
  });
  else transport?.send("/api/unmute");
  els.muteBtn.textContent = muted ? "打开麦克风" : "关闭麦克风";
  setStatus(muted ? "麦克风已关闭" : "正在听", "live");
});
function requestCommit(reason = "手动强制判停") {
  if (!sessionId || pendingCommit || !upload || narrationPending || narrationActive) return;
  const epoch = sessionEpoch;
  const transport = upload;
  pendingCommit = true;
  capturePaused = true;
  els.commitBtn.disabled = true;
  els.commitBtn.textContent = "正在判停…";
  setStatus("正在提交判停", "live");
  log(`… ${reason}，等待已采集音频全部发送`);
  if (captureSamples.length) {
    const frame = new Float32Array(320);
    frame.set(captureSamples.splice(0, 320));
    const pcm = floatToPcm16(frame);
    transport.enqueue(pcm);
  }
  transport.commit()
    .then(result => {
      if (!result || epoch !== sessionEpoch) return;
      log("↑ input_audio_buffer.commit 已发送");
      resumeCaptureTimer = setTimeout(() => {
        if (!pendingCommit || epoch !== sessionEpoch) return;
        pendingCommit = false;
        els.commitBtn.disabled = false;
        els.commitBtn.textContent = "强制判停";
        transport.send("/api/unmute")
          .then(result => {
            if (!result || epoch !== sessionEpoch) return;
            capturePaused = false;
            log("! 未收到判停确认，已恢复上传");
          })
      }, 5000);
    });
}
els.commitBtn.addEventListener("click", () => requestCommit("手动强制判停"));
function requestCancel(reason = "手动打断") {
  if (!sessionId || pendingCancel || !assistantSpeaking) {
    if (reason === "手动打断") log("当前没有正在播报的回答，无需打断");
    return;
  }
  pendingCancel = true;
  const epoch = sessionEpoch;
  canceledResponseId = currentResponseId;
  discardAudioUntilNextResponse = true;
  assistantSpeaking = false;
  outputAudioDone = false;
  els.cancelBtn.disabled = true;
  els.cancelBtn.textContent = narrationActive ? "正在停止…" : "正在打断…";
  stopPlayback();
  log(`… ${reason}，立即停止本地播放`);
  upload.send("/api/cancel")
    .then(result => {
      if (!result || epoch !== sessionEpoch) return;
      log("↑ response.cancel 已发送");
      setStatus("正在打断", "live");
    });
}
els.cancelBtn.addEventListener("click", () => requestCancel("手动打断"));
function finishNarration(canceled = false) {
  const receivedAudio = narrationAudioReceived;
  clearTimeout(narrationStartTimer);
  narrationStartTimer = null;
  narrationPending = narrationActive = false;
  narrationAudioReceived = false;
  pendingCancel = false;
  capturePaused = false;
  outputAudioDone = true;
  updateControls(!!sessionId);
  if (sessionId && mediaStream && !muted) upload?.send("/api/unmute");
  setStatus(canceled ? "文字播报已停止" : receivedAudio ? "文字播报完成" : "未返回可播放的音频，请重试", receivedAudio || canceled ? "live" : "error");
  log(canceled ? "✓ 文字播报已停止" : receivedAudio ? "✓ 文字播报完成" : "文字播报未返回音频");
}

async function playText() {
  const text = els.sayText.value.trim();
  if (!text) { log("请先输入要播报的文字"); return; }
  if (!configured || connecting || narrationPending || narrationActive) return;
  // Create/resume Web Audio while the button click still has user activation.
  ensurePlaybackContext();
  narrationPending = true;
  updateControls(!!sessionId);
  try {
    if (!sessionId) await connect({mode: "narration"});
    if (!sessionId || !upload) return;
    const epoch = sessionEpoch;
    const transport = upload;
    capturePaused = true;
    captureSamples = [];
    if (!await transport.flush() || epoch !== sessionEpoch) return;
    if (!await transport.send("/api/mute") || epoch !== sessionEpoch) return;
    if (assistantSpeaking || pendingCancel) {
      const alreadyCanceling = pendingCancel;
      const acknowledged = new Promise(resolve => { cancelWaiter = resolve; });
      outputAudioDone = false;
      stopPlayback();
      pendingCancel = true;
      if (!alreadyCanceling && !await transport.send("/api/cancel")) return;
      let timeout;
      const ready = await Promise.race([acknowledged, new Promise(resolve => { timeout = setTimeout(() => resolve(false), 5000); })]);
      clearTimeout(timeout);
      cancelWaiter = null;
      if (!ready || epoch !== sessionEpoch) {
        if (epoch === sessionEpoch) {
          narrationPending = false; capturePaused = false;
          if (mediaStream && !muted) transport.send("/api/unmute");
          updateControls(true); log("未收到打断确认，请稍后重试播报");
        }
        return;
      }
    }
    pendingCancel = false;
    canceledResponseId = currentResponseId = "";
    discardAudioUntilNextResponse = false;
    narrationActive = true;
    narrationAudioReceived = false;
    narrationStartTimer = setTimeout(() => {
      if (epoch === sessionEpoch && narrationActive && !narrationAudioReceived) {
        failSession("指定文字播报超时，未返回音频；连接已重置，可再次点击立即播报");
      }
    }, 12000);
    if (await transport.send("/api/say", {text}) && epoch === sessionEpoch) {
      log("↑ 指定文字已发送，等待音频");
      updateControls(true);
    }
  } catch (error) {
    narrationPending = narrationActive = false;
    capturePaused = false;
    updateControls(!!sessionId);
    log(`文字播报失败：${error.message}`);
  }
}
els.sayBtn.addEventListener("click", playText);
els.clearEventsBtn.addEventListener("click", () => els.events.textContent = "");

window.addEventListener("beforeunload", () => {
  cancelRecovery();
  if (sessionId) navigator.sendBeacon(
    "/api/close",
    new Blob([JSON.stringify({session_id: sessionId})], {type: "application/json"})
  );
});

loadConfig().catch(error => {
  setStatus("配置读取失败", "error");
  log(error.message);
});
