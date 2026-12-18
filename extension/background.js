// Service worker: bridges the popup and the native host (yt-dlp).
const HOST_NAME = "io.github.ytdlp_video_downloader";
const REQUEST_TIMEOUT_MS = 90_000;
const IDLE_DISCONNECT_MS = 60_000;

let port = null;
let reqSeq = 0;
const pending = new Map(); // reqId -> {resolve, reject, timer}
let idleTimer = null;

// ---------------------------------------------------------------- jobs store
// Every download's state lives in chrome.storage.session so the popup can read
// it at any time (and follow changes through storage.onChanged).
let jobs = null;
let loadPromise = null;
let writeChain = Promise.resolve();

function loadJobs() {
  loadPromise ??= chrome.storage.session.get("jobs").then((data) => {
    jobs = data.jobs || {};
    return jobs;
  });
  return loadPromise;
}

function saveJobs() {
  const snapshot = JSON.parse(JSON.stringify(jobs));
  writeChain = writeChain.then(() => chrome.storage.session.set({ jobs: snapshot }));
  updateBadge();
  return writeChain;
}

async function updateJob(id, patch) {
  await loadJobs();
  if (!jobs[id]) return;
  Object.assign(jobs[id], patch, { updatedAt: Date.now() });
  await saveJobs();
}

function isActive(job) {
  return job.status !== "done" && job.status !== "error";
}

function updateBadge() {
  const active = Object.values(jobs || {}).filter(isActive).length;
  chrome.action.setBadgeText({ text: active ? String(active) : "" });
  chrome.action.setBadgeBackgroundColor({ color: "#2563eb" });
}

// ---------------------------------------------------------------- native port
function ensurePort() {
  if (port) return port;
  port = chrome.runtime.connectNative(HOST_NAME);
  port.onMessage.addListener(onHostMessage);
  port.onDisconnect.addListener(() => {
    const reason = chrome.runtime.lastError?.message || "Lost connection to the native host";
    console.warn("native host disconnected:", reason);
    port = null;
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    pending.clear();
    loadJobs().then(() => {
      let changed = false;
      for (const job of Object.values(jobs)) {
        if (isActive(job)) {
          Object.assign(job, { status: "error", message: `Host stopped: ${reason}` });
          changed = true;
        }
      }
      if (changed) saveJobs();
    });
  });
  scheduleIdleCheck();
  return port;
}

function request(msg) {
  return new Promise((resolve, reject) => {
    let p;
    try {
      p = ensurePort();
    } catch (err) {
      reject(err);
      return;
    }
    const reqId = ++reqSeq;
    const timer = setTimeout(() => {
      pending.delete(reqId);
      reject(new Error("The native host did not respond (timeout)"));
    }, REQUEST_TIMEOUT_MS);
    pending.set(reqId, { resolve, reject, timer });
    p.postMessage({ ...msg, reqId });
  });
}

function onHostMessage(msg) {
  if (msg.reqId && pending.has(msg.reqId)) {
    const p = pending.get(msg.reqId);
    pending.delete(msg.reqId);
    clearTimeout(p.timer);
    p.resolve(msg);
    scheduleIdleCheck();
    return;
  }
  switch (msg.type) {
    case "progress": {
      const patch = { status: msg.status };
      for (const k of ["percent", "speed", "eta", "downloaded", "total", "postprocessor"]) {
        if (msg[k] !== undefined) patch[k] = msg[k];
      }
      updateJob(msg.id, patch);
      break;
    }
    case "done":
      updateJob(msg.id, { status: "done", percent: 100, filepath: msg.filepath, speed: null, eta: null })
        .then(scheduleIdleCheck);
      break;
    case "error":
      if (msg.id) {
        updateJob(msg.id, { status: "error", message: msg.message, cancelled: !!msg.cancelled })
          .then(scheduleIdleCheck);
      }
      break;
  }
}

// An open native port keeps the service worker and the Python process alive.
// Close it when no download is active and no request is pending.
function scheduleIdleCheck() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(async () => {
    await loadJobs();
    const busy = pending.size > 0 || Object.values(jobs).some(isActive);
    if (!busy && port) {
      port.disconnect();
      port = null;
    } else if (busy) {
      scheduleIdleCheck();
    }
  }, IDLE_DISCONNECT_MS);
}

// ---------------------------------------------------------------- popup API
async function startDownload({ url, mode, height, title, thumbnail }) {
  await loadJobs();
  const id = crypto.randomUUID();
  const label = mode === "audio" ? "Audio MP3" : height ? `${height}p` : "Best";
  jobs[id] = {
    id, url, mode, height: height || null, title: title || url, thumbnail: thumbnail || null,
    label, status: "queued", percent: 0, createdAt: Date.now(), updatedAt: Date.now(),
  };
  await saveJobs();
  try {
    ensurePort().postMessage({ type: "download", id, url, mode, height: height || null });
  } catch (err) {
    await updateJob(id, { status: "error", message: err.message });
  }
  return { id };
}

const handlers = {
  async ping() {
    return request({ type: "ping" });
  },
  async info({ url }) {
    return request({ type: "info", url });
  },
  download: startDownload,
  async cancel({ id }) {
    await loadJobs();
    if (port && jobs[id] && isActive(jobs[id])) {
      port.postMessage({ type: "cancel", id });
    } else {
      await updateJob(id, { status: "error", message: "Cancelled", cancelled: true });
    }
    return { ok: true };
  },
  async reveal({ filepath }) {
    ensurePort().postMessage({ type: "reveal", filepath });
    scheduleIdleCheck();
    return { ok: true };
  },
  async remove({ id }) {
    await loadJobs();
    if (jobs[id] && !isActive(jobs[id])) {
      delete jobs[id];
      await saveJobs();
    }
    return { ok: true };
  },
  async clearFinished() {
    await loadJobs();
    for (const [id, job] of Object.entries(jobs)) {
      if (!isActive(job)) delete jobs[id];
    }
    await saveJobs();
    return { ok: true };
  },
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const fn = handlers[msg?.cmd];
  if (!fn) return false;
  fn(msg)
    .then((res) => sendResponse({ ok: true, ...res }))
    .catch((err) => sendResponse({ ok: false, message: err.message || String(err) }));
  return true; // async response
});

// When the service worker starts fresh, "active" jobs from an earlier session are
// orphaned (their host process is gone). Mark them as failed.
loadJobs().then(() => {
  let changed = false;
  for (const job of Object.values(jobs)) {
    if (isActive(job) && !port) {
      Object.assign(job, { status: "error", message: "Interrupted (browser or extension was reloaded)" });
      changed = true;
    }
  }
  if (changed) saveJobs();
  else updateBadge();
});
