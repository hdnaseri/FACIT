import http from "node:http";
import crypto from "node:crypto";
import WebSocket from "ws";
import { generateSecMsGecV2 } from "./drm-v2.mjs";

const PORT = Number(process.env.PORT || 8080);
const EDGE_TTS_OUTPUT_FORMAT = process.env.EDGE_TTS_OUTPUT_FORMAT || "audio-24khz-48kbitrate-mono-mp3";

const BASE_URL = "speech.platform.bing.com/consumer/speech/synthesize/readaloud";
const TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const WSS_URL = process.env.EDGE_TTS_WS_URL_OVERRIDE
  || `wss://${BASE_URL}/edge/v1?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}`;
// Microsoft گاهی (به‌صورت دسته‌ای و وابسته به صدا/زمان) اتصال را بعد از handshake و بدون ارسال صدا می‌بندد.
// راهِ مقابله، تلاش مجدد با فاصله‌ی افزایشی است (همان کاری که edge-tts 7.4.1 می‌کند).
const TTS_MAX_ATTEMPTS = Number(process.env.TTS_MAX_ATTEMPTS || 5);
const TTS_RETRY_BASE_MS = Number(process.env.TTS_RETRY_BASE_MS || 700);
const CHROMIUM_FULL_VERSION = "143.0.3650.75";
const CHROMIUM_MAJOR_VERSION = CHROMIUM_FULL_VERSION.split(".")[0];
const SEC_MS_GEC_VERSION = `2-${CHROMIUM_FULL_VERSION}`;

const HIGH_QUALITY_TTS_VOICES = {
  "da-DK": {
    languageCode: "da-DK",
    name: "da-DK-JeppeNeural",
  },
  "en-US": {
    languageCode: "en-US",
    name: "en-US-EmmaMultilingualNeural",
  },
  "en-GB": {
    languageCode: "en-GB",
    name: "en-GB-SoniaNeural",
  },
};

function generateMuid() {
  return crypto.randomBytes(16).toString("hex").toUpperCase();
}

function connectId() {
  return crypto.randomUUID().replaceAll("-", "");
}

function dateToString() {
  return new Date().toUTCString().replace("GMT", "GMT+0000 (Coordinated Universal Time)");
}

function escapeXml(str) {
  return String(str || "").replace(/[<>&'"]/g, (c) => {
    switch (c) {
      case "<": return "&lt;";
      case ">": return "&gt;";
      case "&": return "&amp;";
      case "'": return "&apos;";
      case '"': return "&quot;";
      default: return c;
    }
  });
}

function mkssml(text, voice, rate = "-8%", pitch = "+0Hz", volume = "+0%") {
  return `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'><voice name='${voice}'><prosody pitch='${pitch}' rate='${rate}' volume='${volume}'>${escapeXml(text)}</prosody></voice></speak>`;
}

function getHeadersAndDataFromText(message) {
  const headerLength = message.indexOf("\r\n\r\n");
  const headers = {};
  if (headerLength === -1) return [headers, Buffer.alloc(0)];
  const headerString = message.subarray(0, headerLength).toString("utf-8");
  if (headerString) {
    const headerLines = headerString.split("\r\n");
    for (const line of headerLines) {
      const [key, value] = line.split(":", 2);
      if (key && value) {
        headers[key] = value.trim();
      }
    }
  }
  return [headers, message.subarray(headerLength + 2)];
}

function getHeadersAndDataFromBinary(message) {
  if (message.length < 2) return [{}, Buffer.alloc(0)];
  const headerLength = message.readUInt16BE(0);
  const headers = {};
  if (headerLength + 2 > message.length) return [headers, Buffer.alloc(0)];
  const headerString = message.subarray(2, headerLength + 2).toString("utf-8");
  if (headerString) {
    const headerLines = headerString.split("\r\n");
    for (const line of headerLines) {
      const [key, value] = line.split(":", 2);
      if (key && value) {
        headers[key] = value.trim();
      }
    }
  }
  return [headers, message.subarray(headerLength + 2)];
}

// (اختیاری) اگر چند تلاشِ اول با صدای اصلی «بدون صدا بسته شد»، تلاش‌های آخر با یک صدای جایگزین انجام می‌شود.
// صدای واقعی استفاده‌شده در هدر X-TTS-Voice برمی‌گردد.
// پیش‌فرض: خاموش (صدای همه‌ی واژه‌ها ثابت می‌ماند). فقط با TTS_VOICE_FALLBACK=1 روشن می‌شود.
const TTS_VOICE_FALLBACK_ENABLED = process.env.TTS_VOICE_FALLBACK === "1";
const TTS_PRIMARY_ATTEMPTS = Number(process.env.TTS_PRIMARY_ATTEMPTS || 3);
const FALLBACK_VOICES = {
  "da-DK-JeppeNeural": ["da-DK-ChristelNeural"],
  "en-US-EmmaMultilingualNeural": ["en-US-AriaNeural"],
  "en-GB-SoniaNeural": ["en-GB-RyanNeural"],
};

let drmClockSkewSec = 0;

function synthesizeOnce(text, voice, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const secMsGec = generateSecMsGecV2((Date.now() / 1000) + drmClockSkewSec);
    const connectionId = connectId();
    const url = `${WSS_URL}&Sec-MS-GEC=${secMsGec}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}&ConnectionId=${connectionId}`;

    const headers = {
      "User-Agent": `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROMIUM_MAJOR_VERSION}.0.0.0 Safari/537.36 Edg/${CHROMIUM_MAJOR_VERSION}.0.0.0`,
      "Accept-Encoding": "gzip, deflate, br, zstd",
      "Accept-Language": "en-US,en;q=0.9",
      "Pragma": "no-cache",
      "Cache-Control": "no-cache",
      "Origin": "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
      "Cookie": `muid=${generateMuid()};`
    };

    let ws = null;
    let isDone = false;
    const audioChunks = [];
    const seenPaths = [];

    const fail = (message, retryable) => {
      const err = new Error(message);
      err.retryable = retryable;
      return err;
    };

    const timer = setTimeout(() => {
      cleanup(true);
      reject(fail("TTS_TIMEOUT", true));
    }, timeoutMs);

    function cleanup(forceTerminate = false) {
      if (isDone) return;
      isDone = true;
      clearTimeout(timer);
      if (ws) {
        try {
          if (forceTerminate && typeof ws.terminate === "function") ws.terminate();
          else if (ws.readyState === WebSocket.OPEN) ws.close();
          else if (typeof ws.terminate === "function") ws.terminate();
        } catch (e) {}
      }
    }

    try {
      ws = new WebSocket(url, { headers });
    } catch (e) {
      cleanup(true);
      e.retryable = true;
      reject(e);
      return;
    }

    ws.on("open", () => {
      if (isDone || !ws || ws.readyState !== WebSocket.OPEN) return;
      try {
        const timestamp = dateToString();
        const configMessage = `X-Timestamp:${timestamp}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"${EDGE_TTS_OUTPUT_FORMAT}"}}}}\r\n`;
        ws.send(configMessage);

        const ssml = mkssml(text, voice);
        const ssmlMessage = `X-RequestId:${connectionId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${timestamp}Z\r\nPath:ssml\r\n\r\n${ssml}`;
        ws.send(ssmlMessage);
      } catch (err) {
        cleanup(true);
        err.retryable = true;
        reject(err);
      }
    });

    ws.on("message", (message, isBinary) => {
      if (isBinary) {
        if (message.length >= 2) {
          const [h, data] = getHeadersAndDataFromBinary(message);
          if (h["Path"] === "audio" && data && data.length > 0) {
            audioChunks.push(data);
          }
        }
      } else {
        const [h] = getHeadersAndDataFromText(message);
        if (h["Path"]) seenPaths.push(h["Path"]);
        if (h["Path"] === "turn.end") {
          cleanup();
          const buffer = Buffer.concat(audioChunks);
          if (buffer.length > 0) {
            resolve(buffer);
          } else {
            // سرور عادی تمام کرد ولی صدایی نداشت (مثلاً متنی که صدا نمی‌تواند بخواند): تلاش مجدد بی‌فایده است
            reject(fail("TTS_EMPTY_AUDIO", false));
          }
        }
      }
    });

    ws.on("unexpected-response", (req, res) => {
      try {
        const serverDate = res?.headers?.date;
        if (serverDate) {
          const parsedMs = Date.parse(serverDate);
          if (Number.isFinite(parsedMs)) {
            drmClockSkewSec = (parsedMs - Date.now()) / 1000;
          }
        }
        if (res && typeof res.resume === "function") res.resume();
      } catch (e) {}
      cleanup(true);
      const code = res.statusCode;
      reject(fail(`TTS_UNEXPECTED_RESPONSE_${code}`, code === 403 || code === 429 || code >= 500));
    });

    ws.on("error", (err) => {
      cleanup(true);
      err.retryable = true;
      reject(err);
    });

    ws.on("close", (code) => {
      if (!isDone) {
        cleanup();
        const buffer = Buffer.concat(audioChunks);
        if (buffer.length > 0) {
          // صدا ناقص رسیده (سرور وسط کار قطع کرده)؛ خروجی ناقص را به مرورگر نمی‌دهیم
          reject(fail(`TTS_INCOMPLETE_AUDIO code=${code}`, true));
        } else {
          // handshake موفق بود ولی سرور بدون هیچ صدایی بست (قطع‌های گذرای Microsoft)
          reject(fail(`TTS_CLOSED_WITHOUT_AUDIO code=${code} seen=${seenPaths.join(",") || "none"}`, true));
        }
      }
    });
  });
}

// 🚦 محدودکننده‌ی هم‌زمانی: درخواست‌های هم‌زمانِ زیاد به Microsoft باعث قطع‌شدن‌های «بدون صدا» می‌شود.
// حداکثر TTS_CONCURRENCY درخواست هم‌زمان (پیش‌فرض ۲) با فاصله‌ی حداقلیِ TTS_MIN_GAP_MS (پیش‌فرض ۲۵۰ میلی‌ثانیه)؛ بقیه در صف می‌مانند.
const TTS_CONCURRENCY = Math.max(1, Number(process.env.TTS_CONCURRENCY || 2));
const TTS_MIN_GAP_MS = Number(process.env.TTS_MIN_GAP_MS || 250);
const TTS_MAX_QUEUE = Math.max(8, Number(process.env.TTS_MAX_QUEUE || 64));
const MAX_JSON_BODY_BYTES = 16 * 1024;
let ttsActive = 0;
let ttsLastStartAt = 0;
const ttsWaiters = [];
function acquireTtsSlot(res = null) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const waiter = {
      start() {
        if (settled) return;
        settled = true;
        if (res && onAbort) res.off("close", onAbort);
        const wait = Math.max(0, ttsLastStartAt + TTS_MIN_GAP_MS - Date.now());
        ttsActive++;
        ttsLastStartAt = Date.now() + wait;
        setTimeout(resolve, wait);
      },
    };
    const onAbort = () => {
      if (settled || (res && res.writableEnded)) return;
      settled = true;
      const idx = ttsWaiters.indexOf(waiter);
      if (idx !== -1) ttsWaiters.splice(idx, 1);
      const err = new Error("CLIENT_DISCONNECTED");
      err.statusCode = 499;
      reject(err);
    };
    if (ttsActive < TTS_CONCURRENCY) {
      waiter.start();
      return;
    }
    if (ttsWaiters.length >= TTS_MAX_QUEUE) {
      const err = new Error("TTS_QUEUE_FULL");
      err.statusCode = 503;
      reject(err);
      return;
    }
    if (res) res.once("close", onAbort);
    ttsWaiters.push(waiter);
  });
}
function releaseTtsSlot() {
  ttsActive = Math.max(0, ttsActive - 1);
  const next = ttsWaiters.shift();
  if (next) next.start();
}

async function synthesizeWithRetry(speakText, voiceName, attempts = TTS_MAX_ATTEMPTS, res = null) {
  await acquireTtsSlot(res);
  try {
    return await synthesizeWithRetryInner(speakText, voiceName, attempts);
  } finally {
    releaseTtsSlot();
  }
}

async function synthesizeWithRetryInner(speakText, voiceName, attempts = TTS_MAX_ATTEMPTS) {
  let lastError = null;
  const fallbacks = TTS_VOICE_FALLBACK_ENABLED ? (FALLBACK_VOICES[voiceName] || []) : [];
  for (let i = 0; i < attempts; i++) {
    const useFallback = fallbacks.length > 0 && i >= TTS_PRIMARY_ATTEMPTS;
    const voice = useFallback ? fallbacks[(i - TTS_PRIMARY_ATTEMPTS) % fallbacks.length] : voiceName;
    try {
      const buffer = await synthesizeOnce(speakText, voice);
      if (useFallback) console.warn(`Edge TTS: succeeded with fallback voice ${voice} (attempt ${i + 1}/${attempts})`);
      console.log(`✅ "${String(speakText).slice(0, 60)}" ${buffer.length}B${i > 0 ? ` (بعد از ${i} تلاش ناموفق)` : ""}`);
      return { buffer, voice, usedFallback: useFallback };
    } catch (error) {
      lastError = error;
      // تلاش‌های میانی ساکت‌اند؛ فقط نتیجه‌ی نهایی لاگ می‌شود (برای دیدن ریز تلاش‌ها: TTS_LOG_ATTEMPTS=1)
      if (process.env.TTS_LOG_ATTEMPTS === "1") console.warn(`  تلاش ${i + 1}/${attempts} ناموفق "${String(speakText).slice(0, 60)}": ${error?.message || error}`);
      if (error && error.retryable === false) break;
      if (i < attempts - 1) {
        const delay = TTS_RETRY_BASE_MS * Math.pow(2, i) + Math.floor(Math.random() * 250);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }
  throw lastError;
}

function applyCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS, GET, HEAD");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader(
    "Access-Control-Expose-Headers",
    "X-TTS-Provider, X-TTS-Voice, X-TTS-Language, X-TTS-Text-Rev, X-TTS-Fallback",
  );
}

function sendJson(res, statusCode, payload) {
  applyCors(res);
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function normalizeHighQualityVoice(languageCode) {
  const normalized = String(languageCode || "").trim();
  if (HIGH_QUALITY_TTS_VOICES[normalized]) {
    return HIGH_QUALITY_TTS_VOICES[normalized];
  }
  if (normalized.startsWith("da")) return HIGH_QUALITY_TTS_VOICES["da-DK"];
  if (normalized.startsWith("en-GB")) return HIGH_QUALITY_TTS_VOICES["en-GB"];
  return HIGH_QUALITY_TTS_VOICES["en-US"];
}

function cleanSpeakText(text, languageCode) {
  let out = String(text || "").trim().replace(/\s+/g, " ");
  if (!out) return "";

  if (languageCode === "da-DK" || languageCode.startsWith("da")) {
    // فقط نشانه‌ی مصدر («at») حذف می‌شود؛ آرتیکل اسم‌ها («en» / «et») باید در تلفظ بماند.
    out = out.replace(/^at\s+/i, "").trim();
  } else if (
    languageCode === "en-US" ||
    languageCode === "en-GB" ||
    languageCode.startsWith("en")
  ) {
    out = out.replace(/^(to|a|an|the)\s+/i, "").trim();
  }

  return out;
}

async function readJsonBody(req) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      const err = new Error("BODY_TOO_LARGE");
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const rawBody = Buffer.concat(chunks).toString("utf8");
  if (!rawBody) return {};
  try {
    return JSON.parse(rawBody);
  } catch (error) {
    throw new Error("INVALID_JSON");
  }
}

async function handleGeneratePronunciationAudio(req, res, queryParams = {}) {
  let body = {};
  if (req.method === "POST") {
    try {
      body = await readJsonBody(req);
    } catch (error) {
      if (error && error.statusCode === 413) {
        sendJson(res, 413, { error: true, message: "Request body too large" });
        return;
      }
      sendJson(res, 400, { error: true, message: "Invalid JSON body" });
      return;
    }
  } else {
    body = queryParams;
  }

  const rawTerm = String(body.term || "").trim();
  const voiceConfig = normalizeHighQualityVoice(body.languageCode);
  const speakText = cleanSpeakText(rawTerm, voiceConfig.languageCode);

  if (!speakText) {
    sendJson(res, 400, { error: true, message: "Invalid term" });
    return;
  }

  if (speakText.length > 80) {
    sendJson(res, 400, {
      error: true,
      message: "Term is too long for pronunciation audio",
    });
    return;
  }

  try {
    const result = await synthesizeWithRetry(speakText, voiceConfig.name, TTS_MAX_ATTEMPTS, res);
    // Note: in Node 18+, `req.destroyed` becomes true immediately after the POST body stream finishes.
    // Check `res.writableEnded || res.destroyed` instead so valid POST responses are never dropped.
    if (res.writableEnded || res.destroyed) return;
    applyCors(res);
    res.writeHead(200, {
      "Content-Type": "audio/mpeg",
      "Cache-Control": "no-store",
      "X-TTS-Provider": "edge-tts",
      "X-TTS-Voice": result.voice,
      "X-TTS-Language": voiceConfig.languageCode,
      "X-TTS-Text-Rev": "2", // en/et در متن خوانده‌شده حفظ می‌شود
      "X-TTS-Fallback": result.usedFallback ? "1" : "0",
    });
    res.end(result.buffer);
  } catch (error) {
    if (error && error.statusCode === 499) return;
    const status = (error && error.statusCode) || 500;
    console.error(`❌ "${speakText}" بعد از ${TTS_MAX_ATTEMPTS} تلاش ساخته نشد: ${String((error && error.message) || error).slice(0, 120)}`);
    if (!res.headersSent) {
      sendJson(res, status, {
        error: true,
        message: status === 503 ? "TTS queue busy, please retry" : "Failed to generate pronunciation audio",
        detail: String((error && error.message) || error).slice(0, 300),
      });
    }
  }
}

const server = http.createServer(async (req, res) => {
  try {
    let url;
    try {
      url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    } catch {
      sendJson(res, 400, { error: true, message: "Invalid request URL or Host header" });
      return;
    }

    if (req.method === "OPTIONS") {
      applyCors(res);
      res.writeHead(204);
      res.end();
      return;
    }

    if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/health") {
      sendJson(res, 200, { ok: true, service: "facit-edge-tts-proxy", version: "2026-12-12-queue2" });
      return;
    }

    if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/selftest") {
      const startedAt = Date.now();
      const qVoice = String(url.searchParams.get("voice") || "").trim();
      const voiceName = /^[a-z]{2,3}-[A-Z]{2}-[A-Za-z]+Neural$/.test(qVoice)
        ? qVoice
        : HIGH_QUALITY_TTS_VOICES["da-DK"].name;
      const qText = String(url.searchParams.get("text") || "hej").trim().slice(0, 40) || "hej";
      try {
        const r = await synthesizeWithRetry(qText, voiceName, TTS_MAX_ATTEMPTS, res);
        sendJson(res, 200, { ok: true, voice: r.voice, usedFallback: r.usedFallback, bytes: r.buffer.length, ms: Date.now() - startedAt });
      } catch (error) {
        if (!res.headersSent) {
          sendJson(res, (error && error.statusCode) || 502, {
            ok: false,
            voice: voiceName,
            ms: Date.now() - startedAt,
            detail: String((error && error.message) || error).slice(0, 300),
          });
        }
      }
      return;
    }

    if (url.pathname === "/generatePronunciationAudio") {
      const queryParams = Object.fromEntries(url.searchParams.entries());
      await handleGeneratePronunciationAudio(req, res, queryParams);
      return;
    }

    sendJson(res, 404, { error: true, message: "Not found" });
  } catch (error) {
    console.error("Unhandled request error:", error);
    if (!res.headersSent) {
      sendJson(res, 500, { error: true, message: "Internal server error" });
    }
  }
});

server.listen(PORT, () => {
  console.log(`FACIT Edge TTS proxy listening on port ${PORT}`);
});
