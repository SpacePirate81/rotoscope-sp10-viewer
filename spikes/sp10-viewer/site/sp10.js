"use strict";

// Geometry comes from layout.json, written by make_clips.py.
// The reader never guesses. If a reference block is unreadable, the row fails.

const errors = [];
let layoutSpec = null;
let manifest = null;
let counts = null;
let stamp = "";
let showToken = 0;
let lastResults = null;
let busy = false;

const stampEl = document.getElementById("stamp");
const deviceEl = document.getElementById("device");
const liveEl = document.getElementById("live");
const statusEl = document.getElementById("status");
const summaryEl = document.getElementById("summary");
const rowsEl = document.getElementById("rows");
const resultsEl = document.getElementById("resultsJson");
const errorsHeader = document.getElementById("errorsHeader");
const errorsBody = document.getElementById("errorsBody");
const view = document.getElementById("view");
const video = document.getElementById("decoder");
const clipEl = document.getElementById("clip");
const methodEl = document.getElementById("method");
const seedEl = document.getElementById("seed");
const scrubEl = document.getElementById("scrub");
const jumpEl = document.getElementById("jump");

function logError(sentence, raw) {
  const detail = raw === undefined || raw === null || String(raw) === "" ? "" : String(raw);
  errors.push(detail && detail !== sentence ? sentence + "\n" + detail : sentence);
  errorsHeader.textContent = "Errors (" + errors.length + ")";
  errorsBody.textContent = errors.join("\n\n");
}

window.onerror = function (message, source, line) {
  logError("A script error stopped the page.", message + " (" + source + ":" + line + ")");
};

window.addEventListener("unhandledrejection", function (event) {
  const reason = event.reason && event.reason.stack ? event.reason.stack : event.reason;
  logError("A background task failed.", reason);
});

video.addEventListener("error", function () {
  const err = video.error;
  const code = err ? err.code : "none";
  const message = err && err.message ? err.message : "";
  logError("The video failed.", "MediaError code " + code + " " + message);
});

function pad5(n) {
  return String(n).padStart(5, "0");
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickFrames(count, frameCount, seed) {
  const rng = mulberry32(seed);
  const pool = [];
  for (let i = 0; i < frameCount; i += 1) pool.push(i);
  const n = Math.min(count, frameCount);
  for (let i = 0; i < n; i += 1) {
    const j = i + Math.floor(rng() * (frameCount - i));
    const tmp = pool[i];
    pool[i] = pool[j];
    pool[j] = tmp;
  }
  return pool.slice(0, n);
}

function median(values) {
  const sorted = values.slice().sort(function (a, b) { return a - b; });
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function timeEt(date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  function get(type) {
    const part = parts.find(function (item) { return item.type === type; });
    return part ? part.value : "";
  }
  return get("year") + "-" + get("month") + "-" + get("day") + " " +
    get("hour") + ":" + get("minute") + ":" + get("second") + " ET";
}

function deviceInfo() {
  return {
    userAgent: navigator.userAgent,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    devicePixelRatio: window.devicePixelRatio,
    screen: screen.width + "x" + screen.height,
  };
}

function showDevice() {
  const info = deviceInfo();
  deviceEl.textContent = info.userAgent + " | " + info.innerWidth + "×" + info.innerHeight +
    " | devicePixelRatio " + info.devicePixelRatio + " | screen " + info.screen;
}

async function loadJson(url) {
  let response;
  try {
    response = await fetch(url, { cache: "no-store" });
  } catch (err) {
    logError("Could not load " + url + ".", err);
    throw err;
  }
  if (!response.ok) {
    logError("Could not load " + url + ".", response.status + " " + response.statusText);
    throw new Error(response.status + " " + url);
  }
  return response.json();
}

async function loadImage(url) {
  let response;
  try {
    response = await fetch(url, { cache: "no-store" });
  } catch (err) {
    logError("Could not load " + url + ".", err);
    throw err;
  }
  if (!response.ok) {
    logError("Could not load " + url + ".", response.status + " " + response.statusText);
    throw new Error(response.status + " " + url);
  }
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  const image = new Image();
  try {
    await new Promise(function (resolve, reject) {
      image.onload = function () { resolve(); };
      image.onerror = function () { reject(new Error("The image could not be decoded: " + url)); };
      image.src = objectUrl;
    });
    if (image.decode) await image.decode();
  } catch (err) {
    logError("The image could not be decoded.", url);
    throw err;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
  return image;
}

function geometry(width, height, kind) {
  const scale = Math.min(width, height) / layoutSpec.ref_short;
  const block = layoutSpec.block * scale;
  const gap = layoutSpec.gap * scale;
  const pad = layoutSpec.pad * scale;
  const rowW = 9 * block + 8 * gap;
  const x0 = (width - rowW) / 2;
  const codeH = 2 * block + gap;
  const y0 = kind === "frame" ? pad : (height - pad - codeH);
  const radius = Math.max(2, Math.round(block * layoutSpec.sample_frac));
  return { block: block, gap: gap, x0: x0, y0: y0, radius: radius };
}

function sample(data, width, height, cx, cy, radius) {
  const x = Math.round(cx);
  const y = Math.round(cy);
  if (x - radius < 0 || y - radius < 0 || x + radius >= width || y + radius >= height) {
    return null;
  }
  let sum = 0;
  let count = 0;
  for (let yy = y - radius; yy <= y + radius; yy += 1) {
    for (let xx = x - radius; xx <= x + radius; xx += 1) {
      const i = (yy * width + xx) * 4;
      sum += data[i] + data[i + 1] + data[i + 2];
      count += 3;
    }
  }
  return sum / count;
}

function readCode(imageData, kind) {
  const width = imageData.width;
  const height = imageData.height;
  const geo = geometry(width, height, kind);
  function center(row, col) {
    return [
      geo.x0 + col * (geo.block + geo.gap) + geo.block / 2,
      geo.y0 + row * (geo.block + geo.gap) + geo.block / 2,
    ];
  }
  const white = sample(imageData.data, width, height, center(0, 0)[0], center(0, 0)[1], geo.radius);
  const blackPos = center(1, 8);
  const black = sample(imageData.data, width, height, blackPos[0], blackPos[1], geo.radius);
  if (white === null || black === null || white < black + layoutSpec.min_ref_delta) {
    return { value: null, note: "code unreadable" };
  }
  const threshold = (white + black) / 2;
  const bits = [];
  const places = [];
  for (let col = 1; col <= 8; col += 1) places.push([0, col]);
  for (let col = 0; col <= 7; col += 1) places.push([1, col]);
  for (let i = 0; i < places.length; i += 1) {
    const pos = center(places[i][0], places[i][1]);
    const value = sample(imageData.data, width, height, pos[0], pos[1], geo.radius);
    if (value === null) return { value: null, note: "code unreadable" };
    bits.push(value >= threshold ? 1 : 0);
  }
  let number = 0;
  for (let i = 0; i < bits.length; i += 1) number = (number << 1) | bits[i];
  return { value: number, note: "" };
}

function drawSource(source) {
  const width = source.videoWidth || source.naturalWidth;
  const height = source.videoHeight || source.naturalHeight;
  if (!width || !height) {
    throw new Error("The frame has no pixel size.");
  }
  view.width = width;
  view.height = height;
  const ctx = view.getContext("2d", { willReadFrequently: true });
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(source, 0, 0, width, height);
  return ctx.getImageData(0, 0, width, height);
}

function readMask(maskImg) {
  const width = maskImg.naturalWidth;
  const height = maskImg.naturalHeight;
  const buf = document.createElement("canvas");
  buf.width = width;
  buf.height = height;
  const ctx = buf.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(maskImg, 0, 0);
  const imageData = ctx.getImageData(0, 0, width, height);
  return { code: readCode(imageData, "mask"), width: width, height: height, canvas: buf };
}

function tintMask(maskCanvas) {
  const ctx = view.getContext("2d");
  const buf = document.createElement("canvas");
  buf.width = maskCanvas.width;
  buf.height = maskCanvas.height;
  const bctx = buf.getContext("2d");
  bctx.drawImage(maskCanvas, 0, 0);
  bctx.globalCompositeOperation = "source-in";
  bctx.fillStyle = "#767676";
  bctx.fillRect(0, 0, buf.width, buf.height);
  ctx.save();
  ctx.globalAlpha = 0.4;
  ctx.drawImage(buf, 0, 0, view.width, view.height);
  ctx.restore();
}

function currentClip() {
  return manifest.clips[clipEl.value];
}

function mediaPath(entry) {
  if (entry && typeof entry === "object" && entry.name) return entry.name;
  return entry;
}

function mediaUrl(path) {
  return mediaPath(path) + "?stamp=" + encodeURIComponent(stamp);
}

function waitFor(target, eventName, timeoutMs, sentence) {
  return new Promise(function (resolve, reject) {
    const timer = setTimeout(function () {
      cleanup();
      reject(new Error(sentence));
    }, timeoutMs);
    function onEvent() {
      cleanup();
      resolve();
    }
    function onError() {
      cleanup();
      reject(new Error(sentence));
    }
    function cleanup() {
      clearTimeout(timer);
      target.removeEventListener(eventName, onEvent);
      target.removeEventListener("error", onError);
    }
    target.addEventListener(eventName, onEvent);
    target.addEventListener("error", onError);
  });
}

async function ensureVideo(url) {
  if (video.dataset.src === url && video.readyState >= 2) return;
  const ready = waitFor(video, "loadeddata", 15000, "The video did not load. " + url);
  video.dataset.src = url;
  video.src = url;
  video.load();
  await ready;
}

async function presentFrame(time) {
  // The callback is armed before the seek so the frame this seek presents is the one we read.
  let frameMeta = null;
  let framePromise = Promise.resolve(null);
  if (typeof video.requestVideoFrameCallback === "function") {
    framePromise = new Promise(function (resolve, reject) {
      const timer = setTimeout(function () {
        reject(new Error("requestVideoFrameCallback did not run."));
      }, 4000);
      video.requestVideoFrameCallback(function (_now, meta) {
        clearTimeout(timer);
        resolve(meta);
      });
    });
  }
  const delta = Math.abs((video.currentTime || 0) - time);
  let seekPromise = Promise.resolve();
  if (!(delta < 0.00001 && video.readyState >= 2)) {
    seekPromise = waitFor(video, "seeked", 8000, "The seek did not finish.");
    try {
      video.currentTime = time;
    } catch (err) {
      logError("The seek was rejected.", err);
      throw err;
    }
  }
  await seekPromise;
  try {
    frameMeta = await framePromise;
  } catch (err) {
    logError("The video frame callback did not arrive.", err);
    frameMeta = null;
  }
  return frameMeta;
}

function codeText(result) {
  if (!result || result.note === "code unreadable" || result.value === null) return "code unreadable";
  return String(result.value);
}

function setLive(requested, frameResult, maskResult) {
  liveEl.textContent = "requested " + requested + ", shown " + codeText(frameResult) + ", mask " + codeText(maskResult);
}

async function showFrame(n) {
  const token = ++showToken;
  if (!manifest || !layoutSpec) {
    logError("The page is not ready.");
    return null;
  }
  const clip = currentClip();
  const method = methodEl.value;
  const frameCount = clip.frame_count;
  if (!Number.isInteger(n) || n < 0 || n >= frameCount) {
    logError("Frame " + n + " is outside 0 to " + (frameCount - 1) + ".");
    return null;
  }
  scrubEl.value = String(n);
  jumpEl.value = String(n);
  const started = performance.now();
  const maskUrl = mediaUrl(clip.files.masks_dir + "/" + pad5(n) + ".png");
  const maskPromise = loadImage(maskUrl);
  let frameResult;
  let mediaTimeFrame = null;
  if (method === "C") {
    const image = await loadImage(mediaUrl(clip.files.frames_dir + "/" + pad5(n) + ".jpg"));
    if (token !== showToken) return null;
    const imageData = drawSource(image);
    frameResult = readCode(imageData, "frame");
  } else {
    const proxy = method === "A" ? clip.files.proxy_a : clip.files.proxy_b;
    await ensureVideo(mediaUrl(proxy));
    if (token !== showToken) return null;
    const time = (n + 0.5) * clip.fps_den / clip.fps_num;
    const meta = await presentFrame(time);
    if (token !== showToken) return null;
    const imageData = drawSource(video);
    frameResult = readCode(imageData, "frame");
    if (meta && typeof meta.mediaTime === "number") {
      mediaTimeFrame = Math.round(meta.mediaTime * clip.fps_num / clip.fps_den);
    }
  }
  const ms = Math.round(performance.now() - started);
  const maskImg = await maskPromise;
  if (token !== showToken) return null;
  if (maskImg.naturalWidth !== view.width || maskImg.naturalHeight !== view.height) {
    logError(
      "The mask size does not match the frame.",
      maskImg.naturalWidth + "x" + maskImg.naturalHeight + " vs " + view.width + "x" + view.height
    );
  }
  const maskRead = readMask(maskImg);
  const maskResult = maskRead.code;
  tintMask(maskRead.canvas);
  setLive(n, frameResult, maskResult);
  const pass = frameResult.value === n && maskResult.value === n;
  return {
    requested: n,
    frame_code: frameResult.value,
    mask_code: maskResult.value,
    media_time_frame: method === "C" ? null : mediaTimeFrame,
    ms: ms,
    result: pass ? "PASS" : "FAIL",
    note: frameResult.note || maskResult.note || "",
  };
}

function setBusy(value) {
  busy = value;
  document.getElementById("run20").disabled = value;
  document.getElementById("prev").disabled = value;
  document.getElementById("next").disabled = value;
  document.getElementById("jumpBtn").disabled = value;
  clipEl.disabled = value;
  methodEl.disabled = value;
  seedEl.disabled = value;
  scrubEl.disabled = value;
  jumpEl.disabled = value;
}

function addRow(row) {
  const tr = document.createElement("tr");
  const cells = [
    row.requested,
    row.note && row.frame_code === null ? "code unreadable" : row.frame_code,
    row.note && row.mask_code === null ? "code unreadable" : row.mask_code,
    row.media_time_frame === null ? "" : row.media_time_frame,
    row.ms,
    row.result,
  ];
  for (let i = 0; i < cells.length; i += 1) {
    const td = document.createElement("td");
    td.textContent = String(cells[i]);
    tr.appendChild(td);
  }
  rowsEl.appendChild(tr);
}

function summaryLine(clipId, method, builtRows) {
  const exact = builtRows.filter(function (row) { return row.frame_code === row.requested; }).length;
  const mask = builtRows.filter(function (row) { return row.mask_code === row.requested; }).length;
  const times = builtRows.map(function (row) { return row.ms; });
  const med = times.length ? median(times) : 0;
  const max = times.length ? Math.max.apply(null, times) : 0;
  const fails = builtRows.filter(function (row) { return row.result !== "PASS"; }).map(function (row) {
    return row.requested;
  });
  let text = "Method " + method + " on " + clipId + ": " + exact + " of " + builtRows.length +
    " exact, mask " + mask + " of " + builtRows.length + ", median " + med + " ms, max " + max + " ms";
  if (fails.length) text += ". FAIL at frame " + fails.join(", ");
  return { text: text, exact: exact, mask: mask, median: med, max: max };
}

function publish(builtRows, line) {
  const clip = currentClip();
  const info = deviceInfo();
  const exact = builtRows.filter(function (row) { return row.frame_code === row.requested; }).length;
  const mask = builtRows.filter(function (row) { return row.mask_code === row.requested; }).length;
  const times = builtRows.map(function (row) { return row.ms; });
  const result = builtRows.length === 20 && exact === 20 && mask === 20 ? "PASS" : "FAIL";
  lastResults = {
    spike: "SP10",
    version_stamp: stamp,
    time_et: timeEt(new Date()),
    device: info,
    clip: clipEl.value,
    method: methodEl.value,
    seed: Number(seedEl.value),
    input: {
      width: clip.width,
      height: clip.height,
      fps_num: clip.fps_num,
      fps_den: clip.fps_den,
      frame_count: clip.frame_count,
      rotation_applied: clip.rotation_applied,
      vfr: clip.vfr,
    },
    counts: counts.clips[clipEl.value],
    rows: builtRows,
    summary: {
      exact: exact,
      mask_match: mask,
      median_ms: line.median,
      max_ms: line.max,
      first_frame_ms: times.length ? times[0] : 0,
      result: result,
    },
    summary_line: line.text,
    errors: errors.slice(),
  };
  summaryEl.textContent = line.text;
  resultsEl.textContent = JSON.stringify(lastResults, null, 2);
}

async function run20() {
  if (busy) return;
  const seed = Number(seedEl.value);
  if (!Number.isInteger(seed)) {
    logError("The seed is not a whole number.");
    return;
  }
  const clip = currentClip();
  if (clip.frame_count < 20) {
    logError("This clip has fewer than 20 frames, so a 20-frame run cannot pass.");
    return;
  }
  setBusy(true);
  rowsEl.textContent = "";
  const before = errors.length;
  const frames = pickFrames(20, clip.frame_count, seed);
  const built = [];
  try {
    for (let i = 0; i < frames.length; i += 1) {
      statusEl.textContent = "Running " + (i + 1) + " of 20.";
      const row = await showFrame(frames[i]);
      if (!row) {
        logError("A frame request was interrupted.");
        break;
      }
      if (row.note === "code unreadable") {
        // The live line already says code unreadable. The row counts as FAIL.
      }
      built.push(row);
      addRow(row);
    }
  } catch (err) {
    logError("The 20-frame run stopped.", err);
  }
  const line = summaryLine(clipEl.value, methodEl.value, built);
  publish(built, line);
  if (errors.length > before) {
    summaryEl.textContent = line.text + " Errors were recorded.";
  }
  statusEl.textContent = "Ready.";
  setBusy(false);
}

async function stepTo(n) {
  if (busy) return;
  try {
    await showFrame(n);
  } catch (err) {
    logError("Could not show frame " + n + ".", err);
  }
}

async function init() {
  showDevice();
  window.addEventListener("resize", showDevice);
  try {
    const version = await loadJson("version.json");
    stamp = version.stamp;
    stampEl.textContent = stamp;
    layoutSpec = await loadJson("layout.json");
    manifest = await loadJson("media/manifest.json");
    counts = await loadJson("media/counts.json");
    const clip = currentClip();
    scrubEl.max = String(clip.frame_count - 1);
    await showFrame(0);
    statusEl.textContent = "Ready.";
  } catch (err) {
    statusEl.textContent = "The page did not finish loading.";
    logError("The page did not finish loading.", err);
  }
}

clipEl.addEventListener("change", function () {
  const clip = currentClip();
  scrubEl.max = String(clip.frame_count - 1);
  stepTo(0);
});
methodEl.addEventListener("change", function () { stepTo(Number(scrubEl.value)); });
document.getElementById("run20").addEventListener("click", run20);
document.getElementById("prev").addEventListener("click", function () {
  stepTo(Math.max(0, Number(scrubEl.value) - 1));
});
document.getElementById("next").addEventListener("click", function () {
  const clip = currentClip();
  stepTo(Math.min(clip.frame_count - 1, Number(scrubEl.value) + 1));
});
document.getElementById("jumpBtn").addEventListener("click", function () {
  stepTo(Number(jumpEl.value));
});
scrubEl.addEventListener("input", function () {
  stepTo(Number(scrubEl.value));
});
document.getElementById("copy").addEventListener("click", async function () {
  if (!lastResults) {
    logError("There is no run to copy yet.");
    return;
  }
  const text = JSON.stringify(lastResults, null, 2);
  resultsEl.textContent = text;
  try {
    await navigator.clipboard.writeText(text);
    statusEl.textContent = "Copied the results.";
  } catch (err) {
    logError("Could not copy the results to the clipboard.", err);
  }
});

init();
