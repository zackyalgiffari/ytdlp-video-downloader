const $ = (id) => document.getElementById(id);
const INFO_CACHE_MS = 10 * 60 * 1000;

let current = null; // info about the video in the active tab
let selected = null; // {mode, height}

function send(cmd, data = {}) {
  return chrome.runtime.sendMessage({ cmd, ...data });
}

function showState(name) {
  for (const el of document.querySelectorAll(".state")) {
    el.hidden = el.id !== `state-${name}`;
  }
}

function showMessage(title, body, code) {
  $("msg-title").textContent = title;
  $("msg-body").textContent = body || "";
  $("msg-code").hidden = !code;
  $("msg-code").textContent = code || "";
  showState("message");
}

// ---------------------------------------------------------------- format helpers
function fmtDuration(sec) {
  if (!sec && sec !== 0) return "";
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

function fmtBytes(n) {
  if (!n) return "";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toLocaleString("en-US", { maximumFractionDigits: n < 10 ? 1 : 0 })} ${units[i]}`;
}

function heightLabel(h) {
  if (h >= 4320) return "8K";
  if (h >= 2160) return "4K";
  return `${h}p`;
}

function jobStatusText(job) {
  switch (job.status) {
    case "queued": return "Waiting…";
    case "starting": return "Starting…";
    case "downloading": {
      const parts = [];
      if (job.percent != null) parts.push(`${job.percent.toLocaleString("en-US")}%`);
      if (job.total) parts.push(`of ${fmtBytes(job.total)}`);
      const tail = [];
      if (job.speed) tail.push(`${fmtBytes(job.speed)}/s`);
      if (job.eta != null) tail.push(`${fmtDuration(job.eta)} left`);
      return [parts.join(" "), ...tail].filter(Boolean).join(", ") || "Downloading…";
    }
    case "processing":
      return job.mode === "audio" ? "Converting to MP3…" : "Merging video and audio…";
    case "done": return "Done";
    case "error": return job.message || "Failed";
    default: return job.status;
  }
}

// ---------------------------------------------------------------- jobs list
function renderJobs(jobs) {
  const list = Object.values(jobs || {}).sort((a, b) => b.createdAt - a.createdAt);
  $("jobs-section").hidden = list.length === 0;
  $("clear").hidden = !list.some((j) => j.status === "done" || j.status === "error");
  const ul = $("jobs");
  const tpl = $("job-template");
  const existing = new Map([...ul.children].map((li) => [li.dataset.id, li]));

  list.forEach((job, index) => {
    let li = existing.get(job.id);
    if (!li) {
      li = tpl.content.firstElementChild.cloneNode(true);
      li.dataset.id = job.id;
      li.querySelector(".job-cancel").addEventListener("click", () => send("cancel", { id: job.id }));
      li.querySelector(".job-remove").addEventListener("click", () => send("remove", { id: job.id }));
      li.querySelector(".job-reveal").addEventListener("click", () =>
        send("reveal", { filepath: li.dataset.filepath }));
    }
    existing.delete(job.id);
    const active = job.status !== "done" && job.status !== "error";
    li.dataset.status = job.status;
    li.dataset.filepath = job.filepath || "";
    li.querySelector(".job-title").textContent = job.title;
    li.querySelector(".job-title").title = job.title;
    li.querySelector(".job-label").textContent = job.label;
    li.querySelector(".bar span").style.width = `${job.status === "done" ? 100 : job.percent || 0}%`;
    li.querySelector(".job-status").textContent = jobStatusText(job);
    li.querySelector(".job-status").title = jobStatusText(job);
    li.querySelector(".job-cancel").hidden = !active;
    li.querySelector(".job-reveal").hidden = job.status !== "done";
    li.querySelector(".job-remove").hidden = active;
    if (ul.children[index] !== li) ul.insertBefore(li, ul.children[index] || null);
  });
  for (const li of existing.values()) li.remove();
}

chrome.storage.session.onChanged.addListener((changes) => {
  if (changes.jobs) renderJobs(changes.jobs.newValue);
});

$("clear").addEventListener("click", () => send("clearFinished"));

// ---------------------------------------------------------------- current video
function buildOptions(info) {
  const box = $("format-options");
  box.replaceChildren();
  const options = info.heights.map((h) => ({ mode: "video", height: h, text: heightLabel(h) }));
  if (!options.length && !info.hasAudio) options.push({ mode: "video", height: null, text: "Best" });
  if (!options.length && info.hasAudio) options.push({ mode: "video", height: null, text: "Video" });
  if (info.hasAudio) options.push({ mode: "audio", height: null, text: "MP3" });

  const videoHeights = info.heights;
  const preferred = videoHeights.find((h) => h <= 1080) ?? videoHeights[0] ?? null;
  const defaultOpt = options.find((o) => o.mode === "video" && o.height === preferred) || options[0];

  for (const opt of options) {
    const label = document.createElement("label");
    if (opt.mode === "audio") label.className = "audio";
    const input = document.createElement("input");
    input.type = "radio";
    input.name = "format";
    input.checked = opt === defaultOpt;
    input.addEventListener("change", () => select(opt));
    const span = document.createElement("span");
    span.textContent = opt.text;
    label.append(input, span);
    box.append(label);
  }
  select(defaultOpt);
}

function select(opt) {
  selected = opt;
  const btn = $("download");
  btn.textContent = opt.mode === "audio"
    ? "Download audio as MP3"
    : opt.height ? `Download video in ${heightLabel(opt.height)}` : "Download video";
}

function showInfo(info) {
  current = info;
  $("title").textContent = info.title || info.webpageUrl;
  $("uploader").textContent = info.uploader || "";
  $("uploader").hidden = !info.uploader;
  const img = $("thumb");
  if (info.thumbnail) {
    img.src = info.thumbnail;
    img.hidden = false;
  } else {
    img.hidden = true;
  }
  const dur = fmtDuration(info.duration);
  $("duration").textContent = dur;
  $("duration").hidden = !dur;
  buildOptions(info);
  showState("ready");
}

$("download").addEventListener("click", async () => {
  if (!current || !selected) return;
  const btn = $("download");
  btn.disabled = true;
  const res = await send("download", {
    url: current.webpageUrl,
    mode: selected.mode,
    height: selected.height,
    title: current.title,
    thumbnail: current.thumbnail,
  });
  const original = btn.textContent;
  btn.textContent = res?.ok ? "Added to downloads" : `Failed: ${res?.message}`;
  setTimeout(() => {
    btn.textContent = original;
    btn.disabled = false;
  }, 1500);
});

async function getCachedInfo(url) {
  const key = `info:${url}`;
  const data = await chrome.storage.session.get(key);
  const hit = data[key];
  return hit && Date.now() - hit.at < INFO_CACHE_MS ? hit.info : null;
}

async function setCachedInfo(url, info) {
  await chrome.storage.session.set({ [`info:${url}`]: { at: Date.now(), info } });
}

async function init() {
  const { jobs } = await chrome.storage.session.get("jobs");
  renderJobs(jobs);

  // popup.html?url=... lets you test the popup in a normal tab.
  const override = new URLSearchParams(location.search).get("url");
  const [tab] = override ? [] : await chrome.tabs.query({ active: true, currentWindow: true });
  const url = override || tab?.url || "";
  if (!/^https?:\/\//.test(url)) {
    showMessage("Open a video page first", "Go to a page with a video on it, then click this icon again.");
    return;
  }

  const cached = await getCachedInfo(url);
  if (cached) {
    showInfo(cached);
    return;
  }

  const pong = await send("ping");
  if (!pong?.ok) {
    const msg = pong?.message || "";
    if (/not found|forbidden/i.test(msg)) {
      showMessage(
        "The helper app is not installed",
        "This extension needs yt-dlp on your computer. Run this in Terminal from the project folder, then open the popup again:",
        "./scripts/install.sh",
      );
    } else {
      showMessage("The helper app is not working", msg);
    }
    return;
  }

  const info = await send("info", { url });
  if (!info?.ok) {
    showMessage("No downloadable video on this page", info?.message);
    return;
  }
  await setCachedInfo(url, info);
  showInfo(info);
}

init().catch((err) => showMessage("Something went wrong", err.message));
