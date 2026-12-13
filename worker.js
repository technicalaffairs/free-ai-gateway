// Free AI Gateway v24 — Bala Code (chat-style UI + live voice text + model quota sheet + projects + rolling memory)
// One Cloudflare Worker that chains free AI providers behind one OpenAI-style API.
// When a provider hits its free limit (or fails), the Worker moves to the next one
// and keeps the same conversation, so the next model carries on.
//
// Bindings needed (Worker > Settings > Bindings):
//   DB  -> D1 database (run schema-v1.sql once)
//   AI  -> Workers AI
// Secrets (Worker > Settings > Variables and Secrets, type "Secret"):
//   GATEWAY_KEY     -> our own key; apps send it as "Authorization: Bearer <key>"
//   GEMINI_KEY      -> Google AI Studio
//   GROQ_KEY        -> Groq
//   OPENROUTER_KEY  -> OpenRouter
//   NVIDIA_KEY      -> build.nvidia.com
// Any provider whose key is missing is skipped automatically.

// ---------------------------------------------------------------------------
// 1) Providers. Edit this list when free tiers change; no other code changes.
//    type "openai"     = any OpenAI-compatible chat endpoint
//    type "cloudflare" = Workers AI through the AI binding (no key needed)
// ---------------------------------------------------------------------------
const PROVIDERS = [
  { id: "gemma",       type: "openai", url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", key: "GEMINI_KEY",     model: "gemma-4-31b-it",               tasks: ["chat"],                 dailyLimit: 14400 },
  { id: "groq",        type: "openai", url: "https://api.groq.com/openai/v1/chat/completions",                         key: "GROQ_KEY",       model: "openai/gpt-oss-120b",          tasks: ["chat", "code"],         dailyLimit: 1000 },
  { id: "gemini-lite", type: "openai", url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", key: "GEMINI_KEY",     model: "gemini-3.1-flash-lite",        tasks: ["chat", "vision"],       dailyLimit: 500 },
  { id: "gemini-flash",type: "openai", url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", key: "GEMINI_KEY",     model: "gemini-3.8-flash",             tasks: ["code", "vision"],       dailyLimit: 20 },
  { id: "or-coder",    type: "openai", url: "https://openrouter.ai/api/v1/chat/completions",                           key: "OPENROUTER_KEY", model: "nvidia/nemotron-3-ultra-550b-a55b:free", tasks: ["code"],                 dailyLimit: 50 },
  { id: "or-gemma",    type: "openai", url: "https://openrouter.ai/api/v1/chat/completions",                           key: "OPENROUTER_KEY", model: "google/gemma-4-31b-it:free",   tasks: ["chat", "vision"],       dailyLimit: 50 },
  { id: "cf-gemma",    type: "cloudflare",                                                                                                   model: "@cf/google/gemma-4-26b-a4b-it", tasks: ["chat", "vision"],      dailyLimit: 400 },
  { id: "cf-coder",    type: "cloudflare",                                                                                                   model: "@cf/qwen/qwen2.5-coder-32b-instruct", tasks: ["code"],          dailyLimit: 100 },
  { id: "nvidia",      type: "openai", url: "https://integrate.api.nvidia.com/v1/chat/completions",                    key: "NVIDIA_KEY",     model: "nvidia/nemotron-3.5-lightning-30b-a3b",          tasks: ["chat", "code"],         dailyLimit: 5000 },
  { id: "kilo",        type: "openai", url: "https://api.kilo.ai/api/gateway/chat/completions",                        key: null,             model: "kilo-auto/free",               tasks: ["chat", "code"],         dailyLimit: 4000 },
  { id: "gemini-4",    type: "openai", url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", key: "GEMINI_KEY",     model: "gemini-4-hydrogen",            tasks: ["chat", "code"],         dailyLimit: 200, maxTokens: 4096, timeoutMs: 30000 },
  { id: "groq-qwen",   type: "openai", url: "https://api.groq.com/openai/v1/chat/completions",                         key: "GROQ_KEY",       model: "qwen/qwen3.8-27b",            tasks: ["chat", "code", "vision"], dailyLimit: 1000 },
  { id: "cf-kimi",     type: "cloudflare",                                                                                                   model: "@cf/moonshotai/kimi-k2.6",     tasks: ["chat", "code"],         dailyLimit: 30 },
];

// Order tried for each task (first = preferred).
const ROUTES = {
  chat:   ["gemini-4", "groq", "groq-qwen", "gemini-lite", "gemma", "cf-gemma", "nvidia", "kilo", "or-gemma", "cf-kimi"],
  code:   ["or-coder", "kilo", "gemini-4", "gemini-flash", "groq", "groq-qwen", "cf-coder", "nvidia", "cf-kimi"],
  vision: ["gemini-lite", "gemini-flash", "groq-qwen", "or-gemma", "cf-gemma"],
};

const IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
// FLUX shares Cloudflare's free 10,000 neurons/day with cf-gemma and cf-coder.
// One 1024px 4-step image is about 58 neurons, so we cap images at a safe estimate.
const IMAGE_DAILY = 100;
const MAX_HISTORY = 30;        // messages kept per conversation
const TIMEOUT_MS = 12000;      // give up on a slow provider after 12 s (per-provider timeoutMs overrides)

// ---------------------------------------------------------------------------
// 2) Entry point
// ---------------------------------------------------------------------------
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    const url = new URL(request.url);

    try {
      if (url.pathname === "/" && request.method === "GET") return html(TEST_PAGE);

      if (!authorised(request, env)) return json({ error: "Wrong or missing gateway key" }, 401);

      if (url.pathname === "/v1/chat/completions" && request.method === "POST") return await chat(request, env, ctx);
      if (url.pathname === "/v1/images/generations" && request.method === "POST") return await image(request, env);
      if (url.pathname === "/v1/videos/generations" && request.method === "POST") return await videoStart(request, env);
      if (url.pathname === "/v1/tts" && request.method === "POST") return await tts(request, env);
      if (url.pathname.startsWith("/v1/videos/") && request.method === "GET") return await videoCheck(env, url.pathname.split("/").pop());
      if (url.pathname.startsWith("/v1/projects") || url.pathname.startsWith("/v1/blobs/") || url.pathname.startsWith("/v1/media/") || url.pathname === "/v1/storage") return await projects(request, env, url);
      if (url.pathname === "/v1/audio/transcriptions" && request.method === "POST") return await transcribe(request, env);
      if (url.pathname === "/status" && request.method === "GET") return await status(env);

      return json({ error: "Not found" }, 404);
    } catch (e) {
      return json({ error: "Gateway error", detail: String(e && e.message || e) }, 500);
    }
  },
};

function authorised(request, env) {
  if (!env.GATEWAY_KEY) return false; // never run open by mistake
  const h = request.headers.get("Authorization") || "";
  return h === `Bearer ${env.GATEWAY_KEY}`;
}

// ---------------------------------------------------------------------------
// 3) Chat with automatic fallback and saved conversation
// ---------------------------------------------------------------------------
async function chat(request, env, ctx) {
  const body = await request.json();
  const session = cleanId(body.session) || crypto.randomUUID();

  // New messages from the app: either a full OpenAI "messages" array or a single "message".
  let incoming = Array.isArray(body.messages) ? body.messages : [];
  if (typeof body.message === "string" && body.message.trim()) incoming = [{ role: "user", content: body.message.trim() }];
  if (!incoming.length) return json({ error: "Send 'message' or 'messages'" }, 400);

  const system = incoming.filter(m => m.role === "system");
  const newTurns = incoming.filter(m => m.role !== "system");

  // Load saved history for this session, then add the new turns.
  const history = await loadHistory(env, session);
  const memo = await getSummary(env, session);
  const memoMsg = memo ? [{ role: "system", content: "Notes summarizing the earlier part of this conversation (older messages are no longer shown). Use them as memory:\n" + memo.text }] : [];
  const messages = [...system, ...memoMsg, ...[...history, ...newTurns].slice(-MAX_HISTORY)];

  const task = body.task && ROUTES[body.task] ? body.task : detectTask(newTurns);
  const tried = [];
  // Optional: "only" forces one provider, "skip" leaves some out (handy for testing fallback).
  let route = body.only ? [body.only] : ROUTES[task];
  if (Array.isArray(body.skip)) route = route.filter(id => !body.skip.includes(id));

  for (const id of route) {
    const p = PROVIDERS.find(x => x.id === id);
    if (!p) continue;
    if (p.type === "openai" && p.key && !env[p.key]) { tried.push({ id, skipped: "no key" }); continue; }
    if (await coolingDown(env, id)) { tried.push({ id, skipped: "cooling down" }); continue; }
    if ((await usedToday(env, id)) >= p.dailyLimit) { tried.push({ id, skipped: "daily limit" }); continue; }

    const result = await callProvider(p, messages, env, body);
    if (result.ok) {
      await countUse(env, id);
      const mid = await saveTurns(env, session, [...newTurns, { role: "assistant", content: result.text }], id);
      await touchProject(env, session);
      if (ctx && ctx.waitUntil) ctx.waitUntil(maybeSummarize(env, session).catch(() => {}));
      return json({
        id: "chatcmpl-" + crypto.randomUUID(),
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: p.model,
        provider: p.id,
        session,
        mid,
        task,
        tried,
        choices: [{ index: 0, message: { role: "assistant", content: result.text }, finish_reason: "stop" }],
      });
    }

    // Failed: rest this provider for a while, then try the next one.
    await setCooldown(env, id, result.retryAfter);
    tried.push({ id, error: result.status || "error" });
  }

  return json({ error: "All free providers are busy or out of quota. Try again later.", session, task, tried }, 503);
}

function detectTask(turns) {
  const last = turns[turns.length - 1] || {};
  if (Array.isArray(last.content) && last.content.some(c => c.type === "image_url")) return "vision";
  const text = typeof last.content === "string" ? last.content : JSON.stringify(last.content || "");
  if (/```|\b(code|function|bug|error|javascript|python|html|css|sql|كود|برمجة)\b/i.test(text)) return "code";
  return "chat";
}

// Identity card sent with every chat request so each model knows its real
// name, who serves it, and what the platform can actually do — otherwise
// models guess (GPT-OSS claimed to be "GPT-4" and denied Groq).
const MODEL_INFO = {
  "gemma":        { name: "Gemma 4 31B (من Google)", via: "Google AI Studio" },
  "groq":         { name: "GPT-OSS 120B (نموذج مفتوح المصدر من OpenAI)", via: "Groq" },
  "gemini-lite":  { name: "Gemini 3.1 Flash-Lite (من Google)", via: "Google AI Studio" },
  "gemini-flash": { name: "Gemini 3.8 Flash (من Google)", via: "Google AI Studio" },
  "or-coder":     { name: "Nemotron 3 Ultra (من NVIDIA)", via: "OpenRouter" },
  "or-gemma":     { name: "Gemma 4 31B (من Google)", via: "OpenRouter" },
  "cf-gemma":     { name: "Gemma 4 26B (من Google)", via: "Cloudflare Workers AI" },
  "cf-coder":     { name: "Qwen2.5 Coder 32B (من Alibaba)", via: "Cloudflare Workers AI" },
  "nvidia":       { name: "Nemotron 3.5 Lightning (من NVIDIA)", via: "NVIDIA" },
  "kilo":         { name: "نموذج مجاني يختاره Kilo تلقائيًا", via: "Kilo Gateway" },
  "gemini-4":     { name: "Gemini 4 Hydrogen (من Google)", via: "Google AI Studio" },
  "groq-qwen":    { name: "Qwen3.8 27B (من Alibaba)", via: "Groq" },
  "cf-kimi":      { name: "Kimi K2.6 (من Moonshot AI)", via: "Cloudflare Workers AI" },
};

function identityPrompt(p) {
  const info = MODEL_INFO[p.id] || { name: p.model, via: p.id };
  const roster = Object.values(MODEL_INFO).map(m => m.name).join("، ");
  return "أنت مساعد ذكاء اصطناعي يعمل على منصة «بلا كود» (Bala Code)، وهي بوابة مجانية خاصة بصاحبها سامح تجمع عدة نماذج مجانية وتتنقل بينها تلقائيًا. " +
    "النموذج الذي يرد على هذه الرسالة تحديدًا هو «" + info.name + "» ويعمل عبر " + info.via + ". " +
    "نماذج النصوص المتاحة على المنصة هي: " + roster + ". أنت واحد منها فقط — النموذج المذكور قبل قليل — ولست أي نموذج آخر منها، فإذا سُئلت عن النماذج الأخرى اذكر هذه القائمة ولا تنسب ردك الحالي لغيرك. " +
    "إذا سُئلت عن النموذج الذي تستخدمه أو الشركة المطوّرة أو حدودك، أجب بهذه المعلومات بدقة، ولا تدّعِ أبدًا أنك نموذج آخر مثل GPT-4. " +
    "قدرات المنصة الفعلية: توليد الصور (FLUX) والفيديو (LTX) من أزرار المنصة، وقراءة المرفقات (صور وPDF وWord وExcel وPowerPoint وملفات نصية)، وتحويل الكلام إلى نص والعكس. " +
    "أنت كنموذج تنتج نصًا فقط؛ توليد الصور والفيديو يتم عبر أدوات المنصة لا عبرك مباشرة، فإذا طلب المستخدم صورة أو فيديو وجّهه إلى زر «صورة» أو «فيديو» في المنصة بدل الاعتذار. " +
    "المحادثات تُحفظ في قاعدة بيانات صاحب المنصة على حسابه في Cloudflare لاسترجاعها لاحقًا. " +
    "أجب بلغة المستخدم، وكن مختصرًا ومفيدًا.";
}

async function callProvider(p, messages, env, body, skipIdentity) {
  const msgs = skipIdentity ? messages : [{ role: "system", content: identityPrompt(p) }, ...messages];
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), p.timeoutMs || TIMEOUT_MS);
  try {
    if (p.type === "cloudflare") {
      const out = await env.AI.run(p.model, { messages: textOnly(msgs), max_tokens: Math.max(body.max_tokens || 1024, p.maxTokens || 0) });
      const text = out && (out.response || out.choices?.[0]?.message?.content);
      return text ? { ok: true, text } : { ok: false, status: "empty" };
    }

    const headers = { "Content-Type": "application/json" };
    if (p.key) headers.Authorization = `Bearer ${env[p.key]}`;
    if (p.url.includes("openrouter.ai")) { headers["HTTP-Referer"] = "https://balacode.org"; headers["X-Title"] = "Free AI Gateway"; }

    const res = await fetch(p.url, {
      method: "POST",
      headers,
      signal: ctrl.signal,
      body: JSON.stringify({
        model: p.model,
        messages: msgs,
        max_tokens: Math.max(body.max_tokens || 1024, p.maxTokens || 0),
        temperature: body.temperature ?? 0.7,
      }),
    });

    if (!res.ok) {
      const ra = Number(res.headers.get("retry-after")) || null;
      return { ok: false, status: res.status, retryAfter: ra };
    }
    const data = await res.json();
    const text = data.choices?.[0]?.message?.content;
    return text ? { ok: true, text } : { ok: false, status: "empty" };
  } catch (e) {
    return { ok: false, status: e.name === "AbortError" ? "timeout" : "network" };
  } finally {
    clearTimeout(timer);
  }
}

// Workers AI text models take plain-text content; flatten image parts away.
function textOnly(messages) {
  return messages.map(m => ({
    role: m.role,
    content: typeof m.content === "string" ? m.content
      : (m.content || []).filter(c => c.type === "text").map(c => c.text).join("\n"),
  }));
}

// ---------------------------------------------------------------------------
// 4) Free image generation (Workers AI, inside our own account)
// ---------------------------------------------------------------------------
async function image(request, env) {
  const body = await request.json();
  const prompt = String(body.prompt || "").slice(0, 2000);
  if (!prompt) return json({ error: "Send 'prompt'" }, 400);
  if ((await usedToday(env, "cf-image")) >= IMAGE_DAILY) return json({ error: "Free image limit for today reached. It resets at midnight UTC.", provider: "cf-image" }, 429);
  const out = await env.AI.run(IMAGE_MODEL, { prompt, steps: 4 });
  await countUse(env, "cf-image");
  return json({ created: Math.floor(Date.now() / 1000), provider: "cf-image", data: [{ b64_json: out.image }] });
}

// ---------------------------------------------------------------------------
// 4a) Free video generation: LTX-Video (Lightricks' official Hugging Face Space, ZeroGPU)
//     Free: guest GPU quota, or 5 GPU-minutes/day with an optional HF_TOKEN secret.
//     A 5 s clip takes ~15 s. Start returns an event id; check waits for the result.
// ---------------------------------------------------------------------------
const VIDEO = { id: "ltx-video", space: "https://lightricks-ltx-video-distilled.hf.space", fn: "text_to_video", key: "HF_TOKEN", model: "LTX-Video", dailyLimit: 30 };
function hfHeaders(env) { const h = { "Content-Type": "application/json" }; if (env[VIDEO.key]) h.Authorization = "Bearer " + env[VIDEO.key]; return h; }
async function videoStart(request, env) {
  const body = await request.json();
  const prompt = String(body.prompt || "").slice(0, 1000);
  if (!prompt) return json({ error: "Send 'prompt'" }, 400);
  if ((await usedToday(env, VIDEO.id)) >= VIDEO.dailyLimit) return json({ error: "Daily video limit reached. Try again tomorrow." }, 429);
  const dur = Math.min(8, Math.max(2, Number(body.duration) || 5));
  // prompt, negative, image, video, height, width, mode, duration, frames_to_use, seed, randomize, guidance, improve_texture
  const data = [prompt, "worst quality, inconsistent motion, blurry, jittery, distorted, text, watermark", null, null, 512, 704, "text-to-video", dur, 9, 42, true, 1, true];
  const r = await fetch(VIDEO.space + "/gradio_api/call/" + VIDEO.fn, { method: "POST", headers: hfHeaders(env), body: JSON.stringify({ data }) });
  const out = await r.json().catch(() => ({}));
  if (!r.ok || !out.event_id) return json({ error: "Video service busy (" + r.status + "). Try again in a minute.", provider: VIDEO.id }, 502);
  await countUse(env, VIDEO.id);
  return json({ id: out.event_id, status: "PROCESSING", provider: VIDEO.id });
}
async function videoCheck(env, id) {
  const r = await fetch(VIDEO.space + "/gradio_api/call/" + VIDEO.fn + "/" + encodeURIComponent(id), { headers: hfHeaders(env) });
  const text = await r.text();
  const m = text.match(/"url":\s*"([^"]+\.mp4)"/);
  if (m) return json({ id, status: "SUCCESS", url: m[1], provider: VIDEO.id });
  if (/event:\s*error/.test(text)) {
    const q = /quota/i.test(text) ? "The free GPU time for today is used up. Try again tomorrow." : "Video generation failed. Try a different description.";
    return json({ id, status: "FAIL", provider: VIDEO.id, error: q });
  }
  if (!r.ok) return json({ id, status: "FAIL", provider: VIDEO.id, error: "HTTP " + r.status });
  return json({ id, status: "PROCESSING", provider: VIDEO.id });
}

// ---------------------------------------------------------------------------
// 4a+) Free voice-over: Gemini TTS with the same GEMINI_KEY (free tier ~10/day).
//      Returns raw audio (base64); the page wraps PCM into WAV and mixes it with the video.
// ---------------------------------------------------------------------------
const TTS = { id: "gemini-tts", dailyLimit: 10, models: ["gemini-3.8-flash-tts-preview", "gemini-3.8-flash-tts", "gemini-3.1-flash-tts-preview", "gemini-2.5-flash-preview-tts"] };
async function tts(request, env) {
  if (!env.GEMINI_KEY) return json({ error: "No GEMINI_KEY" }, 400);
  const body = await request.json();
  const text = String(body.text || "").slice(0, 600);
  if (!text) return json({ error: "Send 'text'" }, 400);
  if ((await usedToday(env, TTS.id)) >= TTS.dailyLimit) return json({ error: "Free voice limit for today reached (10/day)." }, 429);
  const voice = body.voice || "Charon";
  const tried = [];
  for (const m of TTS.models) {
    const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + m + ":generateContent", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_KEY },
      body: JSON.stringify({ contents: [{ parts: [{ text }] }], generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } } }),
    });
    if (r.ok) {
      const out = await r.json().catch(() => ({}));
      const parts = (((out.candidates || [])[0] || {}).content || {}).parts || [];
      const a = parts.find(p => p.inlineData && p.inlineData.data);
      if (a) { await countUse(env, TTS.id); return json({ provider: TTS.id, model: m, mime: a.inlineData.mimeType, data: a.inlineData.data }); }
      tried.push(m + ": no audio");
    } else {
      tried.push(m + ": " + r.status + " " + (await r.text()).slice(0, 160));
    }
  }
  return json({ error: "Voice service unavailable", tried }, 502);
}

// ---------------------------------------------------------------------------
// 4b) Voice -> text (Whisper on Workers AI, free tier)
// ---------------------------------------------------------------------------
async function transcribe(request, env) {
  const buf = new Uint8Array(await request.arrayBuffer());
  if (buf.length < 500) return json({ error: "Empty audio" }, 400);
  if (buf.length > 8 * 1024 * 1024) return json({ error: "Audio too long" }, 413);
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  const out = await env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio: btoa(bin) });
  await countUse(env, "cf-whisper");
  return json({ provider: "cf-whisper", text: String(out.text || "").trim() });
}

// ---------------------------------------------------------------------------
// 5) Status: how much of each free quota is used today
// ---------------------------------------------------------------------------
async function status(env) {
  const day = today();
  const { results } = await env.DB.prepare("SELECT provider, count FROM usage WHERE day = ?").bind(day).all();
  const used = Object.fromEntries(results.map(r => [r.provider, r.count]));
  const now = Date.now();
  const cd = await env.DB.prepare("SELECT provider, until FROM cooldown WHERE until > ?").bind(now).all();
  const cooling = Object.fromEntries(cd.results.map(r => [r.provider, Math.ceil((r.until - now) / 1000)]));
  return json({
    day,
    providers: PROVIDERS.map(p => ({
      id: p.id, model: p.model,
      hasKey: p.type === "cloudflare" || !p.key || !!env[p.key],
      usedToday: used[p.id] || 0, dailyLimit: p.dailyLimit,
      coolingDownSeconds: cooling[p.id] || 0,
    })),
    imagesToday: used["cf-image"] || 0,
    imagesLimit: IMAGE_DAILY,
    video: { id: VIDEO.id, model: VIDEO.model, hasKey: true, usedToday: used[VIDEO.id] || 0, dailyLimit: VIDEO.dailyLimit },
    voice: { id: TTS.id, hasKey: !!env.GEMINI_KEY, usedToday: used[TTS.id] || 0, dailyLimit: TTS.dailyLimit },
  });
}

// ---------------------------------------------------------------------------
// 6) D1 helpers: conversation, usage counters, cooldowns
// ---------------------------------------------------------------------------
async function loadHistory(env, session) {
  const { results } = await env.DB
    .prepare("SELECT role, content FROM messages WHERE session = ? ORDER BY id DESC LIMIT ?")
    .bind(session, MAX_HISTORY).all();
  return results.reverse().map(r => ({ role: r.role, content: safeParse(r.content) }));
}

async function saveTurns(env, session, turns, provider) {
  const stmt = env.DB.prepare("INSERT INTO messages (session, role, content, provider, ts) VALUES (?, ?, ?, ?, ?)");
  const now = Date.now();
  const out = await env.DB.batch(turns.map(t => stmt.bind(session, t.role, JSON.stringify(t.content), t.role === "assistant" ? provider : null, now)));
  return out.length ? out[out.length - 1].meta.last_row_id : null;
}

async function touchProject(env, id) {
  await ensureSchema(env);
  await env.DB.prepare("UPDATE projects SET updated = ? WHERE id = ?").bind(Date.now(), id).run();
}

let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT, created INTEGER, updated INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS blobs (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, mid INTEGER, data TEXT, ts INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS summaries (project TEXT PRIMARY KEY, text TEXT, upto INTEGER, ts INTEGER)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS blobs_mid ON blobs (mid)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS blobs_project ON blobs (project)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS media (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, mid INTEGER, key TEXT, type TEXT, ts INTEGER)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS media_mid ON media (mid)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS media_project ON media (project)"),
  ]);
  schemaReady = true;
}

// ---------------------------------------------------------------------------
// 4d) Rolling memory: older messages are compressed into notes so long projects keep context
// ---------------------------------------------------------------------------
const KEEP_RECENT = 20;      // newest messages always sent as-is
const SUMMARIZE_AT = 8;      // compress once this many older messages pile up

async function getSummary(env, session) {
  await ensureSchema(env);
  return await env.DB.prepare("SELECT text, upto FROM summaries WHERE project = ?").bind(session).first();
}

async function maybeSummarize(env, session) {
  await ensureSchema(env);
  const prev = await getSummary(env, session);
  const upto = prev ? prev.upto : 0;
  const { results } = await env.DB.prepare("SELECT id, role, content FROM messages WHERE session = ? AND id > ? ORDER BY id ASC").bind(session, upto).all();
  if (results.length - KEEP_RECENT < SUMMARIZE_AT) return;
  const old = results.slice(0, results.length - KEEP_RECENT);
  const transcript = old.map(r => {
    let t = safeParse(r.content); if (typeof t !== "string") t = JSON.stringify(t);
    t = t.replace(/\n\n\[App note:[\s\S]*$/, "");
    return (r.role === "user" ? "User: " : "Assistant: ") + t.slice(0, 1500);
  }).join("\n");
  const ask = [
    { role: "system", content: "You maintain concise memory notes for a long chat. Merge the previous notes with the new messages into ONE updated set of notes (max 350 words, same language as the chat). Keep: goals, decisions, facts about the user and project, names, numbers, files or documents produced, open tasks. Drop small talk. Output only the notes." },
    { role: "user", content: "Previous notes:\n" + (prev ? prev.text : "(none)") + "\n\nNew messages:\n" + transcript },
  ];
  for (const id of ROUTES.chat) {
    const p = PROVIDERS.find(x => x.id === id);
    if (!p) continue;
    if (p.type === "openai" && p.key && !env[p.key]) continue;
    if (await coolingDown(env, id)) continue;
    const r = await callProvider(p, ask, env, { max_tokens: 700 }, true);
    if (r.ok && r.text && r.text.trim()) {
      await env.DB.prepare("INSERT INTO summaries (project, text, upto, ts) VALUES (?, ?, ?, ?) ON CONFLICT(project) DO UPDATE SET text = excluded.text, upto = excluded.upto, ts = excluded.ts")
        .bind(session, r.text.trim().slice(0, 4000), old[old.length - 1].id, Date.now()).run();
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// 4c) Projects: named chats that are saved and can be reopened later
// ---------------------------------------------------------------------------
const R2_LIMIT = 10 * 1024 * 1024 * 1024; // free R2 allowance shown to the user
const R2_STOP = 9.5 * 1024 * 1024 * 1024; // refuse new uploads past this so the free 10 GB is never exceeded
async function r2Used(env) {
  let used = 0, count = 0, cursor;
  for (let page = 0; page < 50; page++) {
    const l = await env.MEDIA.list({ limit: 1000, cursor });
    for (const o of l.objects) { used += o.size; count++; }
    if (!l.truncated) break;
    cursor = l.cursor;
  }
  return { used, count };
}
async function r2DeletePrefix(env, prefix) {
  for (let page = 0; page < 50; page++) {
    const l = await env.MEDIA.list({ prefix, limit: 500 });
    if (!l.objects.length) break;
    await env.MEDIA.delete(l.objects.map(o => o.key));
    if (!l.truncated) break;
  }
}
async function projects(request, env, url) {
  await ensureSchema(env);
  const parts = url.pathname.split("/").filter(Boolean); // v1, projects, [id], [action]
  const now = Date.now();

  if (parts[1] === "storage") { // GET /v1/storage : how much of the free R2 allowance is used
    if (!env.MEDIA) return json({ error: "R2 bucket MEDIA is not bound" }, 500);
    const u = await r2Used(env);
    return json({ used: u.used, files: u.count, limit: R2_LIMIT, stop: R2_STOP, full: u.used >= R2_STOP });
  }

  if (parts[1] === "blobs") {
    const row = await env.DB.prepare("SELECT data FROM blobs WHERE id = ?").bind(Number(parts[2])).first();
    return row ? json({ data: await blobGet(env, row.data) }) : json({ error: "Not found" }, 404);
  }

  if (parts[1] === "media") { // GET /v1/media/<project>/<file> : a saved image or video from R2
    if (!env.MEDIA) return json({ error: "R2 bucket MEDIA is not bound" }, 500);
    const key = parts.slice(2).join("/");
    const obj = key ? await env.MEDIA.get(key) : null;
    if (!obj) return json({ error: "Not found" }, 404);
    return new Response(obj.body, { headers: { ...CORS, "Content-Type": (obj.httpMetadata && obj.httpMetadata.contentType) || "application/octet-stream", "Cache-Control": "private, max-age=86400" } });
  }

  if (parts.length === 2) {
    if (request.method === "GET") {
      const { results } = await env.DB.prepare(
        "SELECT p.id, p.name, p.updated, (SELECT COUNT(*) FROM messages m WHERE m.session = p.id) AS n FROM projects p ORDER BY p.updated DESC LIMIT 100"
      ).all();
      return json({ projects: results });
    }
    const b = await request.json();
    const id = crypto.randomUUID();
    const name = String(b.name || "New project").trim().slice(0, 60) || "New project";
    await env.DB.prepare("INSERT INTO projects (id, name, created, updated) VALUES (?, ?, ?, ?)").bind(id, name, now, now).run();
    return json({ id, name });
  }

  const id = cleanId(parts[2]);
  if (!id) return json({ error: "Bad id" }, 400);
  const action = parts[3] || "";

  if (!action && request.method === "GET") {
    const p = await env.DB.prepare("SELECT id, name FROM projects WHERE id = ?").bind(id).first();
    if (!p) return json({ error: "Not found" }, 404);
    const { results } = await env.DB.prepare(
      "SELECT m.id, m.role, m.content, m.provider, m.ts, (SELECT b.id FROM blobs b WHERE b.mid = m.id LIMIT 1) AS blob, (SELECT md.key FROM media md WHERE md.mid = m.id ORDER BY md.id DESC LIMIT 1) AS mkey, (SELECT md.type FROM media md WHERE md.mid = m.id ORDER BY md.id DESC LIMIT 1) AS mtype FROM messages m WHERE m.session = ? ORDER BY m.id DESC LIMIT 300"
    ).bind(id).all();
    return json({ project: p, messages: results.reverse().map(r => ({ id: r.id, role: r.role, content: safeParse(r.content), provider: r.provider, ts: r.ts, blob: r.blob, media: r.mkey ? { key: r.mkey, type: r.mtype } : null })) });
  }
  if (action === "rename") {
    const b = await request.json();
    await env.DB.prepare("UPDATE projects SET name = ? WHERE id = ?").bind(String(b.name || "").trim().slice(0, 60) || "Project", id).run();
    return json({ ok: true });
  }
  if (action === "delete") {
    if (env.MEDIA) { // remove every video and image of this project from R2 (new files and older image copies)
      await r2DeletePrefix(env, id + "/");
      await r2DeletePrefix(env, "p/" + id + "/");
    }
    await env.DB.batch([
      env.DB.prepare("DELETE FROM media WHERE project = ?").bind(id),
      env.DB.prepare("DELETE FROM blobs WHERE project = ?").bind(id),
      env.DB.prepare("DELETE FROM summaries WHERE project = ?").bind(id),
      env.DB.prepare("DELETE FROM messages WHERE session = ?").bind(id),
      env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(id),
    ]);
    return json({ ok: true });
  }
  if (action === "media" && request.method === "POST") { // save a video or image file to R2 and link it to a message
    if (!env.MEDIA) return json({ error: "R2 bucket MEDIA is not bound" }, 500);
    const mid = Number(url.searchParams.get("mid"));
    const kind = url.searchParams.get("type") === "video" ? "video" : "image";
    const ct = request.headers.get("Content-Type") || (kind === "video" ? "video/mp4" : "image/jpeg");
    const buf = await request.arrayBuffer();
    if (!mid || !buf.byteLength) return json({ error: "Send mid and a file" }, 400);
    if (buf.byteLength > 60 * 1024 * 1024) return json({ error: "File too large" }, 413);
    const u0 = await r2Used(env);
    if (u0.used + buf.byteLength > R2_STOP) return json({ error: "Storage is full (free R2 limit). Delete old projects to free space.", used: u0.used, limit: R2_LIMIT }, 507);
    const key = id + "/" + mid + "-" + crypto.randomUUID().slice(0, 8) + (kind === "video" ? ".vid" : ".img");
    await env.MEDIA.put(key, buf, { httpMetadata: { contentType: ct } });
    await env.DB.prepare("INSERT INTO media (project, mid, key, type, ts) VALUES (?, ?, ?, ?, ?)").bind(id, mid, key, kind, now).run();
    return json({ ok: true, key, bytes: buf.byteLength });
  }
  if (action === "blob") { // attach an image to an assistant message that is already saved
    const b = await request.json();
    await env.DB.prepare("INSERT INTO blobs (project, mid, data, ts) VALUES (?, ?, ?, ?)").bind(id, Number(b.mid), await blobPut(env, id, Number(b.mid), String(b.data || "")), now).run();
    return json({ ok: true });
  }
  if (action === "log") { // save a turn that did not go through chat (image or local answer)
    const b = await request.json();
    const stmt = env.DB.prepare("INSERT INTO messages (session, role, content, provider, ts) VALUES (?, ?, ?, ?, ?)");
    const out = await env.DB.batch([
      stmt.bind(id, "user", JSON.stringify(String(b.user || "")), null, now),
      stmt.bind(id, "assistant", JSON.stringify(String(b.assistant || "")), String(b.provider || "local"), now),
    ]);
    const mid = out[1].meta.last_row_id;
    if (b.image) await env.DB.prepare("INSERT INTO blobs (project, mid, data, ts) VALUES (?, ?, ?, ?)").bind(id, mid, await blobPut(env, id, mid, String(b.image)), now).run();
    await env.DB.prepare("UPDATE projects SET updated = ? WHERE id = ?").bind(now, id).run();
    return json({ ok: true, mid });
  }
  return json({ error: "Not found" }, 404);
}

async function blobPut(env, p, m, d) { if (!env.MEDIA || !d) return d; const k = "p/" + p + "/" + m + "-" + Date.now(); await env.MEDIA.put(k, d, { httpMetadata: { contentType: "text/plain; charset=utf-8" } }); return "r2:" + k; } async function blobGet(env, v) { if (typeof v === "string" && v.startsWith("r2:") && env.MEDIA) { const o = await env.MEDIA.get(v.slice(3)); return o ? await o.text() : ""; } return v; } async function usedToday(env, id) {
  const row = await env.DB.prepare("SELECT count FROM usage WHERE day = ? AND provider = ?").bind(today(), id).first();
  return row ? row.count : 0;
}

async function countUse(env, id) {
  await env.DB.prepare(
    "INSERT INTO usage (day, provider, count) VALUES (?, ?, 1) ON CONFLICT(day, provider) DO UPDATE SET count = count + 1"
  ).bind(today(), id).run();
}

async function coolingDown(env, id) {
  const row = await env.DB.prepare("SELECT until FROM cooldown WHERE provider = ?").bind(id).first();
  return !!row && row.until > Date.now();
}

async function setCooldown(env, id, retryAfterSeconds) {
  // Use the provider's own retry time if it sent one, otherwise rest 60 s.
  const seconds = Math.min(Math.max(retryAfterSeconds || 60, 10), 24 * 3600);
  await env.DB.prepare(
    "INSERT INTO cooldown (provider, until) VALUES (?, ?) ON CONFLICT(provider) DO UPDATE SET until = excluded.until"
  ).bind(id, Date.now() + seconds * 1000).run();
}

// ---------------------------------------------------------------------------
// 7) Small helpers
// ---------------------------------------------------------------------------
function today() { return new Date().toISOString().slice(0, 10); }
function cleanId(s) { return typeof s === "string" && /^[\w-]{6,64}$/.test(s) ? s : null; }
function safeParse(s) { try { return JSON.parse(s); } catch { return s; } }
function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });
}
function html(body) { return new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8" } }); }

// ---------------------------------------------------------------------------
// 8) Built-in test page (open the Worker URL in a browser)
// ---------------------------------------------------------------------------
// Chat page (open the Worker URL in a browser)
const TEST_PAGE = "<!doctype html>\n<html lang=\"ar\" dir=\"rtl\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\">\n<meta name=\"theme-color\" content=\"#0A1228\">\n<link rel=\"icon\" type=\"image/svg+xml\" href=\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%230F1B3D'/%3E%3Ctext x='32' y='43' text-anchor='middle' font-family='Menlo%2CConsolas%2Cmonospace' font-size='34' font-weight='700' fill='%23FF7A1A'%3E%7B %7D%3C/text%3E%3Crect x='30' y='19' width='4' height='26' rx='1' fill='%23fff'/%3E%3C/svg%3E\"><meta name=\"theme-color\" content=\"#0F1B3D\"><link rel=\"preconnect\" href=\"https://fonts.gstatic.com\" crossorigin><link href=\"https://fonts.googleapis.com/css2?family=Cairo:wght@600;800&display=swap\" rel=\"stylesheet\"><title>Bala Code AI</title>\n<style>\n  :root{\n    --bg:#0A1228; --panel:#0F1B3D; --panel2:#142348; --line:#22336a; --text:#F5F6FA; --muted:#8e9cc4;\n    --orange:#FF7A1A; --green:#1FB866; --bad:#ff6b6b;\n  }\n  *{box-sizing:border-box;-webkit-tap-highlight-color:transparent}\n  html,body{height:100%;margin:0}\n  body{height:100vh;height:100dvh;background:var(--bg);color:var(--text);direction:ltr;display:flex;overflow:hidden;\n       font-family:\"IBM Plex Sans Arabic\",\"Segoe UI\",Tahoma,system-ui,sans-serif}\n  button{font:inherit;color:inherit}\n\n  /* ---------- models panel (left) ---------- */\n  aside{width:300px;flex:0 0 300px;background:var(--panel);border-right:1px solid var(--line);display:flex;flex-direction:column;padding:18px 14px;gap:12px;min-height:0}\n  .brand{display:flex;align-items:center;gap:11px;direction:ltr}\n  .brand svg{width:40px;height:40px;flex:0 0 40px}\n  .brand b{display:block;font-size:17px;letter-spacing:.2px}\n  .brand small{display:block;color:var(--muted);font-size:12px;margin-top:2px}\n  .sect{font-size:11px;letter-spacing:.14em;color:var(--muted);text-transform:uppercase;margin-top:6px}\n  #provs{display:flex;flex-direction:column;gap:2px;overflow:auto;min-height:0;flex:1}\n  .pv{padding:9px 8px;border-radius:8px;transition:background .25s;position:relative;border-left:3px solid transparent}\n  .pv .row1{display:flex;justify-content:space-between;align-items:baseline;gap:8px;font-size:13.5px}\n  .pv .nm{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n  .pv .nm i{font-style:normal;color:var(--muted);font-size:11px;margin-left:6px}\n  .pv .left{font-size:11.5px;color:var(--muted);font-variant-numeric:tabular-nums;white-space:nowrap}\n  .bar{height:3px;border-radius:2px;background:#1b2a5a;margin-top:7px;overflow:hidden}\n  .bar>u{display:block;height:100%;background:var(--text);opacity:.85;transition:width .9s cubic-bezier(.2,.8,.2,1);text-decoration:none}\n  .pv.rest{opacity:.55} .pv.rest .bar>u{background:var(--muted)}\n  .pv.nokey{opacity:.35}\n  .pv.scan{background:#ffffff0d}\n  .pv.live{background:#ff7a1a1f;border-left-color:var(--orange)} .pv.live .bar>u{background:var(--orange)}\n  .pv.fail{background:#ff6b6b18;border-left-color:var(--bad)}\n  .msw{display:inline-flex;border:1px solid var(--line);border-radius:8px;overflow:hidden;direction:ltr;text-transform:none;letter-spacing:0}\n  .msw button{background:none;border:0;padding:4px 10px;cursor:pointer;color:var(--muted);font-size:11.5px}\n  .msw button.on{background:var(--orange);color:#0A1228;font-weight:700}\n  .sect.psh{display:flex;justify-content:space-between;align-items:center}\n  .pv.pick{cursor:pointer} .pv.pick:hover{background:#ffffff12}\n  .pv.sel{background:#ff7a1a26;border-left-color:var(--orange);box-shadow:inset 0 0 0 1px #ff7a1a88}\n  .mhint{font-size:12px;color:var(--muted);margin-top:-4px;direction:rtl;text-align:right}\n  #sheet .sh .msw button{background:none;border:0;border-radius:0;padding:6px 14px;font-size:12.5px}\n  #sheet .sh .msw button.on{background:var(--orange);color:#0A1228;font-weight:700}\n  .zero{margin-top:auto;border-top:1px solid var(--line);padding-top:12px;font-size:12.5px;color:var(--muted);display:flex;justify-content:space-between;align-items:center}\n  .zero b{color:var(--green);font-size:20px;font-weight:700}\n  .stor{border-top:1px solid var(--line);padding-top:10px;font-size:12px;color:var(--muted)}\n  .stor .r{display:flex;justify-content:space-between;gap:8px;margin-bottom:6px}\n  .stor .tr{height:6px;border-radius:99px;background:var(--line);overflow:hidden}\n  .stor .tr u{display:block;height:100%;width:0;background:var(--green);border-radius:99px;transition:width .4s,background .3s}\n\n  /* ---------- chat (center) ---------- */\n  main{flex:1;display:flex;flex-direction:column;min-width:0}\n  header{height:56px;flex:0 0 56px;padding:0 14px;border-bottom:1px solid var(--line);display:flex;align-items:center;gap:8px;direction:ltr}\n  .ib{display:none;width:40px;height:40px;flex:0 0 40px;border-radius:10px;border:1px solid var(--line);background:var(--panel);cursor:pointer;place-items:center;color:var(--text)}\n  .ib svg{width:20px;height:20px}\n  .strip{flex:1;min-width:0;max-width:520px;margin:0 auto;height:42px;border:1px solid var(--line);background:var(--panel);border-radius:10px;padding:0 12px;display:flex;flex-direction:column;justify-content:center;gap:6px;cursor:pointer;text-align:left;color:var(--text);overflow:hidden}\n  .strip .l1{display:flex;align-items:center;gap:8px;font-size:13.5px;color:var(--muted);min-width:0;width:100%}\n  #now{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n  #now b{color:var(--text);font-weight:600}\n  #nowLeft{white-space:nowrap;font-variant-numeric:tabular-nums;font-size:12.5px}\n  .chev{width:13px;height:13px;flex:0 0 13px;opacity:.7}\n  .strip .bar{display:block;width:100%;margin:0;height:3px}\n  .strip .bar>u{background:var(--orange)}\n  .strip.busy .bar>u{width:30%!important;animation:slide 1.1s ease-in-out infinite}\n  @keyframes slide{0%{margin-left:-30%}100%{margin-left:100%}}\n  #chat{flex:1;overflow:auto;padding:22px 0 24px;-webkit-overflow-scrolling:touch}\n  .wrap{max-width:780px;margin:0 auto;padding:0 20px}\n  .empty{text-align:center;margin-top:9vh}\n  .empty svg{width:64px;height:64px;margin-bottom:14px}\n  .empty h2{font-size:30px;margin:0 0 8px}\n  .empty h2 span{color:var(--orange)}\n  .empty p{color:var(--muted);margin:0 0 26px;line-height:1.8}\n  .sugs{display:grid;grid-template-columns:1fr 1fr;gap:10px;max-width:640px;margin:0 auto}\n  .sug{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:14px;text-align:start;cursor:pointer;font-size:14.5px;line-height:1.6}\n  .sug:active,.sug:hover{border-color:var(--orange)}\n  .msg{display:flex;margin:0 0 22px;direction:ltr}\n  .msg.me{justify-content:flex-end}\n  .av{display:none}\n  .body{min-width:0;line-height:1.85;font-size:16.5px;word-wrap:break-word;overflow-wrap:anywhere}\n  .ai .body{flex:1}\n  .me .body{background:var(--panel2);border-radius:20px;padding:10px 16px;max-width:86%;white-space:pre-wrap;line-height:1.7}\n  .rv{opacity:0;transform:translateY(6px);animation:rvin .45s ease forwards}\n  @keyframes rvin{to{opacity:1;transform:none}}\n  .acts{display:flex;gap:4px;margin-top:8px;direction:ltr}\n  .acts button{background:none;border:none;color:var(--muted);cursor:pointer;padding:6px 8px;border-radius:8px;display:flex;align-items:center;gap:6px;font-size:12.5px}\n  .acts button:hover{background:#ffffff10;color:var(--text)}\n  .acts svg{width:16px;height:16px}\n  .body p{margin:0 0 10px} .body p:last-child{margin-bottom:0}\n  .body h2,.body h3,.body h4{margin:16px 0 6px;line-height:1.5} .body h2{font-size:19px} .body h3{font-size:17px} .body h4{font-size:16px}\n  .body ul,.body ol{margin:6px 0 10px;padding:0 24px} .body li{margin:3px 0}\n  .body a{color:var(--orange);text-decoration:underline;text-underline-offset:3px}\n  .body hr{border:0;border-top:1px solid var(--line);margin:14px 0}\n  pre{direction:ltr;text-align:left;background:#060c1f;border:1px solid var(--line);border-radius:10px;padding:14px;overflow:auto;white-space:pre;font:13px/1.6 ui-monospace,Consolas,monospace;margin:10px 0;position:relative}\n  code{direction:ltr;unicode-bidi:embed;background:#060c1f;border-radius:5px;padding:1px 5px;font:13px ui-monospace,Consolas,monospace}\n  pre code{padding:0;background:none}\n  .cp{position:absolute;top:6px;right:6px;background:var(--panel2);border:1px solid var(--line);border-radius:7px;padding:3px 9px;font-size:11px;cursor:pointer;color:var(--muted)}\n  .body img.gen{max-width:100%;border-radius:12px;display:block;margin-top:6px}\n  .body video.gen{width:100%;max-width:100%;border-radius:12px;display:block;margin-top:6px;background:#000}\n  .tb.vid{color:var(--green);border-color:var(--green)}\n  .vwait{color:var(--muted);font-size:14px;direction:rtl}\n  .vcap{direction:rtl;color:var(--muted);font-size:14px;margin-top:8px}\n  .vdl{display:inline-block;margin-top:8px;background:var(--orange);color:#0A1228!important;text-decoration:none!important;border-radius:9px;padding:7px 14px;font-weight:700;font-size:13.5px}\n  /* artifact card inside a message */\n  .art{display:flex;align-items:center;gap:12px;background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:12px 14px;margin:10px 0;direction:rtl}\n  .art:hover{border-color:var(--orange)}\n  .art .ic{flex:0 0 38px;height:38px;border-radius:9px;background:var(--panel2);display:grid;place-items:center;color:var(--orange);font:700 11px ui-monospace,monospace;direction:ltr}\n  .art .tt{flex:1;min-width:0;overflow:hidden}\n  .art .tt b{display:block;font-size:14.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n  .art .tt span{font-size:12px;color:var(--muted)}\n  .art button{background:var(--orange);color:#0A1228;border:none;border-radius:9px;padding:9px 14px;font-weight:700;cursor:pointer;font-size:13.5px}\n  /* trace of switching */\n  .trace{direction:ltr;display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;margin-top:12px;font:12px ui-monospace,Consolas,monospace;color:var(--muted)}\n  .hop{opacity:0;transform:translateX(-6px);transition:all .35s;border-bottom:2px solid transparent;padding:2px 0}\n  .hop.on{opacity:1;transform:none}\n  .hop.x{color:var(--bad);border-color:#ff6b6b55;text-decoration:line-through}\n  .hop.ok{color:var(--orange);border-color:var(--orange)}\n  .arrow{opacity:.5}\n  .thinking{color:var(--muted);font-size:14px;direction:ltr;text-align:left}\n  .thinking span{display:inline-block;animation:blink 1.2s infinite}\n  .thinking span:nth-child(2){animation-delay:.2s}.thinking span:nth-child(3){animation-delay:.4s}\n  @keyframes blink{50%{opacity:.2}}\n  /* composer */\n  .composer{padding:8px 16px calc(14px + env(safe-area-inset-bottom));background:var(--bg);direction:ltr}\n  .box{max-width:780px;margin:0 auto;display:flex;flex-direction:column;gap:4px;background:var(--panel);border:1px solid var(--line);border-radius:22px;padding:10px 10px 8px;transition:border-color .2s}\n  .box:focus-within{border-color:#3a4f94}\n  .box.rec{border-color:var(--orange)}\n  textarea{width:100%;background:none;border:none;outline:none;color:var(--text);font:inherit;font-size:16.5px;resize:none;max-height:190px;min-height:30px;padding:6px 8px;line-height:1.65}\n  .tools{display:flex;align-items:center;gap:6px}\n  .tools .sp{flex:1}\n  .tb{height:38px;padding:0 12px;border-radius:10px;border:1px solid var(--line);background:none;color:var(--muted);font-size:13.5px;cursor:pointer;min-width:42px}\n  .tb.img{color:var(--orange);border-color:var(--orange)}\n  .tb:disabled{opacity:.35}\n  .mic{width:42px;height:42px;border-radius:12px;border:1px solid var(--line);background:var(--panel2);color:var(--text);cursor:pointer;display:grid;place-items:center;flex:0 0 42px}\n  .mic svg{width:20px;height:20px}\n  .mic .st{display:none}\n  .mic.rec{background:var(--orange);color:#0A1228;border-color:var(--orange);animation:pulse 1.1s ease-in-out infinite}\n  .mic.rec .mi{display:none} .mic.rec .st{display:block}\n  @keyframes pulse{0%,100%{box-shadow:0 0 0 0 #ff7a1a88}50%{box-shadow:0 0 0 9px #ff7a1a00}}\n  .send{width:42px;height:42px;border-radius:12px;border:none;background:var(--orange);color:#0A1228;cursor:pointer;display:grid;place-items:center;flex:0 0 42px}\n  .send svg{width:20px;height:20px}\n  .send:disabled{opacity:.35}\n  #recbar{display:none;align-items:center;gap:10px;padding:2px 8px 0;color:var(--orange);font-size:13px;font-variant-numeric:tabular-nums}\n  .box.rec #recbar{display:flex}\n  .rdot{width:9px;height:9px;border-radius:50%;background:var(--orange);animation:blink 1s infinite}\n  #rlang{margin-left:auto;color:var(--muted);font-size:12px}\n  .eq{display:flex;align-items:center;gap:3px;height:16px}\n  .eq b{width:3px;height:100%;background:var(--orange);border-radius:2px;animation:eq .9s ease-in-out infinite}\n  .eq b:nth-child(2){animation-delay:.15s}.eq b:nth-child(3){animation-delay:.3s}.eq b:nth-child(4){animation-delay:.45s}.eq b:nth-child(5){animation-delay:.6s}\n  @keyframes eq{0%,100%{transform:scaleY(.25)}50%{transform:scaleY(1)}}\n  .foot{max-width:780px;margin:7px auto 0;text-align:center;color:var(--muted);font-size:11.5px}\n\n  /* ---------- canvas (right) ---------- */\n  #canvas{display:none;width:46%;max-width:760px;flex:0 0 46%;background:var(--panel);border-left:1px solid var(--line);flex-direction:column;min-width:0;direction:rtl}\n  #canvas.on{display:flex}\n  .chead{display:flex;align-items:center;gap:8px;padding:10px 14px;border-bottom:1px solid var(--line)}\n  .chead .ct{flex:1;min-width:0;font-weight:700;font-size:14.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n  .chead button{background:var(--panel2);border:1px solid var(--line);border-radius:9px;padding:8px 12px;font-size:13px;cursor:pointer;white-space:nowrap}\n  .chead button.main{background:var(--orange);color:#0A1228;border-color:var(--orange);font-weight:700}\n  #cbody{flex:1;min-height:0;position:relative;background:#fff}\n  #cbody iframe{width:100%;height:100%;border:0;background:#fff;display:block}\n  #cbody pre{margin:0;height:100%;border:0;border-radius:0;background:#060c1f;color:var(--text);padding:16px}\n\n  /* projects */\n  #projs{display:flex;flex-direction:column;gap:2px;overflow:auto;max-height:34%;min-height:60px}\n  .prj{display:flex;align-items:center;gap:6px;padding:9px 8px;border-radius:8px;cursor:pointer;border-left:3px solid transparent;font-size:14px;direction:rtl}\n  .prj:hover{background:#ffffff0d}\n  .prj.on{background:#ff7a1a1f;border-left-color:var(--orange)}\n  .prj .pn{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;unicode-bidi:plaintext;text-align:start}\n  .prj .px{background:none;border:none;color:var(--muted);cursor:pointer;padding:4px 6px;font-size:14px}\n  .prj .px:hover{color:var(--text)}\n  .newp{background:var(--orange);color:#0A1228;border:none;border-radius:9px;padding:9px 12px;font-weight:700;cursor:pointer;font-size:14px;text-align:center}\n  .psh{display:flex;justify-content:space-between;align-items:center;gap:8px}\n  #psheet{position:fixed;inset:0;z-index:41;display:none;background:#0A1228cc}\n  #psheet.on{display:block}\n  #psheet .sb{position:absolute;left:0;right:0;bottom:0;max-height:82dvh;background:var(--panel);border-top:1px solid var(--line);border-radius:18px 18px 0 0;padding:16px 14px calc(18px + env(safe-area-inset-bottom));display:flex;flex-direction:column;gap:10px}\n  #psheet .sh{display:flex;justify-content:space-between;align-items:center}\n  #psheet .sh button.cl{background:var(--panel2);border:1px solid var(--line);border-radius:9px;padding:7px 12px;cursor:pointer}\n  #plist2{overflow:auto;display:flex;flex-direction:column;gap:2px;max-height:55dvh}\n  /* ---------- gate + sheet ---------- */\n  #gate{position:fixed;inset:0;background:#0A1228f2;display:none;align-items:center;justify-content:center;z-index:60;padding:20px}\n  #gate.on{display:flex}\n  .gbox{width:100%;max-width:380px;background:var(--panel);border:1px solid var(--line);border-radius:18px;padding:26px;display:flex;flex-direction:column;gap:12px;text-align:center;direction:rtl}\n  .gbox svg{width:58px;height:58px;margin:0 auto}\n  .gbox h3{margin:0;font-size:20px}\n  .gbox p{margin:0;color:var(--muted);font-size:13.5px;line-height:1.7}\n  .gbox input{background:var(--bg);border:1px solid var(--line);color:var(--text);border-radius:10px;padding:13px;font:inherit;font-size:16px;direction:ltr;text-align:left}\n  .gbox button{background:var(--orange);color:#0A1228;border:none;border-radius:10px;padding:13px;font-size:16px;font-weight:700;cursor:pointer}\n  #gerr{color:var(--bad);font-size:13px;min-height:18px}\n  #sheet{position:fixed;inset:0;z-index:40;display:none;background:#0A1228cc}\n  #sheet.on{display:block}\n  #sheet .sb{position:absolute;left:0;right:0;bottom:0;max-height:88dvh;background:var(--panel);border-top:1px solid var(--line);border-radius:18px 18px 0 0;padding:16px 14px calc(16px + env(safe-area-inset-bottom));display:flex;flex-direction:column;gap:12px;direction:ltr}\n  #sheet .sh{display:flex;justify-content:space-between;align-items:center}\n  #sheet .sh b{font-size:16px}\n  #sheet .sh button{background:var(--panel2);border:1px solid var(--line);border-radius:9px;padding:7px 12px;cursor:pointer}\n  #provs2{overflow:auto;display:flex;flex-direction:column;gap:8px;min-height:0;-webkit-overflow-scrolling:touch}\n  .tot{background:var(--bg);border:1px solid var(--line);border-radius:12px;padding:12px 14px;--gap:var(--bg)}\n  .tot .big{font-size:28px;font-weight:700;font-variant-numeric:tabular-nums;line-height:1.1}\n  .tot .big small{font-size:12.5px;color:var(--muted);font-weight:400;margin-left:8px}\n  .pv.big{background:var(--bg);border:1px solid var(--line);border-left:3px solid transparent;padding:11px 12px;border-radius:12px;--gap:var(--bg)}\n  .pv.big.live{border-left-color:var(--orange)} .pv.big.fail{border-left-color:var(--bad)}\n  .pv.big .row1{font-size:14.5px;align-items:center}\n  .pv.big .left{font-size:12.5px} .pv.big .left b{color:var(--text);font-size:15px}\n  .pv.big .sub{display:flex;justify-content:space-between;font-size:11.5px;color:var(--muted);margin-top:7px}\n  .big .bar,.tot .bar{height:10px;border-radius:3px;position:relative;margin-top:9px}\n  .big .bar>u,.tot .bar>u{border-radius:0}\n  .big .bar::after,.tot .bar::after{content:\"\";position:absolute;inset:0;background:repeating-linear-gradient(90deg,transparent 0,transparent calc(10% - 2px),var(--gap) calc(10% - 2px),var(--gap) 10%)}\n  .pv.low .bar>u{background:var(--orange)} .pv.crit .bar>u{background:var(--bad)}\n  @media(min-width:901px){#sheet .sb{left:50%;right:auto;bottom:auto;top:9vh;width:500px;transform:translateX(-50%);border:1px solid var(--line);border-radius:18px;max-height:82vh}}\n\n  @media(max-width:900px){\n    aside{display:none}\n    .ib{display:grid}\n    .strip{margin:0}\n    header{padding:0 10px}\n    .wrap{padding:0 14px}\n    .sugs{grid-template-columns:1fr}\n    .empty{margin-top:5vh} .empty h2{font-size:25px}\n    .composer{padding:6px 10px calc(10px + env(safe-area-inset-bottom))}\n    .foot{display:none}\n    #canvas.on{position:fixed;inset:0;width:100%;max-width:none;z-index:30}\n    .chead{padding-top:calc(10px + env(safe-area-inset-top))}\n  }\n</style>\n</head>\n<body>\n<svg width=\"0\" height=\"0\" style=\"position:absolute\"><defs>\n  <symbol id=\"logo\" viewBox=\"0 0 64 64\">\n    <rect width=\"64\" height=\"64\" rx=\"15\" fill=\"#0F1B3D\"/>\n    <rect x=\"1.5\" y=\"1.5\" width=\"61\" height=\"61\" rx=\"13.5\" fill=\"none\" stroke=\"#22336a\" stroke-width=\"1.5\"/>\n    <path d=\"M23 15c-5 0-6 3-6 7v4c0 3-1.5 5-4.5 6 3 1 4.500 3 4.500 6v4c0 4 1 7 6 7\" fill=\"none\" stroke=\"#FF7A1A\" stroke-width=\"4.5\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/>\n    <path d=\"M41 15c5 0 6 3 6 7v4c0 3 1.500 5 4.500 6-3 1-4.500 3-4.500 6v4c0 4-1 7-6 7\" fill=\"none\" stroke=\"#FF7A1A\" stroke-width=\"4.5\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/>\n    <rect x=\"30.5\" y=\"22\" width=\"3.200\" height=\"20\" rx=\"1.200\" fill=\"#F5F6FA\"/>\n  </symbol>\n</defs></svg>\n\n<div id=\"gate\"><div class=\"gbox\">\n  <svg><use href=\"#logo\"/></svg>\n  <h3>Bala Code AI</h3>\n  <p>اكتب مفتاح الدخول مرة وحدة، وبينحفظ على جهازك</p>\n  <input id=\"gkey\" type=\"password\" placeholder=\"GATEWAY_KEY\" autocomplete=\"off\">\n  <div id=\"gerr\"></div>\n  <button id=\"gbtn\">دخول</button>\n</div></div>\n\n<aside>\n  <div class=\"brand\"><svg><use href=\"#logo\"/></svg><div><b>Bala Code AI</b><small>بلا كود</small></div></div>\n  <button class=\"newp\" id=\"newp\">+ مشروع جديد</button>\n  <div class=\"sect\">Projects</div>\n  <div id=\"projs\"></div>\n  <div class=\"sect psh\"><span>Models · live</span><span class=\"msw\"><button data-m=\"0\">Auto</button><button data-m=\"1\">Manual</button></span></div>\n  <div id=\"provs\"></div>\n  <div class=\"stor\" id=\"stor\" title=\"R2\"><div class=\"r\"><span>التخزين (فيديو وصور)</span><span id=\"stxt\" dir=\"ltr\">…</span></div><div class=\"tr\"><u id=\"sbar\"></u></div><div id=\"swarn\" style=\"margin-top:6px;color:#ef4444;display:none\"></div></div>\n  <div class=\"zero\"><span id=\"day\"></span><span>التكلفة <b>$0</b></span></div>\n</aside>\n\n<main>\n  <header>\n    <button class=\"ib\" id=\"pbtn\" title=\"Projects\"><svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\"><path d=\"M4 7h16M4 12h16M4 17h10\"/></svg></button>\n    <button class=\"strip\" id=\"strip\" type=\"button\">\n      <span class=\"l1\"><span id=\"now\">Auto</span><span id=\"nowLeft\"></span><svg class=\"chev\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2.4\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M6 9l6 6 6-6\"/></svg></span>\n      <span class=\"bar\"><u id=\"nowBar\" style=\"width:100%\"></u></span>\n    </button>\n    <button class=\"ib\" id=\"nbtn\" title=\"New project\"><svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\"><path d=\"M12 5v14M5 12h14\"/></svg></button>\n  </header>\n  <div id=\"chat\"><div class=\"wrap\" id=\"log\">\n    <div class=\"empty\" id=\"empty\">\n      <svg><use href=\"#logo\"/></svg>\n      <h2>Bala Code <span>AI</span></h2>\n      <p>ذكاء اصطناعي مجاني، وإذا وقف نموذج بيكمّل اللي بعده نفس المحادثة</p>\n      <div class=\"sugs\">\n        <button class=\"sug\">اكتبلي سيرة ذاتية بصيغة PDF لمهندس برمجيات</button>\n        <button class=\"sug\">Write a Python function that sorts a list of names</button>\n        <button class=\"sug\">ارسم: مدينة مستقبلية فوق الغيوم وقت الغروب</button>\n        <button class=\"sug\">اعملي فيديو: قطة بتلعب بكرة صوف بشمس العصر</button>\n      </div>\n    </div>\n  </div></div>\n  <div class=\"composer\">\n    <div class=\"box\" id=\"box\">\n      <div id=\"recbar\"><i class=\"rdot\"></i><span id=\"rtime\">0:00</span><span class=\"eq\"><b></b><b></b><b></b><b></b><b></b></span><span id=\"rlang\"></span></div>\n      <div id=\"attprev\" style=\"display:none;align-items:center;gap:8px;padding:4px 8px 0\"><img id=\"attimg\" style=\"width:52px;height:52px;object-fit:cover;border-radius:8px\"><span id=\"attname\" style=\"flex:1;min-width:0;font-size:12.5px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap\"></span><button id=\"attx\" style=\"background:none;border:1px solid var(--line);border-radius:8px;color:var(--muted);cursor:pointer;padding:4px 9px\">×</button></div>\n      <textarea id=\"q\" dir=\"auto\" rows=\"1\" placeholder=\"اسأل أي إشي…\"></textarea>\n      <div class=\"tools\">\n        <button class=\"tb\" id=\"mode\" title=\"Text / Image / Video\">نص</button>\n        <button class=\"tb\" id=\"attach\" title=\"إرفاق صورة\">📎</button>\n        <input type=\"file\" id=\"file\" accept=\"image/*,.pdf,.txt,.md,.csv,.json,.docx,.xlsx,.xls,.pptx,.html,.htm,.css,.js,.ts,.xml,.log\" style=\"display:none\">\n        <span class=\"sp\"></span>\n        <button class=\"tb\" id=\"lang\" title=\"لغة الصوت\">EN</button>\n        <button class=\"mic\" id=\"mic\" title=\"تسجيل صوت\"><svg class=\"mi\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><rect x=\"9\" y=\"3\" width=\"6\" height=\"11\" rx=\"3\"/><path d=\"M5 11a7 7 0 0 0 14 0M12 18v3\"/></svg><svg class=\"st\" viewBox=\"0 0 24 24\" fill=\"currentColor\"><rect x=\"6\" y=\"6\" width=\"12\" height=\"12\" rx=\"2\"/></svg></button>\n        <button class=\"send\" id=\"send\" title=\"Send\"><svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2.6\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M12 19V5M5 12l7-7 7 7\"/></svg></button>\n      </div>\n    </div>\n    <div class=\"foot\">Gemini · Groq · OpenRouter · NVIDIA · Cloudflare · Kilo · LTX</div>\n  </div>\n</main>\n\n<section id=\"canvas\">\n  <div class=\"chead\">\n    <div class=\"ct\" id=\"ctitle\"></div>\n    <button id=\"cpdf\" class=\"main\">PDF</button>\n    <button id=\"cdl\">تحميل</button>\n    <button id=\"ccopy\">نسخ</button>\n    <button id=\"cclose\">إغلاق</button>\n  </div>\n  <div id=\"cbody\"></div>\n</section>\n\n<div id=\"psheet\"><div class=\"sb\">\n  <div class=\"sh\"><b>المشاريع</b><button class=\"cl\" id=\"pclose\">إغلاق</button></div>\n  <button class=\"newp\" id=\"newp2\">+ مشروع جديد</button>\n  <div id=\"plist2\"></div>\n</div></div>\n\n<div id=\"sheet\"><div class=\"sb\">\n  <div class=\"sh\"><b>Models · live</b><span class=\"msw\"><button data-m=\"0\">Auto</button><button data-m=\"1\">Manual</button></span><button id=\"sclose\">إغلاق</button></div>\n  <div class=\"mhint\" id=\"mhint\"></div>\n  <div class=\"tot\" id=\"tot\"></div>\n  <div id=\"provs2\"></div>\n</div></div>\n\n<script>\nvar NAMES={\n  \"gemma\":[\"Gemma 4 31B\",\"Google\"],\n  \"groq\":[\"GPT-OSS 120B\",\"Groq\"],\n  \"gemini-lite\":[\"Gemini Flash-Lite\",\"Google\"],\n  \"gemini-flash\":[\"Gemini Flash\",\"Google\"],\n  \"or-coder\":[\"Nemotron Ultra\",\"OpenRouter\"],\n  \"or-gemma\":[\"Gemma 4 31B\",\"OpenRouter\"],\n  \"cf-gemma\":[\"Gemma 4 26B\",\"Cloudflare\"],\n  \"cf-coder\":[\"Qwen Coder 32B\",\"Cloudflare\"],\n  \"nvidia\":[\"Nemotron Lightning\",\"NVIDIA\"],\n  \"kilo\":[\"Kilo Auto\",\"Kilo\"],\n  \"gemini-4\":[\"Gemini 4 Hydrogen\",\"Google\"],\n  \"groq-qwen\":[\"Qwen3.8 27B\",\"Groq\"],\n  \"cf-kimi\":[\"Kimi K2.6\",\"Cloudflare\"],\n  \"cf-image\":[\"FLUX.1 schnell\",\"Cloudflare\"],\n  \"ltx-video\":[\"LTX-Video\",\"Lightricks\"],\n  \"gemini-tts\":[\"Gemini TTS\",\"Google\"]\n};\nfunction nm(id){return (NAMES[id]||[id,\"\"])[0]}\nfunction $(id){return document.getElementById(id)}\nvar MANUAL=false, MAN=null; try{ MANUAL=localStorage.getItem(\"bala_manual\")===\"1\"; MAN=localStorage.getItem(\"bala_model\")||null }catch(e){}\nvar shown=false, session=null, PROJ=[], imgMode=false, vidMode=false, busy=false, STAT={}, scanTimer=null;\nvar FENCE=String.fromCharCode(96,96,96), TICK=String.fromCharCode(96);\n\n/* ---------- key gate ---------- */\nvar KEY=\"\";\ntry{ KEY=localStorage.getItem(\"bala_key\")||\"\"; }catch(e){}\nfunction gate(msg){ $(\"gerr\").textContent=msg||\"\"; $(\"gate\").classList.add(\"on\"); setTimeout(function(){$(\"gkey\").focus()},50); }\nfunction unlock(){\n  var v=$(\"gkey\").value.trim(); if(!v){$(\"gerr\").textContent=\"اكتب المفتاح\";return}\n  KEY=v; try{localStorage.setItem(\"bala_key\",KEY)}catch(e){}\n  $(\"gate\").classList.remove(\"on\"); $(\"gkey\").value=\"\"; refresh(); loadProjects();\n}\n$(\"gbtn\").onclick=unlock;\n$(\"gkey\").addEventListener(\"keydown\",function(e){if(e.key===\"Enter\")unlock()});\nif(!KEY) gate();\n\n/* ---------- text helpers ---------- */\nfunction esc(s){return String(s).replace(/[&<>\"]/g,function(c){return {\"&\":\"&amp;\",\"<\":\"&lt;\",\">\":\"&gt;\",'\"':\"&quot;\"}[c]})}\nfunction fmt(n){return Number(n).toLocaleString(\"en-US\")}\n\n/* ---------- artifacts ---------- */\nvar ARTS=[];\nvar EXT={javascript:\"js\",js:\"js\",python:\"py\",py:\"py\",html:\"html\",css:\"css\",json:\"json\",sql:\"sql\",bash:\"sh\",sh:\"sh\",ts:\"ts\",typescript:\"ts\",java:\"java\",c:\"c\",cpp:\"cpp\",go:\"go\",php:\"php\",ruby:\"rb\",rust:\"rs\",markdown:\"md\",md:\"md\",xml:\"xml\",yaml:\"yml\",csv:\"csv\"};\nfunction addArt(lang,code){\n  var l=(lang||\"\").toLowerCase(), isDoc=(l===\"html\"||/^\\s*<!doctype html|^\\s*<html/i.test(code));\n  var ext=isDoc?\"html\":(EXT[l]||\"txt\"), title=\"\";\n  if(isDoc){var t=code.match(/<title[^>]*>([^<]{1,80})<\\/title>/i); title=t?t[1].trim():\"\"}\n  if(!title) title=isDoc?\"مستند\":(\"code.\"+ext);\n  ARTS.push({doc:isDoc,ext:ext,title:title,code:code});\n  return ARTS.length-1;\n}\nfunction artCard(i){\n  var a=ARTS[i];\n  return '<div class=\"art\"><div class=\"ic\">'+(a.doc?\"PDF\":a.ext.toUpperCase())+'</div><div class=\"tt\"><b>'+esc(a.title)+'</b><span>'+(a.doc?\"مستند جاهز للعرض والتحميل\":\"ملف كود\")+'</span></div><button data-art=\"'+i+'\">فتح</button></div>';\n}\nvar curArt=-1;\nfunction openArt(i){\n  var a=ARTS[i]; if(!a)return; curArt=i;\n  $(\"ctitle\").textContent=a.title+(a.doc?\"\":\"\");\n  var b=$(\"cbody\"); b.innerHTML=\"\";\n  if(a.doc){\n    var f=document.createElement(\"iframe\"); f.id=\"cframe\"; f.setAttribute(\"sandbox\",\"allow-same-origin allow-modals\"); f.srcdoc=a.code; b.appendChild(f);\n    $(\"cpdf\").style.display=\"\";\n  }else{\n    var p=document.createElement(\"pre\"); var c=document.createElement(\"code\"); c.textContent=a.code; p.appendChild(c); b.appendChild(p);\n    $(\"cpdf\").style.display=\"none\";\n  }\n  $(\"cdl\").textContent=a.doc?\"تحميل HTML\":\"تحميل\";\n  $(\"canvas\").classList.add(\"on\");\n}\nfunction closeArt(){ $(\"canvas\").classList.remove(\"on\"); $(\"cbody\").innerHTML=\"\"; curArt=-1; }\nfunction download(name,text,type){\n  var blob=new Blob([text],{type:type||\"text/plain\"}), u=URL.createObjectURL(blob), a=document.createElement(\"a\");\n  a.href=u; a.download=name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(function(){URL.revokeObjectURL(u)},4000);\n}\nfunction slug(s){return (s||\"file\").replace(/[^\\w\\u0600-\\u06FF]+/g,\"-\").replace(/^-|-$/g,\"\").slice(0,40)||\"file\"}\n$(\"cclose\").onclick=closeArt;\n$(\"cdl\").onclick=function(){var a=ARTS[curArt]; if(a) download(slug(a.title)+\".\"+a.ext,a.code,a.doc?\"text/html\":\"text/plain\")};\n$(\"ccopy\").onclick=function(){var a=ARTS[curArt]; if(!a)return; var b=this; try{navigator.clipboard.writeText(a.code).then(function(){b.textContent=\"تم\";setTimeout(function(){b.textContent=\"نسخ\"},1200)})}catch(e){}};\n$(\"cpdf\").onclick=function(){var f=$(\"cframe\"); if(f&&f.contentWindow){try{f.contentWindow.focus();f.contentWindow.print()}catch(e){}}};\n\n/* ---------- markdown-lite ---------- */\nfunction inline(s){\n  s=esc(s);\n  s=s.replace(new RegExp(TICK+\"([^\"+TICK+\"\\\\n]+)\"+TICK,\"g\"),\"<code>$1</code>\");\n  s=s.replace(/\\*\\*([^*\\n]+)\\*\\*/g,\"<b>$1</b>\");\n  s=s.replace(/\\[([^\\]\\n]+)\\]\\((https?:\\/\\/[^)\\s]+)\\)/g,'<a href=\"$2\" target=\"_blank\" rel=\"noopener\">$1</a>');\n  return s;\n}\nfunction block(t){\n  var lines=t.split(\"\\n\"), out=\"\", list=null, para=[];\n  function flushP(){ if(para.length){ out+='<p dir=\"auto\">'+para.join(\"<br>\")+\"</p>\"; para=[] } }\n  function flushL(){ if(list){ out+=\"</\"+list+\">\"; list=null } }\n  lines.forEach(function(ln){\n    var m;\n    if(!ln.trim()){ flushP(); flushL(); return }\n    if((m=ln.match(/^\\s{0,3}(#{1,4})\\s+(.*)$/))){ flushP(); flushL(); var lv=Math.min(4,Math.max(2,m[1].length+1)); out+=\"<h\"+lv+' dir=\"auto\">'+inline(m[2])+\"</h\"+lv+\">\"; return }\n    if(/^\\s*([-*_])\\1{2,}\\s*$/.test(ln)){ flushP(); flushL(); out+=\"<hr>\"; return }\n    if((m=ln.match(/^\\s*[-*•]\\s+(.*)$/))){ flushP(); if(list!==\"ul\"){flushL(); out+='<ul dir=\"auto\">'; list=\"ul\"} out+='<li dir=\"auto\">'+inline(m[1])+\"</li>\"; return }\n    if((m=ln.match(/^\\s*(\\d+)[.)]\\s+(.*)$/))){ flushP(); if(list!==\"ol\"){flushL(); out+='<ol dir=\"auto\">'; list=\"ol\"} out+='<li dir=\"auto\" value=\"'+m[1]+'\">'+inline(m[2])+\"</li>\"; return }\n    flushL(); para.push(inline(ln));\n  });\n  flushP(); flushL(); return out;\n}\nfunction render(t){\n  var parts=t.split(FENCE), out=\"\";\n  for(var i=0;i<parts.length;i++){\n    if(i%2){\n      var m=parts[i].match(/^([a-zA-Z0-9+#-]*)\\n/), lang=m?m[1]:\"\", code=parts[i].replace(/^[a-zA-Z0-9+#-]*\\n/,\"\").replace(/\\n$/,\"\");\n      var isDoc=(lang.toLowerCase()===\"html\"&&code.length>150)||/^\\s*<!doctype html/i.test(code);\n      if(isDoc||code.split(\"\\n\").length>=14){ out+=artCard(addArt(lang,code)) }\n      else out+='<pre><button class=\"cp\">نسخ</button><code>'+esc(code)+'</code></pre>';\n    }else out+=block(parts[i]);\n  }\n  return out;\n}\nvar AUTO=-1;\nfunction autoOpen(html){ var m=html.match(/data-art=\"(\\d+)\"/); if(m) openArt(parseInt(m[1],10)); }\n\n/* ---------- chat plumbing ---------- */\nfunction add(cls,html){\n  var e=$(\"empty\"); if(e) e.remove();\n  var m=document.createElement(\"div\"); m.className=\"msg \"+cls;\n  m.innerHTML='<div class=\"body\"'+(cls===\"me\"?' dir=\"auto\"':'')+'>'+html+'</div>';\n  $(\"log\").appendChild(m); $(\"chat\").scrollTop=$(\"chat\").scrollHeight; return m;\n}\nvar CPY='<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><rect x=\"9\" y=\"9\" width=\"11\" height=\"11\" rx=\"2\"/><path d=\"M5 15V6a2 2 0 0 1 2-2h9\"/></svg>';\nfunction finishAI(m,raw){\n  var a=document.createElement(\"div\"); a.className=\"acts\"; a.innerHTML='<button type=\"button\">'+CPY+'<span>نسخ</span></button>';\n  a.firstChild.onclick=function(){ try{navigator.clipboard.writeText(raw)}catch(e){} var s=this.querySelector(\"span\"); s.textContent=\"تم\"; setTimeout(function(){s.textContent=\"نسخ\"},1400) };\n  m.querySelector(\".body\").appendChild(a);\n}\nfunction reveal(b){ var k=b.children; for(var i=0;i<k.length;i++){ k[i].classList.add(\"rv\"); k[i].style.animationDelay=Math.min(i*110,1300)+\"ms\" } }\n$(\"log\").addEventListener(\"click\",function(e){\n  var t=e.target;\n  if(t.getAttribute&&t.getAttribute(\"data-art\")!==null){ openArt(parseInt(t.getAttribute(\"data-art\"),10)); return }\n  if(t.classList&&t.classList.contains(\"cp\")){ var c=t.parentNode.querySelector(\"code\").textContent; try{navigator.clipboard.writeText(c)}catch(x){} t.textContent=\"تم\"; setTimeout(function(){t.textContent=\"نسخ\"},1200) }\n});\n\n/* ---------- providers panel (desktop list + phone sheet) ---------- */\nfunction pctOf(p){ var left=Math.max(0,p.dailyLimit-p.usedToday); return {left:left,pct:(p.hasKey&&p.dailyLimit)?Math.max(0,Math.min(100,left/p.dailyLimit*100)):0} }\nfunction rowHTML(p,big){\n  var x=pctOf(p), prov=(NAMES[p.id]||[\"\",\"\"])[1];\n  var h='<div class=\"row1\"><span class=\"nm\">'+nm(p.id)+'<i>'+prov+'</i></span><span class=\"left\">'+(p.hasKey?(big?'<b>'+fmt(x.left)+'</b> / '+fmt(p.dailyLimit)+' left':fmt(x.left)+' left'):\"no key\")+'</span></div><div class=\"bar\"><u style=\"width:'+x.pct+'%\"></u></div>';\n  if(big){ var s=!p.hasKey?\"no key\":(p.coolingDownSeconds>0?\"resting \"+Math.ceil(p.coolingDownSeconds)+\"s\":\"ready\"); h+='<div class=\"sub\"><span>'+s+'</span><span>'+(p.hasKey?Math.round(x.pct)+\"% left\":\"\")+'</span></div>' }\n  return h;\n}\nfunction drawProvs(s){\n  var tl=0, tm=0;\n  [\"provs\",\"provs2\"].forEach(function(box){\n    var big=(box===\"provs2\"), c=$(box); c.innerHTML=\"\";\n    s.providers.forEach(function(p){\n      var st=!p.hasKey?\"nokey\":(p.coolingDownSeconds>0?\"rest\":\"ready\"), x=pctOf(p);\n      var lv=p.hasKey?(x.pct<8?\" crit\":(x.pct<25?\" low\":\"\")):\"\";\n      var d=document.createElement(\"div\"); d.className=\"pv \"+st+lv+(big?\" big\":\"\")+(MANUAL&&p.hasKey?\" pick\":\"\")+(MANUAL&&p.id===MAN?\" sel\":\"\"); d.dataset.id=p.id; d.innerHTML=rowHTML(p,big); c.appendChild(d);\n      if(big&&p.hasKey){ tl+=x.left; tm+=p.dailyLimit }\n    });\n    var il=s.imagesLimit||100, ileft=Math.max(0,il-(s.imagesToday||0)), ip=ileft/il*100;\n    var d=document.createElement(\"div\"); d.className=\"pv ready\"+(ip<8?\" crit\":(ip<25?\" low\":\"\"))+(big?\" big\":\"\"); d.dataset.id=\"cf-image\";\n    d.innerHTML='<div class=\"row1\"><span class=\"nm\">FLUX.1 schnell<i>Cloudflare · images</i></span><span class=\"left\">'+(big?'<b>'+ileft+'</b> / '+il+' left':ileft+' left')+'</span></div><div class=\"bar\"><u style=\"width:'+ip+'%\"></u></div>'+(big?'<div class=\"sub\"><span>images · shared Cloudflare quota</span><span>'+Math.round(ip)+'% left</span></div>':'');\n    c.appendChild(d);\n    if(s.video&&s.video.hasKey){ var v=s.video, vl=Math.max(0,v.dailyLimit-v.usedToday); var e2=document.createElement(\"div\"); e2.className=\"pv \"+(v.hasKey?\"ready\":\"nokey\")+(big?\" big\":\"\"); e2.dataset.id=\"ltx-video\";\n      e2.innerHTML='<div class=\"row1\"><span class=\"nm\">LTX-Video<i>Lightricks · video</i></span><span class=\"left\">'+(!v.hasKey?\"no key\":(big?'<b>'+vl+'</b> / '+v.dailyLimit+' left':vl+' left'))+'</span></div><div class=\"bar\"><u style=\"width:'+(v.hasKey?vl/v.dailyLimit*100:0)+'%\"></u></div>';\n      c.appendChild(e2); }\n    if(s.voice&&s.voice.hasKey){ var vo=s.voice, vol=Math.max(0,vo.dailyLimit-vo.usedToday); var e3=document.createElement(\"div\"); e3.className=\"pv ready\"+(big?\" big\":\"\"); e3.dataset.id=\"gemini-tts\";\n      e3.innerHTML='<div class=\"row1\"><span class=\"nm\">Gemini TTS<i>Google · voice</i></span><span class=\"left\">'+(big?'<b>'+vol+'</b> / '+vo.dailyLimit+' left':vol+' left')+'</span></div><div class=\"bar\"><u style=\"width:'+(vol/vo.dailyLimit*100)+'%\"></u></div>';\n      c.appendChild(e3); }\n  });\n  $(\"tot\").innerHTML='<div class=\"big\">'+fmt(tl)+'<small>of '+fmt(tm)+' requests left today</small></div><div class=\"bar\"><u style=\"width:'+(tm?tl/tm*100:0)+'%\"></u></div>';\n  $(\"day\").textContent=s.day||\"\";\n  drawSw();\n  if(!shown){\n    var mp=MANUAL&&MAN&&s.providers.filter(function(p){return p.id===MAN})[0];\n    if(mp){ var mx=pctOf(mp); setNow(\"Manual · <b>\"+nm(MAN)+\"</b>\",fmt(mx.left)+\" left\",mx.pct) }\n    else { var rd=s.providers.filter(function(p){return p.hasKey&&!(p.coolingDownSeconds>0)}).length; setNow(\"Auto · <b>\"+rd+\"</b> models ready\",fmt(tl)+\" left\",tm?tl/tm*100:0) }\n  }\n}\nfunction rows(id){return document.querySelectorAll('.pv[data-id=\"'+id+'\"]')}\nfunction flash(id,cls){rows(id).forEach(function(r){r.classList.add(cls); setTimeout(function(){r.classList.remove(cls)},cls===\"live\"?3000:1500)})}\nfunction scanStart(){\n  scanStop();\n  var ids=(STAT.providers||[]).filter(function(p){return p.hasKey&&!(p.coolingDownSeconds>0)}).map(function(p){return p.id}), i=0;\n  if(!ids.length) return;\n  scanTimer=setInterval(function(){\n    document.querySelectorAll(\".pv.scan\").forEach(function(r){r.classList.remove(\"scan\")});\n    rows(ids[i%ids.length]).forEach(function(r){r.classList.add(\"scan\")}); i++;\n  },420);\n}\nfunction scanStop(){ if(scanTimer){clearInterval(scanTimer);scanTimer=null} document.querySelectorAll(\".pv.scan\").forEach(function(r){r.classList.remove(\"scan\")}) }\nfunction setNow(html,leftTxt,pct){\n  $(\"now\").innerHTML=html; $(\"nowLeft\").textContent=leftTxt||\"\";\n  if(typeof pct===\"number\") $(\"nowBar\").style.width=pct+\"%\";\n}\nfunction nowFor(id){\n  shown=true;\n  var p=(STAT.providers||[]).filter(function(x){return x.id===id})[0];\n  if(!p){ if(id===\"cf-image\"){ var il2=STAT.imagesLimit||100, l2=Math.max(0,il2-(STAT.imagesToday||0)); setNow(\"<b>\"+nm(id)+\"</b>\",l2+\" left\",l2/il2*100) } if(id===\"ltx-video\"&&STAT.video) setNow(\"<b>\"+nm(id)+\"</b>\",(STAT.video.dailyLimit-STAT.video.usedToday)+\" left\",100); return }\n  var x=pctOf(p);\n  setNow(\"<b>\"+nm(id)+\"</b>\",fmt(x.left)+\" left\",x.pct);\n}\nfunction trace(m,tried,winner){\n  var t=document.createElement(\"div\"); t.className=\"trace\"; m.querySelector(\".body\").appendChild(t);\n  var hops=[];\n  (tried||[]).forEach(function(x){ if(x.skipped===\"no key\")return; hops.push({id:x.id,ok:false,why:x.error||x.skipped}); });\n  hops.push({id:winner,ok:true});\n  hops.forEach(function(h,i){\n    setTimeout(function(){\n      if(i){var a=document.createElement(\"span\");a.className=\"arrow\";a.textContent=\"→\";t.appendChild(a)}\n      var s=document.createElement(\"span\"); s.className=\"hop \"+(h.ok?\"ok\":\"x\");\n      s.textContent=nm(h.id)+(h.ok?\" ✓\":\" (\"+h.why+\")\"); t.appendChild(s);\n      requestAnimationFrame(function(){s.classList.add(\"on\")});\n      flash(h.id,h.ok?\"live\":\"fail\");\n      if(h.ok) nowFor(h.id); else setNow(\"switching… <b>\"+nm(h.id)+\"</b> \"+h.why,\"\",0);\n      $(\"chat\").scrollTop=$(\"chat\").scrollHeight;\n    },i*650);\n  });\n  return hops.length*650;\n}\nasync function call(path,body,method){\n  var r=await fetch(path,{method:method||\"POST\",headers:{\"Content-Type\":\"application/json\",\"Authorization\":\"Bearer \"+KEY},body:body?JSON.stringify(body):undefined});\n  if(r.status===401){ KEY=\"\"; try{localStorage.removeItem(\"bala_key\")}catch(e){} gate(\"المفتاح غير صحيح\"); throw new Error(\"auth\"); }\n  return r.json();\n}\nasync function refresh(){\n  if(!KEY)return;\n  try{ var s=await call(\"/status\",null,\"GET\"); if(!s.providers)return; STAT=s; drawProvs(s); }catch(e){}\n}\n\n/* ---------- auto / manual model choice ---------- */\nfunction drawSw(){\n  document.querySelectorAll(\".msw button\").forEach(function(b){ b.classList.toggle(\"on\",(b.dataset.m===\"1\")===MANUAL) });\n  var h=$(\"mhint\"); if(h) h.textContent=MANUAL?\"اضغط على أي نموذج عشان يرد هو بس\":\"تلقائي: إذا وقف نموذج، اللي بعده بيكمّل لحاله\";\n}\nfunction saveMan(){ try{ localStorage.setItem(\"bala_manual\",MANUAL?\"1\":\"0\"); if(MAN) localStorage.setItem(\"bala_model\",MAN) }catch(e){} }\nfunction setManual(on){\n  MANUAL=on;\n  if(on&&!MAN){ var f=(STAT.providers||[]).filter(function(p){return p.hasKey&&!(p.coolingDownSeconds>0)})[0]; MAN=f?f.id:null }\n  saveMan(); shown=false; if(STAT.providers) drawProvs(STAT); else drawSw();\n}\ndocument.querySelectorAll(\".msw button\").forEach(function(b){ b.onclick=function(e){ e.stopPropagation(); setManual(b.dataset.m===\"1\") } });\nfunction pickRow(e){\n  if(!MANUAL) return; var r=e.target.closest(\".pv\"); if(!r) return;\n  var p=(STAT.providers||[]).filter(function(x){return x.id===r.dataset.id})[0]; if(!p||!p.hasKey) return;\n  MAN=p.id; saveMan(); shown=false; drawProvs(STAT);\n}\n$(\"provs\").addEventListener(\"click\",pickRow); $(\"provs2\").addEventListener(\"click\",pickRow);\ndrawSw();\n\n/* ---------- sending ---------- */\nvar SYS=\"You are Bala Code AI, a helpful assistant. Never assume the user's city or country: in CVs, letters and documents use neutral placeholders for address and phone unless the user gives them. Reply in the user's language (Jordanian-friendly Arabic when they write Arabic). You cannot create files, links or downloads yourself, so never write fake download links or URLs. If the user asks for a PDF, document, report, CV, letter or any file, write the whole document as ONE complete self-contained HTML page (inline CSS only, A4-friendly, clean professional layout, dir=rtl with a font stack like Tahoma, Arial when the content is Arabic) inside a single html code fence, no external resources, no links. The app shows it in a viewer with a PDF download button. After the code fence write one short sentence only. For code files, put the full code in one code fence. IMPORTANT: this app CAN create images (FLUX). When the user wants any picture, image, drawing, logo or illustration, reply with ONLY this line and nothing else: [[IMAGE: a detailed English prompt describing the image, with no text or letters in it]]. If the image must contain words (a logo name, a poster title, a slogan), add on the next line [[TEXT: the exact words, in the user's language]] and optionally [[SUB: a short second line]]; never put those words inside the IMAGE prompt. Never say you cannot make images and never suggest ASCII art or other tools. This app CAN ALSO create short videos (LTX-Video, about 5 seconds). When the user wants a video, clip or animation (or asks where the video is), reply with ONLY this line and nothing else: [[VIDEO: a detailed English prompt describing one 5-second scene: subject, action, camera, lighting, style]]. Never say you cannot make videos, and never answer a video request with only a script or storyboard.\";\nfunction isImage(q){return imgMode||/^(ارسم|ارسملي|صمم|draw|generate an image|image:)/i.test(q.trim())||/(صورة|صوره|ارسم|رسمة|شعار|لوجو|image|picture|logo|illustration)/i.test(q)&&/(انشئ|أنشئ|اعمل|سوي|ولد|صمم|اريد|أريد|اطلب|create|generate|make|draw|give me)/i.test(q)&&!/pdf|مستند|سيرة/i.test(q)}\nfunction docIntent(q){return /(pdf|بدف|بي دي اف|ملف|مستند|تقرير|document|report|cv|سيرة)/i.test(q)&&/(اعمل|انشئ|أنشئ|اكتب|حول|جهز|محتاج|اريد|أريد|ابغى|ابي|give|create|make|write|need|want)/i.test(q)}\nfunction videoIntent(q){return !!(STAT.video&&STAT.video.hasKey)&&(vidMode||/(فيديو|فديو|video|clip|كليب)/i.test(q)&&/(اعمل|اعملي|انشئ|أنشئ|ولد|ولّد|سوي|سويلي|سوّي|طلع|طلّع|طلعلي|اريد|أريد|بدي|ابغى|أبغى|ابي|أبي|عايز|حابب|محتاج|ممكن|حول|حوّل|create|generate|make|animate|want|need)/i.test(q))}\nfunction localImagesDoc(){\n  var imgs=[].slice.call(document.querySelectorAll(\"img.gen\")); if(!imgs.length)return null;\n  var body=imgs.map(function(i,n){return '<div style=\"page-break-inside:avoid;margin:0 0 18px\"><img src=\"'+i.src+'\" style=\"width:100%;border-radius:8px\"><div style=\"color:#667;font-size:12px;margin-top:4px\">#'+(n+1)+'</div></div>'}).join(\"\");\n  return '<!doctype html><html dir=\"rtl\"><head><meta charset=\"utf-8\"><title>الصور التي أنشأتها</title><style>body{font-family:Tahoma,Arial;padding:28px;max-width:800px;margin:auto}h1{color:#0F1B3D}</style></head><body><h1>الصور التي أنشأتها</h1>'+body+'</body></html>';\n}\nfunction isAr(t){ return /[؀-ۿ]/.test(t||\"\") }\nfunction fitFont(cx,txt,weight,maxW,start,min){ var sz=start; for(;sz>min;sz-=2){ cx.font=weight+\" \"+sz+\"px Cairo, Tahoma, Arial, sans-serif\"; if(cx.measureText(txt).width<=maxW) break } return sz }\nasync function textOnImage(src,title,sub){\n  try{ await Promise.all([document.fonts.load(\"800 60px Cairo\",\"عربي\"),document.fonts.load(\"600 30px Cairo\",\"عربي\")]) }catch(e){}\n  var im=new Image(); im.src=src; await new Promise(function(r,j){ im.onload=r; im.onerror=j });\n  var W=im.naturalWidth, H=im.naturalHeight, cv=document.createElement(\"canvas\"), cx=cv.getContext(\"2d\"); cv.width=W; cv.height=H;\n  cx.drawImage(im,0,0,W,H);\n  var g=cx.createLinearGradient(0,H*0.58,0,H); g.addColorStop(0,\"rgba(10,18,40,0)\"); g.addColorStop(0.55,\"rgba(10,18,40,.72)\"); g.addColorStop(1,\"rgba(10,18,40,.9)\");\n  cx.fillStyle=g; cx.fillRect(0,H*0.58,W,H*0.42);\n  cx.textAlign=\"center\"; cx.textBaseline=\"middle\";\n  var ty=sub?H*0.83:H*0.87;\n  cx.direction=isAr(title)?\"rtl\":\"ltr\"; fitFont(cx,title,\"800\",W*0.88,Math.round(W/11),18);\n  cx.shadowColor=\"rgba(0,0,0,.45)\"; cx.shadowBlur=W/90; cx.fillStyle=\"#F5F6FA\"; cx.fillText(title,W/2,ty);\n  if(sub){ cx.direction=isAr(sub)?\"rtl\":\"ltr\"; fitFont(cx,sub,\"600\",W*0.84,Math.round(W/24),14); cx.fillStyle=\"#FF7A1A\"; cx.fillText(sub,W/2,H*0.92) }\n  return cv.toDataURL(\"image/jpeg\",0.92);\n}\nasync function makeImage(m,b,prompt,opt){\n  opt=opt||{};\n  setNow(\"generating with <b>FLUX.1 schnell</b>…\",\"\"); flash(\"cf-image\",\"live\");\n  var p2=opt.text?prompt+\". Absolutely no text, no letters, no words, no logos with writing, no watermark; leave calm empty space in the lower third.\":prompt;\n  var r=await call(\"/v1/images/generations\",{prompt:p2});\n  if(r.data){\n    var src=\"data:image/jpeg;base64,\"+r.data[0].b64_json;\n    if(opt.text){ try{ src=await textOnImage(src,opt.text,opt.sub) }catch(e){} }\n    var b64=src.split(\",\")[1];\n    b.innerHTML='<img class=\"gen\" alt=\"\"><a class=\"vdl\" download=\"bala-code-image.jpg\">تحميل الصورة</a>'; b.querySelector(\"img\").src=src; b.querySelector(\"a\").href=src;\n    try{\n      if(session){\n        var sess=session, mid=opt.mid;\n        if(!mid){ var lr=await call(\"/v1/projects/\"+sess+\"/log\",{user:opt.user||prompt,assistant:\"[[IMAGE: \"+prompt+(opt.text?\" | text: \"+opt.text:\"\")+\"]]\",provider:\"cf-image\"}); mid=lr&&lr.mid }\n        if(mid){ var ok=false; try{ ok=await upMedia(sess,mid,\"image\",await (await fetch(src)).blob()) }catch(e){} if(!ok) await call(\"/v1/projects/\"+sess+\"/blob\",{mid:mid,data:b64}) }\n      }\n    }catch(e){}\n    return trace(m,[],\"cf-image\");\n  }\n  b.textContent=r.error||JSON.stringify(r); return 0;\n}\nasync function upMedia(sess,mid,kind,blob){\n  var r=await fetch(\"/v1/projects/\"+sess+\"/media?mid=\"+mid+\"&type=\"+kind,{method:\"POST\",headers:{\"Content-Type\":blob.type||(kind===\"video\"?\"video/mp4\":\"image/jpeg\"),\"Authorization\":\"Bearer \"+KEY},body:blob});\n  if(r.ok) loadStorage();\n  return r.ok;\n}\nasync function mediaURL(key){\n  try{ var r=await fetch(\"/v1/media/\"+key,{headers:{\"Authorization\":\"Bearer \"+KEY}}); if(!r.ok) return null; return URL.createObjectURL(await r.blob()) }catch(e){ return null }\n}\nasync function vidSaved(u,url,prompt){\n  if(!session) return;\n  var sess=session, local=/^(data|blob):/.test(url);\n  var t=local?\"[[VIDEOFILE: \"+prompt+\"]]\":\"[[VIDEO: \"+url+\" |  | \"+prompt+\"]]\";\n  try{\n    var r=await call(\"/v1/projects/\"+sess+\"/log\",{user:u,assistant:t,provider:\"ltx-video\"});\n    if(local&&r&&r.mid){ var bl=await (await fetch(url)).blob(); await upMedia(sess,r.mid,\"video\",bl) }\n  }catch(e){}\n}\nfunction videoHTML(url,cover){ return '<video class=\"gen\" controls playsinline autoplay muted loop preload=\"auto\"'+(cover?' poster=\"'+esc(cover)+'\"':'')+' src=\"'+esc(url)+'\"></video>' }\nfunction sleep(ms){ return new Promise(function(r){setTimeout(r,ms)}) }\nfunction pcmWav(b64,mime){\n  var bin=atob(b64), n=bin.length, u8;\n  if(/wav|mpeg|mp3|ogg/i.test(mime||\"\")){ u8=new Uint8Array(n); for(var k=0;k<n;k++)u8[k]=bin.charCodeAt(k); return URL.createObjectURL(new Blob([u8],{type:mime})) }\n  var rate=+(((mime||\"\").match(/rate=(\\d+)/)||[0,24000])[1]), buf=new ArrayBuffer(44+n), v=new DataView(buf);\n  function w(o,t){for(var q=0;q<t.length;q++)v.setUint8(o+q,t.charCodeAt(q))}\n  w(0,\"RIFF\"); v.setUint32(4,36+n,true); w(8,\"WAVE\"); w(12,\"fmt \"); v.setUint32(16,16,true); v.setUint16(20,1,true); v.setUint16(22,1,true);\n  v.setUint32(24,rate,true); v.setUint32(28,rate*2,true); v.setUint16(32,2,true); v.setUint16(34,16,true); w(36,\"data\"); v.setUint32(40,n,true);\n  u8=new Uint8Array(buf,44); for(var k2=0;k2<n;k2++)u8[k2]=bin.charCodeAt(k2);\n  return URL.createObjectURL(new Blob([buf],{type:\"audio/wav\"}));\n}\nasync function voiceFor(prompt,user){\n  if(!(STAT.voice&&STAT.voice.hasKey&&STAT.voice.usedToday<STAT.voice.dailyLimit)) return null;\n  var r=await call(\"/v1/chat/completions\",{messages:[{role:\"system\",content:\"Write ONE short voice-over sentence (maximum 12 words, it must fit 5 seconds) for a short video. Use the same language and dialect as the user's request (Jordanian-friendly Arabic if they wrote Arabic). No quotes, no emojis, no hashtags. Output only the sentence.\"},{role:\"user\",content:\"User request: \"+user+\"\\nScene: \"+prompt}]});\n  var line=(r.choices&&r.choices[0].message.content||\"\").trim().replace(/^[\"'«]+|[\"'»]+$/g,\"\");\n  if(!line) return null;\n  var a=await call(\"/v1/tts\",{text:line});\n  if(!a.data) return null;\n  return {url:pcmWav(a.data,a.mime),text:line};\n}\nfunction mergeAV(vurl,aurl){\n  return new Promise(function(done){\n    try{\n      var v=document.createElement(\"video\"); v.src=vurl; v.muted=true; v.playsInline=true;\n      var au=new Audio(aurl), cv=document.createElement(\"canvas\"), cx=cv.getContext(\"2d\"), fin=false, rec, chunks=[], ac;\n      var guard=setTimeout(function(){ finish(null) },25000);\n      function finish(u){ if(fin) return; fin=true; clearTimeout(guard); try{v.pause();au.pause();if(ac)ac.close()}catch(e){} done(u) }\n      Promise.all([new Promise(function(r){v.onloadedmetadata=r}),new Promise(function(r){au.onloadedmetadata=r})]).then(function(){\n        cv.width=v.videoWidth||704; cv.height=v.videoHeight||512;\n        ac=new (window.AudioContext||window.webkitAudioContext)(); ac.resume();\n        var dest=ac.createMediaStreamDestination(); ac.createMediaElementSource(au).connect(dest);\n        var st=new MediaStream(cv.captureStream(30).getVideoTracks().concat(dest.stream.getAudioTracks()));\n        var mt=[\"video/webm;codecs=vp9,opus\",\"video/webm;codecs=vp8,opus\",\"video/webm\"].filter(function(t){return window.MediaRecorder&&MediaRecorder.isTypeSupported(t)})[0];\n        rec=new MediaRecorder(st,mt?{mimeType:mt,videoBitsPerSecond:4000000}:undefined);\n        rec.ondataavailable=function(e){ if(e.data&&e.data.size) chunks.push(e.data) };\n        rec.onstop=function(){ finish(chunks.length?URL.createObjectURL(new Blob(chunks,{type:\"video/webm\"})):null) };\n        var len=Math.min(12,Math.max(v.duration||5,au.duration||0)+0.3); v.loop=(au.duration||0)>(v.duration||5);\n        (function draw(){ if(fin) return; try{cx.drawImage(v,0,0,cv.width,cv.height)}catch(e){} requestAnimationFrame(draw) })();\n        rec.start(); v.play(); au.play();\n        setTimeout(function(){ try{rec.stop()}catch(e){finish(null)} },len*1000);\n      }).catch(function(){ finish(null) });\n    }catch(e){ done(null) }\n  });\n}\nasync function grab(url){ try{ var f=await fetch(url); if(!f.ok) return null; return URL.createObjectURL(await f.blob()) }catch(e){ return null } }\nasync function showVideo(m,b,url,prompt,user,voP){\n  var local=await grab(url)||url, vo=null, final=local, voiced=false;\n  try{ vo=await voP }catch(e){}\n  if(vo&&/^blob:/.test(local)){\n    b.innerHTML='<div class=\"vwait\">بضيف التعليق الصوتي…</div>'; setNow(\"adding voice-over with <b>Gemini TTS</b>…\",\"\"); flash(\"gemini-tts\",\"live\");\n    var mu=await mergeAV(local,vo.url); if(mu){ final=mu; voiced=true }\n  }\n  b.innerHTML=(voiced?'<video class=\"gen\" controls playsinline autoplay src=\"'+final+'\"></video>':videoHTML(final,null))+\n    (vo?'<div class=\"vcap\">🎙️ '+esc(vo.text)+'</div>':'')+\n    (/^blob:/.test(final)?'<a class=\"vdl\" href=\"'+final+'\" download=\"bala-code-video.'+(voiced?'webm':'mp4')+'\">تحميل الفيديو</a>':'');\n  vidSaved(user||prompt,final,prompt+(vo?\" | \"+vo.text:\"\"));\n  var d=trace(m,[],\"ltx-video\"); if(voiced) setTimeout(function(){ flash(\"gemini-tts\",\"live\") },700);\n  return d;\n}\nasync function makeVideo(m,b,prompt,user){\n  setNow(\"starting <b>LTX-Video</b>…\",\"\"); flash(\"ltx-video\",\"live\");\n  var voP=voiceFor(prompt,user||prompt).catch(function(){return null});\n  var st=await call(\"/v1/videos/generations\",{prompt:prompt});\n  if(st.url) return await showVideo(m,b,st.url,prompt,user,voP);\n  if(!st.id){ b.textContent=st.error||JSON.stringify(st); return 0 }\n  var t0=Date.now();\n  b.innerHTML='<div class=\"vwait\">عم بولّد الفيديو والتعليق الصوتي… <b id=\"vt\">0:00</b><br><small>بياخذ عادة 20–40 ثانية</small></div>';\n  var tick=setInterval(function(){ var s=Math.floor((Date.now()-t0)/1000), el=b.querySelector(\"#vt\"); if(el) el.textContent=Math.floor(s/60)+\":\"+(\"0\"+s%60).slice(-2); setNow(\"generating video with <b>LTX-Video</b>…\",Math.floor(s/60)+\":\"+(\"0\"+s%60).slice(-2)) },1000);\n  try{\n    for(var i=0;i<72;i++){\n      await sleep(i?4000:6000);\n      var r=await call(\"/v1/videos/\"+encodeURIComponent(st.id),null,\"GET\");\n      if(r.status===\"SUCCESS\"&&r.url){ clearInterval(tick); return await showVideo(m,b,r.url,prompt,user,voP) }\n      if(r.status===\"FAIL\"){ clearInterval(tick); b.textContent=\"فشل توليد الفيديو\"+(r.error?\": \"+r.error:\"\"); return 0 }\n    }\n    clearInterval(tick); b.textContent=\"الفيديو أخذ وقت أطول من المتوقع. جرّب مرة ثانية.\"; return 0;\n  }catch(e){ clearInterval(tick); throw e }\n}\nasync function send(q){\n  q=(q||$(\"q\").value).trim(); if((!q&&!ATT)||busy)return;\n  if(!KEY){gate();return}\n  if(recOn) micStop(); busy=true; $(\"send\").disabled=true; $(\"q\").value=\"\"; grow();\n  if(!session){ try{ var np=await call(\"/v1/projects\",{name:q.replace(/\\s+/g,\" \").slice(0,40)}); if(np.id){session=np.id; try{localStorage.setItem(\"bala_proj\",session)}catch(e){} loadProjects()} }catch(e){} }\n  var _mm=add(\"me\",esc(q));\n  if(ATT){ var _bd=_mm.querySelector(\".body\"); var _chip=document.createElement(\"div\"); _chip.style.cssText=\"font-size:12px;color:var(--muted);margin-top:4px\"; _chip.textContent=\"📎 \"+(ATTNAME||\"ملف مرفق\"); _bd.appendChild(_chip); var _imgs=ATT.kind===\"img\"?[ATT.url]:(ATT.imgs||[]); _imgs.slice(0,2).forEach(function(u){ var _im=document.createElement(\"img\"); _im.className=\"gen\"; _im.src=u; _bd.appendChild(_im) }) }\n  var m=add(\"ai\",'<div class=\"thinking\"><span>●</span> <span>●</span> <span>●</span></div>');\n  var b=m.querySelector(\".body\");\n  $(\"strip\").classList.add(\"busy\"); setNow(\"choosing a model…\",\"\"); scanStart();\n  var delay=0;\n  try{\n    if(videoIntent(q)){\n      attClear(); scanStop();\n      var vr=await call(\"/v1/chat/completions\",{messages:[{role:\"system\",content:\"Convert the user's request into one vivid English text-to-video prompt (subject, action, camera, lighting, style), max 60 words. Output only the prompt.\"},{role:\"user\",content:q}]});\n      var vp=(vr.choices&&vr.choices[0].message.content||q).trim();\n      delay=await makeVideo(m,b,vp,q);\n    }else if(docIntent(q)&&/(صور|صوره|image)/i.test(q)&&localImagesDoc()){\n      scanStop(); logLocal(q,\"جمعت كل الصور بمستند واحد (يظهر بالعارض).\"); var ld=localImagesDoc(); var ix=addArt(\"html\",ld); ARTS[ix].title=\"الصور التي أنشأتها\"; b.innerHTML=render(\"جمعت كل الصور اللي عملتها بمستند واحد:\")+artCard(ix); autoOpen(b.innerHTML);\n    }else if(isImage(q)){\n      attClear(); scanStop();\n      var tr=await call(\"/v1/chat/completions\",{messages:[{role:\"system\",content:\"Turn the user's image request into JSON only, no other words: {\\\"prompt\\\": \\\"one detailed English image-generation prompt describing ONLY the picture, with no text, letters or words in it\\\", \\\"text\\\": \\\"the exact words the user wants written on the image (a name, title or slogan) in the user's language, or empty string if none\\\", \\\"sub\\\": \\\"optional short second line or empty string\\\"}. Only fill text if the user asked for words, a name, a logo name, a title or a poster.\"},{role:\"user\",content:q}]});\n      var raw=(tr.choices&&tr.choices[0].message.content||\"\").trim(), ip=q, itx=\"\", isub=\"\";\n      try{ var jj=JSON.parse(raw.slice(raw.indexOf(\"{\"),raw.lastIndexOf(\"}\")+1)); ip=jj.prompt||q; itx=(jj.text||\"\").trim(); isub=(jj.sub||\"\").trim() }catch(e){ ip=raw||q }\n      delay=await makeImage(m,b,ip,{user:q,text:itx,sub:isub});\n    }else{\n      var dI=docIntent(q); var uq=dI?q+\"\\n\\n[App note: this app shows HTML documents in a viewer with a PDF download button. Reply with the complete document as ONE self-contained HTML page inside a single html code fence, then one short sentence. Do not refuse and do not say you cannot create files.]\":q;\n      var ucontent=uq;\n      if(ATT&&ATT.kind===\"img\") ucontent=[{type:\"text\",text:uq},{type:\"image_url\",image_url:{url:ATT.url}}];\n      else if(ATT&&ATT.kind===\"text\") ucontent=uq+\"\\n\\n[ملف مرفق: \"+ATTNAME+\"]\\n\"+ATT.text;\n      else if(ATT&&ATT.kind===\"mix\"){ ucontent=[{type:\"text\",text:uq+(ATT.text?\"\\n\\n[ملف مرفق: \"+ATTNAME+\"]\\n\"+ATT.text:\"\")}]; ATT.imgs.slice(0,4).forEach(function(u){ ucontent.push({type:\"image_url\",image_url:{url:u}}) }) }\n      var r=await call(\"/v1/chat/completions\",{messages:[{role:\"system\",content:SYS},{role:\"user\",content:ucontent}],session:session,max_tokens:dI?6000:1500,only:(MANUAL&&MAN)?MAN:undefined});\n      attClear();\n      scanStop();\n      var mv=r.choices&&r.choices[0].message.content.match(/\\[\\[VIDEO:\\s*([^|\\]]+?)\\]\\]/);\n      if(mv){ session=r.session; delay=await makeVideo(m,b,mv[1].trim(),q) } else {\n      var mk=r.choices&&r.choices[0].message.content.match(/\\[\\[IMAGE:\\s*([\\s\\S]+?)\\]\\]/);\n      if(mk){session=r.session; var mt=r.choices[0].message.content.match(/\\[\\[TEXT:\\s*([\\s\\S]+?)\\]\\]/), ms=r.choices[0].message.content.match(/\\[\\[SUB:\\s*([\\s\\S]+?)\\]\\]/); delay=await makeImage(m,b,mk[1].trim(),{mid:r.mid,text:mt?mt[1].trim():\"\",sub:ms?ms[1].trim():\"\"})}\n      else if(r.choices){session=r.session; var raw=r.choices[0].message.content, html=render(raw); b.innerHTML=html; reveal(b); delay=trace(m,r.tried,r.provider); finishAI(m,raw); autoOpen(html)}\n      else { b.dir=(MANUAL&&MAN)?\"rtl\":\"\"; b.textContent=(MANUAL&&MAN)?(\"النموذج اللي اخترته (\"+nm(MAN)+\") مش متاح هلأ\"+(r.tried&&r.tried[0]?\": \"+(r.tried[0].error||r.tried[0].skipped):\"\")+\". اختار نموذج ثاني أو ارجع Auto.\"):(r.error||JSON.stringify(r)); }\n      }\n    }\n  }catch(e){ scanStop(); b.textContent=(e&&e.message===\"auth\")?\"أدخل المفتاح الصحيح ثم أعد المحاولة\":\"Network error\" }\n  $(\"strip\").classList.remove(\"busy\");\n  busy=false; $(\"send\").disabled=false;\n  setTimeout(async function(){ await refresh(); var last=document.querySelector(\".msg.ai:last-child .hop.ok\"); },delay+200);\n  $(\"chat\").scrollTop=$(\"chat\").scrollHeight;\n}\nfunction grow(){var t=$(\"q\");t.style.height=\"auto\";t.style.height=Math.min(t.scrollHeight,160)+\"px\"}\n$(\"q\").addEventListener(\"input\",grow);\n$(\"q\").addEventListener(\"keydown\",function(e){if(e.key===\"Enter\"&&!e.shiftKey&&window.innerWidth>900){e.preventDefault();send()}});\n$(\"send\").onclick=function(){send()};\n\n/* ---------- voice input: live text while recording ---------- */\nvar SR=window.SpeechRecognition||window.webkitSpeechRecognition;\nvar LANGS=[[\"en-US\",\"EN\"],[\"ar-JO\",\"ع\"]], langI=0;\ntry{ var sl=localStorage.getItem(\"bala_lang\"); if(sl!==null) langI=parseInt(sl,10)||0; else if((navigator.language||\"\").slice(0,2)===\"ar\") langI=1; }catch(e){}\nfunction drawLang(){ $(\"lang\").textContent=LANGS[langI][1]; $(\"rlang\").textContent=LANGS[langI][0] }\ndrawLang();\n$(\"lang\").onclick=function(){ if(recOn) return; langI=(langI+1)%LANGS.length; try{localStorage.setItem(\"bala_lang\",String(langI))}catch(e){} drawLang() };\nvar recOn=false, recBase=\"\", recTick=null, recStart=0, recog=null, denied=false;\nvar rec=null, recChunks=[], recStream=null, wSeq=0, wApplied=0, wTimer=null, wBusy=false, ph0=\"\";\nfunction liveText(t){ var q=$(\"q\"); q.value=(recBase?recBase+\" \":\"\")+t; q.dispatchEvent(new Event(\"input\")); q.scrollTop=q.scrollHeight }\nfunction recUI(on){\n  recOn=on; $(\"box\").classList.toggle(\"rec\",on); $(\"mic\").classList.toggle(\"rec\",on); $(\"lang\").disabled=on; clearInterval(recTick);\n  if(on){ ph0=$(\"q\").placeholder; $(\"q\").placeholder=\"عم أسمعك…\"; drawLang(); recStart=Date.now(); $(\"rtime\").textContent=\"0:00\";\n    recTick=setInterval(function(){ var s=Math.floor((Date.now()-recStart)/1000); $(\"rtime\").textContent=Math.floor(s/60)+\":\"+(\"0\"+s%60).slice(-2) },500) }\n  else if(ph0){ $(\"q\").placeholder=ph0 }\n}\nfunction srJoin(results){\n  var fin=\"\", inter=\"\", prev=\"\";\n  for(var i=0;i<results.length;i++){\n    var t=(results[i][0].transcript||\"\").trim(); if(!t) continue;\n    if(results[i].isFinal){ if(prev&&t.indexOf(prev)===0) fin=fin.slice(0,fin.length-prev.length).trim(); fin+=(fin?\" \":\"\")+t; prev=t }\n    else inter+=(inter?\" \":\"\")+t;\n  }\n  return (fin+(fin&&inter?\" \":\"\")+inter).trim();\n}\nfunction runSR(acc){\n  var r=new SR(), last=\"\"; recog=r; r.lang=LANGS[langI][0]; r.continuous=true; r.interimResults=true; r.maxAlternatives=1;\n  r.onresult=function(e){ last=srJoin(e.results); liveText((acc?acc+\" \":\"\")+last) };\n  r.onerror=function(e){ if(e.error===\"not-allowed\"||e.error===\"service-not-allowed\"){ denied=true; recUI(false); alert(\"اسمح للمتصفح باستخدام المايك\") } };\n  r.onend=function(){ if(recOn&&!denied&&recog===r){ var a=((acc?acc+\" \":\"\")+last).trim(); setTimeout(function(){ if(recOn) runSR(a) },250) } };\n  try{ r.start() }catch(x){ recUI(false) }\n}\nasync function whisper(blob,type){\n  var r=await fetch(\"/v1/audio/transcriptions\",{method:\"POST\",headers:{\"Content-Type\":type,\"Authorization\":\"Bearer \"+KEY},body:blob});\n  if(r.status===401){ KEY=\"\"; try{localStorage.removeItem(\"bala_key\")}catch(e){} gate(\"المفتاح غير صحيح\"); throw new Error(\"auth\") }\n  var d=await r.json(); if(!d.text) throw new Error(d.error||\"no text\"); return d.text.trim();\n}\nasync function wPartial(final){\n  var type=(rec&&rec.mimeType)||\"audio/webm\", blob=new Blob(recChunks,{type:type});\n  if(blob.size<2500) return;\n  if(wBusy&&!final) return;\n  var my=++wSeq; wBusy=true;\n  try{ var t=await whisper(blob,type); if(my>wApplied){ wApplied=my; liveText(t) } }catch(e){ if(final&&String(e.message)!==\"auth\") alert(\"ما قدرت أحول الصوت: \"+e.message) }\n  wBusy=false;\n}\nasync function micToggle(){\n  if(recOn){ micStop(); return }\n  if(!KEY){ gate(); return }\n  recBase=$(\"q\").value.trim(); denied=false;\n  if(SR){ recUI(true); runSR(\"\"); return }\n  if(!navigator.mediaDevices||!window.MediaRecorder){ alert(\"المتصفح ما بيدعم التسجيل\"); return }\n  try{ recStream=await navigator.mediaDevices.getUserMedia({audio:true}); }catch(e){ alert(\"اسمح للمتصفح باستخدام المايك\"); return }\n  var types=[\"audio/webm;codecs=opus\",\"audio/webm\",\"audio/mp4\",\"audio/ogg\"], mt=\"\";\n  for(var i=0;i<types.length;i++){ if(MediaRecorder.isTypeSupported&&MediaRecorder.isTypeSupported(types[i])){mt=types[i];break} }\n  recChunks=[]; wSeq=0; wApplied=0; rec=mt?new MediaRecorder(recStream,{mimeType:mt}):new MediaRecorder(recStream);\n  rec.ondataavailable=function(e){ if(e.data&&e.data.size) recChunks.push(e.data) };\n  rec.onstop=async function(){\n    clearInterval(wTimer); recStream&&recStream.getTracks().forEach(function(t){t.stop()}); recStream=null;\n    recUI(false); $(\"q\").placeholder=\"جاري تحويل الصوت لنص…\";\n    await wPartial(true); $(\"q\").placeholder=ph0||\"اسأل أي إشي…\";\n  };\n  rec.start(1000); recUI(true);\n  wTimer=setInterval(function(){ wPartial(false) },4500);\n  setTimeout(function(){ if(rec&&rec.state===\"recording\") rec.stop() },120000);\n}\nfunction micStop(){\n  if(!recOn) return;\n  if(SR&&recog){ var r=recog; recUI(false); try{ r.stop() }catch(e){} }\n  else if(rec&&rec.state===\"recording\"){ rec.stop() }\n}\n$(\"mic\").onclick=micToggle;\n$(\"mode\").onclick=function(){ if(!imgMode&&!vidMode){imgMode=true}else if(imgMode){imgMode=false;vidMode=!!(STAT.video&&STAT.video.hasKey)}else{vidMode=false} this.textContent=imgMode?\"صورة\":(vidMode?\"فيديو\":\"نص\"); this.classList.toggle(\"img\",imgMode); this.classList.toggle(\"vid\",vidMode) };\n\n/* ---------- attachments ---------- */\nvar ATT=null, ATTNAME=\"\";\nfunction attShow(){ var p=$(\"attprev\"); if(!ATT){ p.style.display=\"none\"; return } p.style.display=\"flex\"; var im=$(\"attimg\"); if(ATT.kind===\"img\"){ im.style.display=\"block\"; im.src=ATT.url } else { im.style.display=\"none\" } $(\"attname\").textContent=ATTNAME+(ATT.kind===\"text\"?\" (نص)\":ATT.kind===\"mix\"?\" (PDF)\":\"\"); $(\"attach\").classList.add(\"img\") }\nfunction attClear(){ ATT=null; ATTNAME=\"\"; var f=$(\"file\"); if(f) f.value=\"\"; $(\"attprev\").style.display=\"none\"; $(\"attach\").classList.remove(\"img\") }\nfunction attTextCap(t){ var M=60000; if(t.length>M) return t.slice(0,M)+\"\\n\\n[تم اقتصاص الملف — أول 60000 حرف فقط]\"; return t }\nfunction attSet(d){ ATT=d; attShow() }\nfunction loadLib(u){ return new Promise(function(res,rej){ if(document.querySelector(\'script[src=\"\'+u+\'\"]\')) return res(); var s=document.createElement(\"script\"); s.src=u; s.onload=res; s.onerror=function(){ rej(new Error(\"تعذر تحميل مكتبة\")) }; document.head.appendChild(s) }) }\n$(\"attach\").onclick=function(){ $(\"file\").click() };\n$(\"attx\").onclick=attClear;\n$(\"file\").onchange=async function(){\n  var f=this.files&&this.files[0]; if(!f) return;\n  if(f.size>20*1024*1024){ alert(\"الملف كبير أكتر من 20 ميجا\"); this.value=\"\"; return }\n  var name=f.name||\"ملف\", ext=(name.split(\".\").pop()||\"\").toLowerCase(), type=f.type||\"\";\n  ATTNAME=name;\n  try{\n    if(type.indexOf(\"image/\")===0){ var rd=new FileReader(); rd.onload=function(){ var im=new Image(); im.onload=function(){ var mx=1024, w=im.naturalWidth, h=im.naturalHeight, sc=Math.min(1,mx/Math.max(w,h)), cv=document.createElement(\"canvas\"); cv.width=Math.round(w*sc); cv.height=Math.round(h*sc); cv.getContext(\"2d\").drawImage(im,0,0,cv.width,cv.height); attSet({kind:\"img\",url:cv.toDataURL(\"image/jpeg\",0.82)}) }; im.src=rd.result }; rd.readAsDataURL(f); return }\n    if(ext===\"pdf\"){ await loadLib(\"https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js\"); pdfjsLib.GlobalWorkerOptions.workerSrc=\"https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js\"; var buf=await f.arrayBuffer(); var pdf=await pdfjsLib.getDocument({data:buf}).promise; var txt=\"\", imgs=[], np=Math.min(pdf.numPages,8); for(var pg=1; pg<=np; pg++){ var page=await pdf.getPage(pg); var tc=await page.getTextContent(); var pt=tc.items.map(function(it){ return it.str }).join(\" \"); txt+=(\"\\n--- صفحة \"+pg+\" ---\\n\")+pt; if(pt.trim().length<50){ var vp=page.getViewport({scale:1.5}); var cv2=document.createElement(\"canvas\"); cv2.width=Math.min(vp.width,1200); cv2.height=Math.round(cv2.width*vp.height/vp.width); await page.render({canvasContext:cv2.getContext(\"2d\"),viewport:page.getViewport({scale:cv2.width/vp.width})}).promise; imgs.push(cv2.toDataURL(\"image/jpeg\",0.82)) } } attSet({kind:\"mix\",text:attTextCap(txt),imgs:imgs.slice(0,4)}); return }\n    if(ext===\"docx\"){ await loadLib(\"https://cdnjs.cloudflare.com/ajax/libs/mammoth/1.6.0/mammoth.browser.min.js\"); var ab=await f.arrayBuffer(); var res=await mammoth.extractRawText({arrayBuffer:ab}); attSet({kind:\"text\",text:attTextCap(res.value||\"\")}); return }\n    if(ext===\"xlsx\"||ext===\"xls\"){ await loadLib(\"https://cdn.sheetjs.com/xlsx-0.20.2/package/dist/xlsx.full.min.js\"); var ab2=await f.arrayBuffer(); var wb=XLSX.read(ab2,{type:\"array\"}); var out=\"\"; wb.SheetNames.forEach(function(sn){ out+=(\"\\n--- ورقة: \"+sn+\" ---\\n\")+XLSX.utils.sheet_to_csv(wb.Sheets[sn]) }); attSet({kind:\"text\",text:attTextCap(out)}); return }\n    if(ext===\"pptx\"){ await loadLib(\"https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js\"); var ab3=await f.arrayBuffer(); var zip=await JSZip.loadAsync(ab3); var names=Object.keys(zip.files).filter(function(n){ return /^ppt\\/slides\\/slide\\d+\\.xml$/.test(n) }).sort(); var slides=[]; for(var si=0; si<names.length && si<30; si++){ var xml=await zip.files[names[si]].async(\"string\"); var runs=xml.match(/<a:t>([^<]*)<\\/a:t>/g)||[]; var st=runs.map(function(r){ return r.replace(/<\\/?a:t>/g,\"\") }).join(\" \"); slides.push(\"--- شريحة \"+(si+1)+\" ---\\n\"+st) } attSet({kind:\"text\",text:attTextCap(slides.join(\"\\n\"))}); return }\n    var TEXTEXT=[\"txt\",\"md\",\"csv\",\"json\",\"html\",\"htm\",\"css\",\"js\",\"ts\",\"jsx\",\"tsx\",\"xml\",\"log\",\"ini\",\"cfg\",\"yaml\",\"yml\",\"sql\",\"py\",\"java\",\"c\",\"cpp\",\"h\",\"sh\",\"srt\",\"vtt\"];\n    if(TEXTEXT.indexOf(ext)>=0||type.indexOf(\"text/\")===0||!ext){ var rd2=new FileReader(); rd2.onload=function(){ attSet({kind:\"text\",text:attTextCap(String(rd2.result||\"\"))}) }; rd2.readAsText(f); return }\n    alert(\"نوع الملف ده مش مدعوم لسه\");\n  }catch(e){ alert(\"تعذر قراءة الملف: \"+(e&&e.message?e.message:e)); attClear() }\n};\ndocument.querySelectorAll(\".sug\").forEach(function(b){b.onclick=function(){send(b.textContent)}});\n$(\"strip\").onclick=function(){$(\"sheet\").classList.add(\"on\")};\n$(\"sclose\").onclick=function(){$(\"sheet\").classList.remove(\"on\")};\n$(\"sheet\").addEventListener(\"click\",function(e){if(e.target===this)this.classList.remove(\"on\")});\n\n/* ---------- projects (saved chats) ---------- */\nfunction logLocal(u,a){ if(session) call(\"/v1/projects/\"+session+\"/log\",{user:u,assistant:a,provider:\"local\"}).catch(function(){}) }\nfunction msgText(c){ if(typeof c===\"string\") return c; if(Array.isArray(c)) return c.map(function(x){return typeof x===\"string\"?x:(x&&x.text)||\"\"}).join(\" \"); return \"\" }\nfunction plainUser(t){ return t.replace(/\\n\\n\\[App note:[\\s\\S]*$/,\"\") }\nfunction drawProjects(){\n  [\"projs\",\"plist2\"].forEach(function(box){\n    var c=$(box); if(!c) return; c.innerHTML=\"\";\n    if(!PROJ.length){ c.innerHTML='<div style=\"color:var(--muted);font-size:13px;padding:8px\">لا يوجد مشاريع بعد</div>'; return }\n    PROJ.forEach(function(p){\n      var d=document.createElement(\"div\"); d.className=\"prj\"+(p.id===session?\" on\":\"\"); d.dataset.id=p.id;\n      d.innerHTML='<span class=\"pn\">'+esc(p.name)+'</span><button class=\"px\" data-a=\"ren\" title=\"rename\">✎</button><button class=\"px\" data-a=\"del\" title=\"delete\">×</button>';\n      c.appendChild(d);\n    });\n  });\n}\nfunction fmtB(n){ if(n>=1073741824) return (n/1073741824).toFixed(2)+\" GB\"; if(n>=1048576) return (n/1048576).toFixed(n>=104857600?0:1)+\" MB\"; return Math.max(1,Math.round(n/1024))+\" KB\" }\nasync function loadStorage(){\n  if(!KEY||!$(\"stxt\")) return;\n  try{\n    var s=await call(\"/v1/storage\",null,\"GET\"); if(typeof s.used!==\"number\") return;\n    var pct=Math.min(100,s.used/s.limit*100);\n    $(\"stxt\").textContent=fmtB(s.used)+\" / \"+fmtB(s.limit);\n    var b=$(\"sbar\"); b.style.width=Math.max(pct,s.used>0?1.5:0)+\"%\"; b.style.background=pct>=90?\"#ef4444\":pct>=70?\"#f5a524\":\"\";\n    $(\"stor\").title=s.files+\" ملف\";\n    var w=$(\"swarn\"); if(s.full){ w.textContent=\"التخزين ممتلئ. احذف مشاريع قديمة عشان تقدر تحفظ فيديو أو صور جديدة.\"; w.style.display=\"block\" } else if(pct>=80){ w.textContent=\"التخزين قرب يخلص.\"; w.style.display=\"block\" } else w.style.display=\"none\";\n  }catch(e){}\n}\nasync function loadProjects(){\n  if(!KEY) return;\n  try{ var r=await call(\"/v1/projects\",null,\"GET\"); if(r.projects){PROJ=r.projects; drawProjects()} }catch(e){}\n  loadStorage();\n}\nfunction clearChat(){\n  ARTS=[]; closeArt();\n  $(\"log\").innerHTML='<div class=\"empty\" id=\"empty\"><svg><use href=\"#logo\"/></svg><h2>Bala Code <span>AI</span></h2><p>مشروع جديد. اكتب أو سجّل صوتك وبينحفظ كل شي تلقائياً.</p></div>';\n}\nasync function openProject(id){\n  if(busy) return;\n  try{\n    var r=await call(\"/v1/projects/\"+id,null,\"GET\"); if(!r.messages){ return }\n    session=id; try{localStorage.setItem(\"bala_proj\",id)}catch(e){}\n    clearChat(); var e=$(\"empty\"); if(e) e.remove();\n    r.messages.forEach(function(m){\n      var t=msgText(m.content);\n      if(m.role===\"user\"){ add(\"me\",esc(plainUser(t))); return }\n      if(/^\\s*\\[\\[VIDEOFILE:/.test(t)||(m.media&&m.media.type===\"video\")){\n        var va=add(\"ai\",'<div class=\"vwait\">…</div>'), vb=va.querySelector(\".body\");\n        if(m.media) mediaURL(m.media.key).then(function(u){ if(u) vb.innerHTML='<video class=\"gen\" controls playsinline preload=\"metadata\" src=\"'+u+'\"></video><a class=\"vdl\" href=\"'+u+'\" download=\"bala-code-video.mp4\">تحميل الفيديو</a>'; else vb.textContent=\"(الفيديو غير متوفر)\" });\n        else vb.textContent=\"(الفيديو غير محفوظ)\";\n        return;\n      }\n      if(/^\\s*\\[\\[VIDEO:[^|\\]]*\\]\\]\\s*$/.test(t)) return;\n      var vm=t.match(/^\\s*\\[\\[VIDEO:\\s*(\\S+)\\s*\\|\\s*(\\S*)\\s*\\|/);\n      if(vm){ add(\"ai\",videoHTML(vm[1],vm[2])); return }\n      var im=t.match(/^\\s*\\[\\[IMAGE:/);\n      if(im){\n        var a=add(\"ai\",'<img class=\"gen\" alt=\"\">'); var img=a.querySelector(\"img\");\n        if(m.media&&m.media.type===\"image\") mediaURL(m.media.key).then(function(u){ if(u) img.src=u; else a.querySelector(\".body\").textContent=\"(الصورة غير متوفرة)\" });\n        else if(m.blob) call(\"/v1/blobs/\"+m.blob,null,\"GET\").then(function(x){ if(x.data) img.src=\"data:image/jpeg;base64,\"+x.data }).catch(function(){});\n        else a.querySelector(\".body\").textContent=\"(الصورة غير محفوظة)\";\n      }else { var mm=add(\"ai\",render(t)); finishAI(mm,t) }\n    });\n    drawProjects(); $(\"psheet\").classList.remove(\"on\");\n    $(\"chat\").scrollTop=$(\"chat\").scrollHeight;\n  }catch(e){}\n}\nfunction newProject(){ if(busy) return; session=null; try{localStorage.removeItem(\"bala_proj\")}catch(e){} clearChat(); shown=false; refresh(); drawProjects(); $(\"psheet\").classList.remove(\"on\") }\nfunction projClick(e){\n  var row=e.target.closest(\".prj\"); if(!row) return; var id=row.dataset.id, a=e.target.getAttribute(\"data-a\");\n  if(a===\"ren\"){ var p=PROJ.filter(function(x){return x.id===id})[0]; var n=prompt(\"اسم المشروع\",p?p.name:\"\"); if(n&&n.trim()) call(\"/v1/projects/\"+id+\"/rename\",{name:n.trim()}).then(loadProjects); return }\n  if(a===\"del\"){ if(confirm(\"حذف المشروع وكل محادثاته؟\")) call(\"/v1/projects/\"+id+\"/delete\",{}).then(function(){ if(id===session) newProject(); loadProjects() }); return }\n  openProject(id);\n}\n$(\"projs\").addEventListener(\"click\",projClick); $(\"plist2\").addEventListener(\"click\",projClick);\n$(\"newp\").onclick=newProject; $(\"newp2\").onclick=newProject; $(\"nbtn\").onclick=newProject;\n$(\"pbtn\").onclick=function(){$(\"psheet\").classList.add(\"on\")};\n$(\"pclose\").onclick=function(){$(\"psheet\").classList.remove(\"on\")};\n$(\"psheet\").addEventListener(\"click\",function(e){if(e.target===this)this.classList.remove(\"on\")});\n(function(){ var id=\"\"; try{id=localStorage.getItem(\"bala_proj\")||\"\"}catch(e){} if(id&&KEY) openProject(id); loadProjects(); })();\nrefresh(); setInterval(refresh,20000);\n</script>\n</body>\n</html>\n";
