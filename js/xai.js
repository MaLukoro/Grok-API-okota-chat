/** xAI Chat / Models / TTS。同一オリジンの /v1 プロキシを優先。 */

import { FALLBACK_MODELS } from "./settings.js";

function hostHasLocalProxy() {
  const h = location.hostname || "";
  if (h === "localhost" || h === "127.0.0.1") return true;
  if (h.endsWith(".pages.dev") || h.endsWith(".workers.dev")) return true;
  // preview.py を LAN の iPhone から叩くとき
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) return true;
  return false;
}

export function resolveApiBase(settings) {
  const custom = (settings.proxyBase || "").trim().replace(/\/+$/, "");
  if (custom) return custom;
  // GitHub Pages は /v1 プロキシが無い。origin/v1 に飛ばすと 404 になる
  if (hostHasLocalProxy()) return `${location.origin}/v1`;
  return "https://api.x.ai/v1";
}

export function sanitizeApiKey(raw) {
  return String(raw || "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, "")
    .trim();
}

export function authHeaders(settings, extra = {}) {
  const key = sanitizeApiKey(settings.apiKey);
  if (!key) throw new Error("xAI APIキーが未設定だよ。右の設定から入れてくれ。");
  return {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
    ...extra,
  };
}

async function readError(res) {
  let detail = `${res.status} ${res.statusText}`;
  try {
    const j = await res.json();
    detail = j.error?.message || j.error || j.detail || JSON.stringify(j);
  } catch {
    try {
      detail = await res.text();
    } catch {
      /* ignore */
    }
  }
  return typeof detail === "string" ? detail : JSON.stringify(detail);
}

export async function listModels(settings, { allowFallback = true } = {}) {
  try {
    const res = await fetch(`${resolveApiBase(settings)}/models`, {
      headers: authHeaders(settings),
    });
    if (!res.ok) throw new Error(await readError(res));
    const data = await res.json();
    const items = Array.isArray(data.data) ? data.data : Array.isArray(data) ? data : [];
    const grok = items
      .map((m) => (typeof m === "string" ? m : m.id))
      .filter((id) => typeof id === "string" && id.startsWith("grok-") && !id.includes("imagine") && !id.includes("tts") && !id.includes("voice"));
    grok.sort();
    if (!grok.length) return FALLBACK_MODELS;
    const known = new Map(FALLBACK_MODELS.map((m) => [m.id, m]));
    return grok.map((id) => known.get(id) || { id, label: id, hint: "" });
  } catch (e) {
    if (!allowFallback) throw e;
    console.warn("models fallback", e);
    return FALLBACK_MODELS;
  }
}

function extractDelta(json) {
  const delta = json.choices?.[0]?.delta || {};
  const hasDelta = delta.content || delta.reasoning_content || delta.reasoning;
  if (hasDelta) {
    return {
      content: delta.content || "",
      reasoning: delta.reasoning_content || delta.reasoning || "",
    };
  }
  const msg = json.choices?.[0]?.message || {};
  return {
    content: msg.content || "",
    reasoning: msg.reasoning_content || msg.reasoning || "",
  };
}

export async function chatCompletionsStream(settings, body, { signal, onDelta } = {}) {
  const url = `${resolveApiBase(settings)}/chat/completions`;
  const payload = {
    model: body.model,
    messages: body.messages,
    temperature: body.temperature ?? 0.8,
    top_p: body.topP ?? 0.95,
    max_tokens: body.maxTokens ?? 4096,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (body.webSearch) {
    payload.tools = [{ type: "web_search" }];
  }

  const res = await fetch(url, {
    method: "POST",
    headers: authHeaders(settings),
    body: JSON.stringify(payload),
    signal,
  });
  if (!res.ok) throw new Error(await readError(res));
  if (!res.body) throw new Error("ストリームが開けなかった");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let full = "";
  let fullReason = "";
  let usage = null;
  let resolvedModel = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split(/\r?\n/);
    buffer = parts.pop() || "";
    for (const line of parts) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("data:")) continue;
      const data = trimmed.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      let json;
      try {
        json = JSON.parse(data);
      } catch {
        continue;
      }
      if (json.error) {
        throw new Error(typeof json.error === "string" ? json.error : json.error.message || JSON.stringify(json.error));
      }
      if (json.usage) usage = json.usage;
      if (json.model && !resolvedModel) resolvedModel = json.model;
      if (!json.choices) continue;
      const { content, reasoning } = extractDelta(json);
      if (reasoning) fullReason += reasoning;
      if (content && content !== reasoning) {
        if (!full && fullReason && content.startsWith(fullReason)) full += content.slice(fullReason.length);
        else if (!full && fullReason && fullReason.endsWith(content)) {
          /* 思考のやり直し。本文には足さない */
        } else full += content;
      }
      if ((content || reasoning) && onDelta) onDelta(full, fullReason);
    }
  }

  return {
    content: full,
    reasoning: fullReason,
    usage,
    model: resolvedModel || body.model,
  };
}

/** 画像つき配列を Responses の input_image にする。JSON 文字列にすると base64 が文字トークンになる。 */
function toResponsesInputContent(content) {
  if (typeof content === "string" || content == null) return content ?? "";
  if (!Array.isArray(content)) return String(content);
  const parts = [];
  for (const p of content) {
    if (!p || typeof p !== "object") continue;
    const rawUrl = p.image_url?.url || (p.type === "image_url" && p.url);
    const url = typeof rawUrl === "string" ? rawUrl : typeof p.image_url === "string" ? p.image_url : "";
    if (url) {
      parts.push({
        type: "input_image",
        image_url: url,
        detail: p.image_url?.detail || p.detail || "high",
      });
      continue;
    }
    if (typeof p.text === "string" && p.text) parts.push({ type: "input_text", text: p.text });
  }
  return parts.length ? parts : "";
}

/** Web検索トグル時。Responses API。失敗したら呼び出し側で completions に落とす。 */
export async function responsesStream(settings, body, { signal, onDelta } = {}) {
  const url = `${resolveApiBase(settings)}/responses`;
  const input = (body.messages || [])
    .filter((m) => m.role !== "system")
    .map((m) => ({
      role: m.role === "assistant" ? "assistant" : "user",
      content: toResponsesInputContent(m.content),
    }));
  const sys = (body.messages || []).filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
  const payload = {
    model: body.model,
    input,
    temperature: body.temperature ?? 0.8,
    stream: true,
    tools: [{ type: "web_search" }],
  };
  if (sys) payload.instructions = sys;

  const res = await fetch(url, {
    method: "POST",
    headers: authHeaders(settings),
    body: JSON.stringify(payload),
    signal,
  });
  if (!res.ok) throw new Error(await readError(res));

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let full = "";
  let fullReason = "";
  let usage = null;
  let resolvedModel = null;
  let finished = false;

  try {
  while (!finished) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split(/\r?\n/);
    buffer = parts.pop() || "";
    for (const line of parts) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const data = trimmed.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      let json;
      try {
        json = JSON.parse(data);
      } catch {
        continue;
      }
      const isReason = typeof json.type === "string" && json.type.includes("reasoning");
      if (isReason && typeof json.delta === "string") {
        fullReason += json.delta;
        if (onDelta) onDelta(full, fullReason);
      } else if (json.type === "response.output_text.delta" && json.delta) {
        full += json.delta;
        if (onDelta) onDelta(full, fullReason);
      } else if (json.type === "response.output_item.delta" && json.delta?.text && !isReason) {
        full += json.delta.text;
        if (onDelta) onDelta(full, fullReason);
      } else if (typeof json.delta === "string" && json.type?.includes("text") && !isReason) {
        full += json.delta;
        if (onDelta) onDelta(full, fullReason);
      }
      if (json.response?.usage) usage = json.response.usage;
      if (json.usage) usage = json.usage;
      if (json.response?.model) resolvedModel = json.response.model;
      if (json.type === "response.completed") {
        if (!full || !fullReason) {
          for (const item of json.response?.output || []) {
            const itemReason = typeof item.type === "string" && item.type.includes("reasoning");
            for (const c of item.content || item.summary || []) {
              const text = typeof c.text === "string" ? c.text : typeof c === "string" ? c : "";
              if (!text) continue;
              const partReason = itemReason || (typeof c.type === "string" && c.type.includes("reasoning"));
              if (partReason) {
                if (!fullReason) fullReason += text;
              } else if (!full) full += text;
            }
          }
        }
        finished = true;
        break;
      }
      if (json.type === "response.failed" || json.type === "error") {
        const msg = json.response?.error?.message || json.error?.message || json.message || "検索つき応答が失敗した";
        throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
      }
    }
  }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* already closed */
    }
  }
  return { content: full, reasoning: fullReason, usage, model: resolvedModel || body.model };
}

export async function chatStream(settings, body, opts) {
  if (body.webSearch) {
    try {
      return await responsesStream(settings, body, opts);
    } catch (e) {
      console.warn("responses web_search failed, fallback completions", e);
    }
  }
  return chatCompletionsStream(settings, body, opts);
}

/** 圧縮用。ストリームしない。失敗したら投げて、呼び出し側はリトライしない。 */
export async function chatComplete(settings, body, { signal } = {}) {
  const url = `${resolveApiBase(settings)}/chat/completions`;
  const payload = {
    model: body.model,
    messages: body.messages,
    temperature: body.temperature ?? 0.2,
    top_p: body.topP ?? 0.95,
    max_tokens: body.maxTokens ?? 2048,
    stream: false,
  };
  const res = await fetch(url, {
    method: "POST",
    headers: authHeaders(settings),
    body: JSON.stringify(payload),
    signal,
  });
  if (!res.ok) throw new Error(await readError(res));
  const json = await res.json();
  const content = json.choices?.[0]?.message?.content || "";
  return {
    content: typeof content === "string" ? content : "",
    model: json.model || body.model,
    usage: json.usage || null,
  };
}

export async function ttsSpeak(settings, { text, voiceId, language }) {
  const url = `${resolveApiBase(settings)}/tts`;
  const res = await fetch(url, {
    method: "POST",
    headers: authHeaders(settings),
    body: JSON.stringify({
      text,
      voice_id: voiceId || "rex",
      language: language || "ja",
    }),
  });
  if (!res.ok) throw new Error(await readError(res));
  return res.blob();
}

/** Management API。チャット用キーでは残高は取れない。 */
const MGMT_DIRECT = "https://management-api.x.ai";

export function resolveMgmtBase(settings) {
  const custom = (settings.proxyBase || "").trim().replace(/\/+$/, "");
  if (custom) {
    if (custom.endsWith("/v1")) return `${custom.slice(0, -3)}/mgmt`;
    return `${custom}/mgmt`;
  }
  if (hostHasLocalProxy()) return `${location.origin}/mgmt`;
  return MGMT_DIRECT;
}

function mgmtAuthHeaders(settings) {
  const key = sanitizeApiKey(settings.mgmtKey);
  if (!key) {
    throw new Error("Management Key が未設定だよ。チャット用キーとは別物。⚙ のクレジット欄に入れてくれ。");
  }
  return {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
  };
}

async function mgmtFetchJson(settings, path, { method = "GET", body = null } = {}) {
  const url = `${resolveMgmtBase(settings)}${path.startsWith("/") ? path : `/${path}`}`;
  let res;
  try {
    const init = { method, headers: mgmtAuthHeaders(settings) };
    if (body != null) init.body = JSON.stringify(body);
    res = await fetch(url, init);
  } catch (e) {
    if (resolveMgmtBase(settings) === MGMT_DIRECT) {
      throw new Error(
        "残高サーバーがブラウザ直を拒否してる。チャットはそのままでいい。残量を出したいときだけ、⚙ のプロキシURLに中継（Cloudflare Worker）が要る。やり方は設定の「残高が弾かれたとき」か、兄貴に聞け。"
      );
    }
    throw new Error(`残高の取得に失敗: ${e.message || e}`);
  }
  if (!res.ok) {
    const detail = await readError(res);
    if (res.status === 401) throw new Error("Management Key が違うか期限切れ。console.x.ai の Management Keys を見てくれ。");
    if (res.status === 403) throw new Error("この Management Key に Billing を読む権限がない。キーの ACL を確認してくれ。");
    if (res.status === 404) throw new Error(`Team ID が見つからない: ${detail}`);
    throw new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
  }
  return res.json();
}

function centsToNumber(v) {
  if (v == null) return null;
  if (typeof v === "object" && v.val != null) v = v.val;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function usdAbsFromCents(cents) {
  const n = centsToNumber(cents);
  if (n == null) return null;
  return Math.abs(n) / 100;
}

export function formatUsd(n) {
  if (n == null || !Number.isFinite(Number(n))) return "—";
  return Number(n).toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** クレジット計算のビルド印。ステータスに出してキャッシュ残りを見抜く。 */
export const CREDIT_CALC_BUILD = 30;

function pad2(n) {
  return String(n).padStart(2, "0");
}

function nearlyUsd(a, b, eps = 0.05) {
  return a != null && b != null && Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < eps;
}

function formatUsageTimestamp(d) {
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}

function sumUsageUsd(payload) {
  let sum = 0;
  for (const series of payload?.timeSeries || []) {
    for (const dp of series.dataPoints || []) {
      for (const v of dp.values || []) {
        const n = Number(v);
        if (Number.isFinite(n)) sum += n;
      }
    }
  }
  return sum;
}

function changeTimeMs(ch) {
  const raw = ch?.createTime || ch?.createTs || "";
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : 0;
}

function startOfUtcMonthMs(d = new Date()) {
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1, 0, 0, 0, 0);
}

function isoDayFromMs(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

/**
 * 月次締めの SPEND と同刻・同額の PURCHASE は「振替」で、まろが買った分じゃない。
 * 実測: 2025-09-01T17:42:07 に SPEND +2500 と PURCHASE -2500 が同時。
 */
function isPhantomRolloverPurchase(ch, spendByTime) {
  const origin = String(ch?.changeOrigin || "");
  if (origin !== "PURCHASE" && origin !== "AUTO_PURCHASE") return false;
  const t = ch?.createTime || ch?.createTs || "";
  if (!t || !spendByTime.has(t)) return false;
  const purchaseUsd = usdAbsFromCents(ch.amount);
  const spendUsd = spendByTime.get(t);
  if (purchaseUsd == null || spendUsd == null) return false;
  return Math.abs(purchaseUsd - spendUsd) < 0.011;
}

/**
 * 台帳の読み方。
 * - pool: 月次締めが「元の入金額」をそのまま振替。台帳 ≒ 入金合計。残 = 台帳 − 初回入金以降の usage。
 * - posted: 月次締めが「その時点の残」を振替、または SPEND で使用済みを台帳から落としている。
 *   残 = 台帳 − 直近締め（なければ UTC 今月頭）以降の usage。
 * v29 は常に「直近の本物入金 − それ以降の全 usage」だったので、月が変わって台帳が残額に
 * 書き換わったあと、古い使用を二重に引いてコンソールより低く出た。
 */
export function analyzeCreditLedger(balance) {
  const changes = Array.isArray(balance?.changes) ? balance.changes : [];
  const ledgerUsd = usdAbsFromCents(balance?.total);
  const spendByTime = new Map();
  for (const ch of changes) {
    if (String(ch?.changeOrigin || "") !== "SPEND") continue;
    const t = ch.createTime || ch.createTs;
    if (!t) continue;
    const usd = usdAbsFromCents(ch.amount);
    if (usd != null) spendByTime.set(t, usd);
  }

  const realCredits = [];
  const spends = [];
  for (const ch of changes) {
    const origin = String(ch?.changeOrigin || "");
    const usd = usdAbsFromCents(ch.amount);
    const ms = changeTimeMs(ch);
    if (usd == null || usd < 0.0001 || !ms) continue;
    const createTime = ch.createTime || ch.createTs;

    if (origin === "SPEND") {
      spends.push({ ms, usd, createTime, origin, kind: "spend" });
      continue;
    }
    if (origin === "PURCHASE" || origin === "AUTO_PURCHASE") {
      if (isPhantomRolloverPurchase(ch, spendByTime)) continue;
      realCredits.push({ ms, usd, createTime, origin, kind: "purchase" });
    } else if (origin === "REFUND") {
      realCredits.push({ ms, usd, createTime, origin, kind: "refund" });
    } else if (origin === "MANUAL") {
      const raw = centsToNumber(ch.amount);
      if (raw == null || raw >= 0) continue;
      realCredits.push({ ms, usd, createTime, origin, kind: "manual" });
    }
  }
  realCredits.sort((a, b) => a.ms - b.ms);
  spends.sort((a, b) => a.ms - b.ms);

  const sumPurchased = realCredits.reduce((s, c) => s + c.usd, 0);
  const firstCredit = realCredits[0] || null;
  const lastCredit = realCredits[realCredits.length - 1] || null;
  const lastSpend = spends[spends.length - 1] || null;

  const poolRestate =
    lastSpend &&
    (nearlyUsd(lastSpend.usd, lastCredit?.usd) || nearlyUsd(lastSpend.usd, sumPurchased));
  const ledgerMatchesPool = nearlyUsd(ledgerUsd, sumPurchased) || nearlyUsd(ledgerUsd, lastCredit?.usd);
  const mode = ledgerMatchesPool && (!lastSpend || poolRestate) ? "pool" : "posted";

  let anchor = null;
  if (mode === "posted") {
    if (lastSpend) {
      anchor = { ...lastSpend, mode };
    } else {
      const ms = startOfUtcMonthMs();
      anchor = {
        ms,
        usd: ledgerUsd,
        kind: "month",
        origin: "MONTH",
        createTime: `${isoDayFromMs(ms)}T00:00:00Z`,
        mode,
      };
    }
  } else if (firstCredit) {
    anchor = { ...firstCredit, mode };
  } else if (lastSpend) {
    anchor = { ...lastSpend, mode: "posted" };
  }

  return {
    ledgerUsd,
    realCredits,
    spends,
    sumPurchased,
    firstCredit,
    lastCredit,
    lastSpend,
    mode: anchor?.mode || mode,
    anchor,
  };
}

/**
 * usage 窓の始点。pool なら初回の本物入金、posted なら直近締め。
 */
export function findCreditAnchor(balance) {
  return analyzeCreditLedger(balance).anchor;
}

function usageWindowFromAnchor(anchor, balance) {
  const start = new Date(anchor.ms);
  // 入金日は 00:00 UTC から。締め時刻そのものからだと、締め前の同日消費が窓に残る。
  // posted の締めは「この瞬間までの使用は台帳に乗った」ので、締め時刻を始点にする。
  if (anchor.kind !== "spend" && anchor.kind !== "month") {
    start.setUTCHours(0, 0, 0, 0);
  }

  let endMs = Date.now() + 86400000;
  for (const ch of balance?.changes || []) {
    const ms = changeTimeMs(ch);
    if (ms > endMs) endMs = ms + 86400000;
  }
  const end = new Date(endMs);
  if (end.getTime() - start.getTime() < 86400000) {
    end.setUTCDate(end.getUTCDate() + 2);
  }

  return {
    startTime: formatUsageTimestamp(start),
    endTime: formatUsageTimestamp(end),
    timezone: "Etc/GMT",
  };
}

/**
 * ライブ残 = 台帳 − まだ台帳に乗っていない usage。
 * 窓の始点は analyzeCreditLedger のアンカー。
 */
export function parseCreditSnapshot(balance, invoice, usageSinceAnchorUsd = null, anchor = null) {
  const analysis = analyzeCreditLedger(balance);
  const ledgerUsd =
    analysis.ledgerUsd ?? usdAbsFromCents(invoice?.coreInvoice?.prepaidCredits);
  const invoiceUsed = usdAbsFromCents(invoice?.coreInvoice?.prepaidCreditsUsed) ?? 0;
  const resolvedAnchor = anchor || analysis.anchor;
  const creditMode = resolvedAnchor?.mode || analysis.mode;

  let usedUsd = 0;
  let usedSource = "none";
  let remainingUsd = null;

  if (invoiceUsed > 0.0001 && ledgerUsd != null) {
    usedUsd = invoiceUsed;
    usedSource = "invoice";
    remainingUsd = Math.max(0, (usdAbsFromCents(invoice?.coreInvoice?.prepaidCredits) ?? ledgerUsd) - invoiceUsed);
  } else if (resolvedAnchor && usageSinceAnchorUsd != null && Number.isFinite(usageSinceAnchorUsd) && ledgerUsd != null) {
    usedUsd = Math.max(0, usageSinceAnchorUsd);
    usedSource = "usage";
    remainingUsd = Math.max(0, ledgerUsd - usedUsd);
  } else if (resolvedAnchor && usageSinceAnchorUsd != null && Number.isFinite(usageSinceAnchorUsd) && resolvedAnchor.usd != null) {
    usedUsd = Math.max(0, usageSinceAnchorUsd);
    usedSource = "usage";
    remainingUsd = Math.max(0, resolvedAnchor.usd - usedUsd);
  } else if (ledgerUsd != null) {
    remainingUsd = ledgerUsd;
    usedUsd = 0;
    usedSource = "ledger";
  }

  const sinceLabel = resolvedAnchor?.createTime
    ? String(resolvedAnchor.createTime).slice(0, 10)
    : resolvedAnchor?.ms
      ? isoDayFromMs(resolvedAnchor.ms)
      : null;

  return {
    usedUsd,
    remainingUsd,
    purchasedUsd: analysis.lastCredit?.usd ?? analysis.sumPurchased ?? ledgerUsd,
    ledgerUsd,
    usedSource,
    anchorUsd: analysis.lastCredit?.usd ?? resolvedAnchor?.usd ?? null,
    usageSince: sinceLabel,
    usageAnchorKind: resolvedAnchor?.kind || null,
    creditMode,
    sumPurchasedUsd: analysis.sumPurchased || null,
    billingCycle: sinceLabel
      ? {
          year: Number(String(sinceLabel).slice(0, 4)) || null,
          month: Number(String(sinceLabel).slice(5, 7)) || null,
        }
      : null,
    calcBuild: CREDIT_CALC_BUILD,
  };
}

async function fetchUsageUsd(settings, teamId, timeRange) {
  const path = `/v1/billing/teams/${encodeURIComponent(teamId)}/usage`;
  const attempts = [
    { timeUnit: "TIME_UNIT_DAY", groupBy: ["description"] },
    { timeUnit: "TIME_UNIT_DAY", groupBy: [] },
    { timeUnit: "TIME_UNIT_NONE", groupBy: [] },
  ];
  let lastErr = null;
  let best = null;
  for (const opt of attempts) {
    try {
      const data = await mgmtFetchJson(settings, path, {
        method: "POST",
        body: {
          analyticsRequest: {
            timeRange,
            timeUnit: opt.timeUnit,
            values: [{ name: "usd", aggregation: "AGGREGATION_SUM" }],
            groupBy: opt.groupBy,
            filters: [],
          },
        },
      });
      const sum = sumUsageUsd(data);
      if (best == null || sum > best) best = sum;
    } catch (e) {
      lastErr = e;
    }
  }
  if (best != null) return best;
  throw lastErr || new Error("usage API から使用額が取れなかった");
}

export async function validateMgmtKey(settings) {
  return mgmtFetchJson(settings, "/auth/management-keys/validation");
}

export async function fetchCreditBalance(settings) {
  let teamId = String(settings.teamId || "").trim();
  let detected = false;
  if (!teamId) {
    const info = await validateMgmtKey(settings);
    teamId = String(info.teamId || info.scopeId || "").trim();
    detected = true;
    if (!teamId) throw new Error("Management Key から Team ID が取れなかった。⚙ に Team ID を手で入れてくれ。");
  }

  const load = (tid) =>
    Promise.all([
      mgmtFetchJson(settings, `/v1/billing/teams/${encodeURIComponent(tid)}/prepaid/balance`),
      mgmtFetchJson(settings, `/v1/billing/teams/${encodeURIComponent(tid)}/postpaid/invoice/preview`).catch(() => null),
    ]);

  let balance;
  let invoice;
  try {
    [balance, invoice] = await load(teamId);
  } catch (e) {
    const msg = String(e.message || e);
    if (!detected && /404|見つからない|not found/i.test(msg)) {
      const info = await validateMgmtKey(settings);
      const retryId = String(info.teamId || info.scopeId || "").trim();
      if (retryId && retryId !== teamId) {
        teamId = retryId;
        detected = true;
        [balance, invoice] = await load(teamId);
      } else {
        throw e;
      }
    } else {
      throw e;
    }
  }

  const invoiceUsed = usdAbsFromCents(invoice?.coreInvoice?.prepaidCreditsUsed) ?? 0;
  const analysis = analyzeCreditLedger(balance);
  const anchor = analysis.anchor;
  let usageSinceAnchorUsd = null;
  let usageError = null;
  let usageRange = null;

  if (invoiceUsed <= 0.0001) {
    if (!anchor) {
      usageError = "本物の入金（PURCHASE）が台帳から見つからない";
    } else {
      try {
        usageRange = usageWindowFromAnchor(anchor, balance);
        usageSinceAnchorUsd = await fetchUsageUsd(settings, teamId, usageRange);
      } catch (e) {
        usageError = String(e.message || e);
        console.warn("credit usage fetch failed", e);
      }
    }
  }

  const snap = parseCreditSnapshot(balance, invoice, usageSinceAnchorUsd, anchor);
  if (snap.remainingUsd == null && snap.purchasedUsd == null) {
    throw new Error("残高の数字がレスポンスから読めなかった");
  }
  return {
    ...snap,
    teamId,
    teamIdDetected: detected,
    fetchedAt: Date.now(),
    usageError,
    usageRange,
    calcBuild: CREDIT_CALC_BUILD,
  };
}
