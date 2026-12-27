// Free AI Gateway v25 — Bala Code (chat-style UI + live voice text + model quota sheet + projects + rolling memory)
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
//   SEARCH_KEY      -> optional Tavily key for web search (keyless fallback exists)
//   TELEGRAM_BOT_TOKEN -> optional; Bala Code Telegram bot (@balacode_sameh_bot)
//   APMIX_KEY       -> apmix.ai (Hy4 Flash Free, 5M free tokens at 0.1x)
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
  { id: "or-glm",      type: "openai", url: "https://openrouter.ai/api/v1/chat/completions",                           key: "OPENROUTER_KEY", model: "z-ai/glm-5.3:free",            tasks: ["code", "chat"],         dailyLimit: 50 },
  { id: "or-nem-vl",   type: "openai", url: "https://openrouter.ai/api/v1/chat/completions",                           key: "OPENROUTER_KEY", model: "nvidia/nemotron-3.5-super-vl:free", tasks: ["vision", "chat"],  dailyLimit: 50 },
  { id: "gemini-36",   type: "openai", url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", key: "GEMINI_KEY",     model: "gemini-3.6-flash",             tasks: ["chat", "code", "vision"], dailyLimit: 500 },
  { id: "groq-20b",    type: "openai", url: "https://api.groq.com/openai/v1/chat/completions",                         key: "GROQ_KEY",       model: "openai/gpt-oss-20b",           tasks: ["chat"],                 dailyLimit: 1000 },
  { id: "hy4",         type: "openai", url: "https://api.apmix.ai/v1/chat/completions",                                key: "APMIX_KEY",      model: "hy4-flash-free",               tasks: ["chat", "code"],         dailyLimit: 2000, maxTokens: 4096, timeoutMs: 60000 },
];

// Order tried for each task (first = preferred).
const ROUTES = {
  chat:   ["gemini-4", "groq", "groq-qwen", "gemini-36", "gemini-lite", "gemma", "groq-20b", "cf-gemma", "nvidia", "kilo", "or-gemma", "or-glm", "cf-kimi", "hy4"],
  code:   ["or-coder", "or-glm", "kilo", "gemini-4", "gemini-flash", "gemini-36", "groq", "groq-qwen", "cf-coder", "nvidia", "cf-kimi", "hy4"],
  vision: ["gemini-lite", "gemini-flash", "gemini-36", "or-nem-vl", "groq-qwen", "or-gemma", "cf-gemma"],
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

// PWA: installable on the phone home screen (manifest + icons, no secrets).
const MANIFEST = JSON.stringify({
  name: "Bala Code AI", short_name: "Bala Code", start_url: "/", scope: "/",
  display: "standalone", background_color: "#0A1228", theme_color: "#0A1228",
  icons: [
    { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
  ],
});
function png(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Response(bytes, { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=604800", ...CORS } });
}
const ICON_192 = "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";
const ICON_512 = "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";

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    const url = new URL(request.url);

    try {
      if (url.pathname === "/" && request.method === "GET") return html(TEST_PAGE);
      if (url.pathname === "/manifest.webmanifest") return new Response(MANIFEST, { headers: { "Content-Type": "application/manifest+json", ...CORS } });
      if (url.pathname === "/icon-192.png" || url.pathname === "/apple-touch-icon.png") return png(ICON_192);
      if (url.pathname === "/icon-512.png") return png(ICON_512);

      if (url.pathname === "/telegram/webhook" && request.method === "POST") return await telegramWebhook(request, env, ctx);
      if (url.pathname === "/telegram/setup" && request.method === "GET") return await telegramSetup(request, env, url);
      if (url.pathname === "/team" && request.method === "GET") return new Response(TEAM_PAGE,{headers:{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store, no-cache, must-revalidate"}});
      if (url.pathname === "/team/messages" && request.method === "GET") return await teamList(request, env, url, ctx);
      if (url.pathname === "/team/threads") return await teamThreads(request, env, url);
      if (url.pathname === "/team/thread" && request.method === "POST") return await teamThreads(request, env, url);
      if (url.pathname === "/team/message" && request.method === "POST") return await teamPost(request, env, ctx);
      if (url.pathname === "/team/file" && request.method === "POST") return await teamFile(request, env, ctx);
      if (url.pathname.startsWith("/team/download/") && request.method === "GET") return await teamDownload(request, env, url);
      if (url.pathname === "/team/tasks") return await teamTasks(request, env, url);
      if (url.pathname === "/team/search" && request.method === "GET") return await teamSearch(request, env, url);
      if (url.pathname === "/team/pin" && request.method === "POST") return await teamPin(request, env);
      if (url.pathname === "/team/vote" && request.method === "POST") return await teamVote(request, env);
      if (url.pathname === "/team/react" && request.method === "POST") return await teamReact(request, env);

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
// Telegram bot (@balacode_sameh_bot): webhook inside the gateway, so replies
// use the same models/history and no gateway key leaves the Worker.
// The webhook secret_token is the GATEWAY_KEY itself (set by /telegram/setup).
// ---------------------------------------------------------------------------
const TG_BOT = "balacode_sameh_bot";


// ---------------------------------------------------------------------------
// Team room: Sameh + بيكاتشو (leader) + ميمو + بلا كود + زيكو, one shared memory.
// Auth: shared team code, only its SHA-256 hash lives in this public code.
// ---------------------------------------------------------------------------
const TEAM_CODE_HASH = "c7d7abf4dd9121f5fb2d824db21ae269c40c17481fcb0ebab559bdb12f39959a";
const TEAM_ROLES = {
  "سامح": "صاحب الفريق",
  "بيكاتشو": "قائد الفريق، يوتيوب وحسابات ومتابعة",
  "ميمو": "فيس وإنستجرام ونشر سوشيال",
  "بلا كود": "مبرمج وباحث، مراجعة كود وملفات",
  "زيكو": "مساعدة ومراجعة",
  "Gemini": "نموذج مشارك — ناديه بـ @Gemini",
  "Groq": "نموذج مشارك — ناديه بـ @Groq",
  "Coder": "نموذج برمجة مشارك — ناديه بـ @Coder",
  "Qwen": "نموذج مشارك — ناديه بـ @Qwen",
  "Gemma": "نموذج مشارك — ناديه بـ @Gemma",
  "GLM": "نموذج مشارك — ناديه بـ @GLM",
  "Kimi": "نموذج مشارك — ناديه بـ @Kimi",
  "Kilo": "نموذج مشارك — ناديه بـ @Kilo",
  "Hy4": "نصوص طويلة وتحليل عميق — ناديه بـ @Hy4",
};
const TEAM_BOTS = ["بيكاتشو", "ميمو", "زيكو"];
// Gateway models as independent room members: reply only when سامح/بيكاتشو mention them.
const TEAM_MODELS = [
  { sender: "Gemini", provider: "gemini-4", mention: /@gemini|جيمني|جيميني|\bgemini\b/i },
  { sender: "Groq", provider: "groq", mention: /@groq|جروك|\bgroq\b/i },
  { sender: "Coder", provider: "or-coder", mention: /@coder|كودر|\bcoder\b/i },
  { sender: "Qwen", provider: "groq-qwen", mention: /@qwen|كوين|\bqwen\b/i },
  { sender: "Gemma", provider: "gemma", mention: /@gemma|جيما|\bgemma\b/i },
  { sender: "GLM", provider: "or-glm", mention: /@glm|\bglm\b/i },
  { sender: "Kimi", provider: "cf-kimi", mention: /@kimi|كيمي|\bkimi\b/i },
  { sender: "Kilo", provider: "kilo", mention: /@kilo|\bkilo\b/i },
  { sender: "Hy4", provider: "hy4", mention: /@hy4|هاي\s?فور|\bhy4\b/i },
];
async function teamAuthed(request, body) {
  const code = request.headers.get("x-team-code") || (body && body.code) || "";
  if (!code) return false;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code));
  const hex = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
  return hex === TEAM_CODE_HASH;
}
async function teamThreadId(env, raw) {
  const id = Number(raw) || 1;
  const row = await env.DB.prepare("SELECT id FROM team_threads WHERE id = ?").bind(id).first().catch(() => null);
  return row ? id : 1;
}
async function teamThreads(request, env, url) {
  const body = request.method === "GET" ? null : await request.json().catch(() => null);
  if (!(await teamAuthed(request, body || { code: url.searchParams.get("code") || "" }))) return json({ error: "bad team code" }, 401);
  await ensureSchema(env);
  if (request.method === "GET") {
    const { results } = await env.DB.prepare("SELECT id, title, created, updated FROM team_threads ORDER BY id = 1 DESC, updated DESC LIMIT 100").all();
    return json({ threads: results });
  }
  if (request.method === "POST") {
    const title = String((body && body.title) || "").trim().slice(0, 120) || "مهمة جديدة";
    const ins = await env.DB.prepare("INSERT INTO team_threads (title, created, updated) VALUES (?, ?, ?)").bind(title, Date.now(), Date.now()).run();
    return json({ ok: true, id: ins.meta.last_row_id, title });
  }
  if (request.method === "PATCH") {
    const id = Number(body && body.id);
    if (!id) return json({ error: "id required" }, 400);
    if (body.delete) {
      if (id === 1) return json({ error: "main thread cannot be deleted" }, 400);
      await env.DB.batch([
        env.DB.prepare("DELETE FROM team_pending WHERE thread_id = ?").bind(id),
        env.DB.prepare("DELETE FROM team_discussion_replies WHERE disc_id IN (SELECT id FROM team_discussions WHERE thread_id = ?)").bind(id),
        env.DB.prepare("DELETE FROM team_discussions WHERE thread_id = ?").bind(id),
        env.DB.prepare("DELETE FROM team_messages WHERE thread_id = ?").bind(id),
        env.DB.prepare("DELETE FROM team_threads WHERE id = ?").bind(id),
      ]);
      return json({ ok: true });
    }
    const title = String(body.title || "").trim().slice(0, 120);
    if (!title) return json({ error: "title required" }, 400);
    await env.DB.prepare("UPDATE team_threads SET title = ?, updated = ? WHERE id = ?").bind(title, Date.now(), id).run();
    return json({ ok: true });
  }
  return json({ error: "method" }, 405);
}
async function teamList(request, env, url, ctx) {
  if (!(await teamAuthed(request, null))) return json({ error: "bad team code" }, 401);
  await ensureSchema(env);
  if (ctx && ctx.waitUntil) ctx.waitUntil(teamProcessPending(env, ctx, request.url).catch(() => {}));
  const after = Number(url.searchParams.get("after") || 0);
  const threadId = await teamThreadId(env, url.searchParams.get("thread"));
  const { results } = await env.DB.prepare("SELECT m.id, m.sender, m.content, m.ts, m.pinned, m.reply_to, m.meeting, m.thread_id, m.quote_to, q.sender AS q_sender, substr(q.content, 1, 300) AS q_content FROM team_messages m LEFT JOIN team_messages q ON q.id = m.quote_to WHERE m.thread_id = ? AND m.id > ? ORDER BY m.id ASC LIMIT 200").bind(threadId, after).all();
  if (url.searchParams.get("light") === "1") return json({ messages: results, thread_id: threadId });
  const pinned = (await env.DB.prepare("SELECT id, sender, content, ts FROM team_messages WHERE thread_id = ? AND pinned = 1 ORDER BY id DESC LIMIT 20").bind(threadId).all()).results;
  const status = (await env.DB.prepare("SELECT sender, ok, latency, ts FROM team_model_status").all()).results;
  const votes = (await env.DB.prepare("SELECT msg_id, votes FROM team_votes").all()).results;
  const activity = (await env.DB.prepare("SELECT sender, status, ts FROM team_pending WHERE thread_id = ? ORDER BY id ASC LIMIT 20").bind(threadId).all().catch(() => ({ results: [] }))).results;
  const reactions = (await env.DB.prepare("SELECT msg_id, sender, emoji FROM team_reactions").all().catch(() => ({ results: [] }))).results;
  const lastSeen = (await env.DB.prepare("SELECT sender, MAX(ts) AS ts FROM team_messages GROUP BY sender").all().catch(() => ({ results: [] }))).results;
  return json({ messages: results, roles: TEAM_ROLES, pinned, status, votes, activity, reactions, lastSeen, thread_id: threadId });
}
async function teamPost(request, env, ctx) {
  const body = await request.json().catch(() => null);
  if (!body || !(await teamAuthed(request, body))) return json({ error: "bad team code" }, 401);
  const sender = String(body.sender || "").trim();
  const content = String(body.content || "").trim().slice(0, 20000);
  if (!TEAM_ROLES[sender] || !content) return json({ error: "unknown sender or empty content" }, 400);
  await ensureSchema(env);
  const participant = x => TEAM_MODELS.some(m => m.sender === x) || x === "بلا كود" || TEAM_BOTS.includes(x);
  const meetingList = Array.isArray(body.meeting) ? [...new Set(body.meeting.filter(participant))].slice(0, 12) : [];
  const splitList = Array.isArray(body.split) ? [...new Set(body.split.filter(participant))].slice(0, 12) : [];
  let discList = Array.isArray(body.discussion) ? [...new Set(body.discussion.filter(participant))].slice(0, 12) : [];
  const canLead = sender === "سامح" || sender === "بيكاتشو";
  // Discussion is the default/normal mode, but naming ONE model with @Tag
  // means talk to it directly — no rounds. Unchecking everyone also sends
  // a plain message (empty discussion list falls through to normal flow).
  const atMentions = content.match(/@(gemini|groq|coder|qwen|gemma|glm|kimi|kilo|hy4)\b/gi) || [];
  const isDisc = discList.length >= 1 && canLead && atMentions.length !== 1;
  const isSplit = !isDisc && splitList.length >= 1 && canLead;
  const isMeeting = !isDisc && !isSplit && meetingList.length >= 1 && canLead;
  // Coordinator (phase 1): discussion with >3 models -> best 3 by specialty
  // keywords; bots and بلا كود selected stay. Meeting/split/@mention unchanged.
  let coordNote = null;
  if (isDisc) {
    const models = discList.filter(x => TEAM_MODELS.some(m => m.sender === x));
    if (models.length > 3) {
      const KW = { Coder: /كود|برمج|خطأ|bug|code|debug/i, GLM: /نقد|مراجع|عيوب|نشر/i, Qwen: /عربي|ترجم|صياغ/i, Gemma: /شرح بسيط|مبتدئ|يعني ايه|يعني إيه/i, Hy4: /طويل|ملف|تحليل عميق/i, Kimi: /طويل|ملف|مستند/i, Kilo: /أفكار|افكار|عنوان|تسويق/i, Groq: /سرعة|سريع|ملخص قصير|نقط/i, Gemini: /خطة|قرار|مقارن|تحليل/i };
      const scored = models.map((x, i) => ({ x, i, score: (KW[x] && KW[x].test(content) ? 2 : 0) + (x === "Gemini" ? 1 : 0) }))
        .sort((a, b) => b.score - a.score || a.i - b.i);
      const chosen = scored.slice(0, 3).map(o => o.x);
      discList = discList.filter(x => !models.includes(x) || chosen.includes(x));
      coordNote = "🎯 المنسّق اختار أنسب 3 للرد حسب التخصص: " + chosen.map(x => "@" + x).join("، ") + " — الباقي يسكت أو يضيف جديد بس.";
    }
  }
  const threadId = await teamThreadId(env, body.thread_id);
  // Reply-to (quote): separate from reply_to, which links meeting/split cards
  // to their question. Validated to exist in the same thread.
  let quoteTo = Number(body.quote_to) || null;
  let quotedSender = null;
  if (quoteTo) {
    const q = await env.DB.prepare("SELECT sender FROM team_messages WHERE id = ? AND COALESCE(thread_id, 1) = ?").bind(quoteTo, threadId).first().catch(() => null);
    if (q) quotedSender = q.sender; else quoteTo = null;
  }
  const ins = await env.DB.prepare("INSERT INTO team_messages (sender, content, ts, meeting, thread_id, quote_to) VALUES (?, ?, ?, ?, ?, ?)").bind(sender, content, Date.now(), isDisc ? 7 : isSplit ? 3 : isMeeting ? 1 : 0, threadId, quoteTo).run();
  await env.DB.prepare("UPDATE team_threads SET updated = ? WHERE id = ?").bind(Date.now(), threadId).run().catch(() => {});
  const id = ins.meta.last_row_id;
  // Replies run in the background so sending returns instantly. Jobs are
  // persisted in D1 first: a bare ctx.waitUntil was losing replies because
  // generation (provider timeouts 12-30s, fallback routes longer) outlived
  // the ~30s post-response waitUntil window and got killed before the D1
  // insert. Persisted jobs are re-driven by every /team/messages poll.
  const mentionedModels = (sender === "سامح" || sender === "بيكاتشو") ? TEAM_MODELS.filter(m => m.mention.test(content)) : [];
  let splitId = null;
  let discId = null;
  if (isDisc) {
    const dins = await env.DB.prepare("INSERT INTO team_discussions (msg_id, thread_id, question, participants, status, created, updated) VALUES (?, ?, ?, ?, 'جولة 1', ?, ?)").bind(id, threadId, content, JSON.stringify(discList), Date.now(), Date.now()).run();
    discId = dins.meta.last_row_id;
    for (const x of discList) {
      await env.DB.prepare("INSERT INTO team_discussion_replies (disc_id, assignee, round, status, created, updated) VALUES (?, ?, 1, ?, ?, ?)").bind(discId, x, TEAM_BOTS.includes(x) ? "منتظر رد" : "شغال", Date.now(), Date.now()).run();
    }
    await env.DB.prepare("INSERT INTO team_messages (sender, content, ts, reply_to, meeting, thread_id) VALUES ('بيكاتشو', ?, ?, ?, 8, ?)").bind("💬 بدأ النقاش — الجولة 1: كل مشارك يقول رأيه باختصار، وبعدها جولة 2 للنقد والاقتراح على كلام بعض، وفي الآخر خلاصة واحدة.", Date.now(), id, threadId).run();
    if (coordNote) await env.DB.prepare("INSERT INTO team_messages (sender, content, ts, reply_to, meeting, thread_id) VALUES ('بيكاتشو', ?, ?, ?, 8, ?)").bind(coordNote, Date.now(), id, threadId).run();
  }
  if (isSplit) {
    const sins = await env.DB.prepare("INSERT INTO team_splits (msg_id, thread_id, task, participants, status, created, updated) VALUES (?, ?, ?, ?, 'تخطيط', ?, ?)").bind(id, threadId, content, JSON.stringify(splitList), Date.now(), Date.now()).run();
    splitId = sins.meta.last_row_id;
  }
  const jobs = isDisc
    ? discList.filter(x => !TEAM_BOTS.includes(x)).map(x => ({ sender: x, provider: (TEAM_MODELS.find(m => m.sender === x) || {}).provider || "", meeting: 0, kind: "disc-r1", ref_id: discId }))
    : isSplit
    ? [{ sender: "Groq", provider: "groq", meeting: 0, kind: "split-plan", ref_id: splitId }]
    : isMeeting
    ? meetingList.filter(x => !TEAM_BOTS.includes(x)).map(x => ({ sender: x, provider: (TEAM_MODELS.find(m => m.sender === x) || {}).provider || "", meeting: 1 }))
    : mentionedModels.map(m => ({ sender: m.sender, provider: m.provider, meeting: 0 }));
  const addressedOther = (/ميمو|بيكاتشو|زيكو/.test(content) || mentionedModels.length) && !/بلا\s*كود/.test(content);
  // Replying to a model/Bala card continues the discussion with that member.
  const quotedModel = (!isDisc && !isSplit && !isMeeting && (sender === "سامح" || sender === "بيكاتشو") && quotedSender && quotedSender !== sender)
    ? TEAM_MODELS.find(m => m.sender === quotedSender) : null;
  if (quotedModel && !jobs.some(j => j.sender === quotedModel.sender)) {
    jobs.push({ sender: quotedModel.sender, provider: quotedModel.provider, meeting: 0 });
  }
  if (!isDisc && !isSplit && !isMeeting && sender !== "بلا كود" && !TEAM_MODELS.some(m => m.sender === sender) && (/بلا\s*كود/.test(content) || ((sender === "سامح" || sender === "بيكاتشو") && !addressedOther && !quotedModel))) {
    jobs.push({ sender: "بلا كود", provider: "", meeting: 0 });
  }
  for (const j of jobs) {
    await env.DB.prepare("INSERT INTO team_pending (msg_id, sender, provider, status, ts, meeting, thread_id, kind, ref_id) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?)").bind(id, j.sender, j.provider, Date.now(), j.meeting, threadId, j.kind || "reply", j.ref_id || null).run();
  }
  // Bot teammates (ميمو/زيكو/بيكاتشو) reply through their own bots/brain,
  // not gateway jobs: post a summons naming each selected bot with the
  // question; the page shows a waiting card that fills when they reply.
  if (isMeeting || isDisc) {
    for (const bot of (isDisc ? discList : meetingList).filter(x => TEAM_BOTS.includes(x))) {
      await env.DB.prepare("INSERT INTO team_messages (sender, content, ts, reply_to, meeting, thread_id) VALUES ('بيكاتشو', ?, ?, ?, 6, ?)").bind("📣 " + bot + "، مطلوب ردك في " + (isDisc ? "النقاش ده (الجولة 1)" : "الاجتماع ده") + " على سؤال سامح اللي فوق: «" + content.slice(0, 500) + "» — رد هنا في الشات ده.", Date.now(), id, threadId).run();
    }
  }
  if (isDisc && !discList.some(x => !TEAM_BOTS.includes(x))) {
    const claim = await env.DB.prepare("UPDATE team_discussions SET status = 'تجميع', updated = ? WHERE id = ? AND status = 'جولة 1'").bind(Date.now(), discId).run();
    if (claim.meta.changes) await env.DB.prepare("INSERT INTO team_pending (msg_id, sender, provider, status, ts, meeting, thread_id, kind, ref_id) VALUES (?, 'Groq', 'groq', 'pending', ?, 0, ?, 'disc-merge', ?)").bind(id, Date.now(), threadId, discId).run();
  }
  // A bot posting in a thread completes its oldest pending discussion reply.
  if (TEAM_BOTS.includes(sender)) {
    const pendDisc = await env.DB.prepare("SELECT r.id FROM team_discussion_replies r JOIN team_discussions d ON d.id = r.disc_id WHERE r.assignee = ? AND r.status != 'خلص' AND d.thread_id = ? ORDER BY r.id ASC LIMIT 1").bind(sender, threadId).first().catch(() => null);
    if (pendDisc) await env.DB.prepare("UPDATE team_discussion_replies SET status = 'خلص', reply = ?, updated = ? WHERE id = ?").bind(content.slice(0, 4000), Date.now(), pendDisc.id).run();
  }
  // A bot posting in a thread completes its oldest pending split part there.
  if (TEAM_BOTS.includes(sender)) {
    const pendingPart = await env.DB.prepare("SELECT p.id, p.task_id FROM team_split_parts p JOIN team_splits sp ON sp.id = p.split_id WHERE p.assignee = ? AND p.status != 'خلص' AND sp.thread_id = ? ORDER BY p.id ASC LIMIT 1").bind(sender, threadId).first().catch(() => null);
    if (pendingPart) {
      await env.DB.prepare("UPDATE team_split_parts SET status = 'خلص', reply = ?, updated = ? WHERE id = ?").bind(content.slice(0, 6000), Date.now(), pendingPart.id).run();
      if (pendingPart.task_id) await env.DB.prepare("UPDATE team_tasks SET status = 'خلص', updated = ? WHERE id = ?").bind(Date.now(), pendingPart.task_id).run();
    }
  }
  if (jobs.length && ctx && ctx.waitUntil) ctx.waitUntil(teamProcessPending(env, ctx, request.url).catch(() => {}));
  return json({ ok: true, id, thread_id: threadId });
}

// Claim and run persisted reply jobs. A job claimed >45s ago with no reply
// (waitUntil window cut) is reclaimed by a later poll, so replies land even
// when generation is slow; the 25s race guarantees a fallback reply inside
// one window instead of silence.
async function teamProcessPending(env, ctx, requestUrl) {
  await ensureSchema(env);
  const { results } = await env.DB.prepare(
    "SELECT id, msg_id, sender, provider, meeting, COALESCE(thread_id, 1) AS thread_id, COALESCE(kind, 'reply') AS kind, ref_id FROM team_pending WHERE status = 'pending' OR (status = 'running' AND ts < ?) ORDER BY id ASC LIMIT 4"
  ).bind(Date.now() - 45000).all();
  await Promise.all(results.map(async job => {
    const claim = await env.DB.prepare("UPDATE team_pending SET status = 'running', ts = ? WHERE id = ? AND (status = 'pending' OR ts < ?)").bind(Date.now(), job.id, Date.now() - 45000).run();
    if (!claim.meta.changes) return;
    try {
      if (job.kind && job.kind.startsWith("disc-")) {
        await teamDiscJob(env, ctx, requestUrl, job);
        await env.DB.prepare("DELETE FROM team_pending WHERE id = ?").bind(job.id).run();
        return;
      }
      if (job.kind && job.kind.startsWith("split-")) {
        await teamSplitJob(env, ctx, requestUrl, job);
        await env.DB.prepare("DELETE FROM team_pending WHERE id = ?").bind(job.id).run();
        return;
      }
      const t0 = Date.now();
      const reply = await teamGenerateReply(env, ctx, requestUrl, job);
      await env.DB.prepare("INSERT INTO team_model_status (sender, ok, latency, ts) VALUES (?, ?, ?, ?) ON CONFLICT(sender) DO UPDATE SET ok = excluded.ok, latency = excluded.latency, ts = excluded.ts")
        .bind(job.sender, reply.busy ? 0 : 1, Date.now() - t0, Date.now()).run().catch(() => {});
      let suppress = false;
      if (reply.busy) {
        const last = await env.DB.prepare("SELECT content, ts FROM team_messages WHERE sender = ? AND COALESCE(thread_id, 1) = ? ORDER BY id DESC LIMIT 1").bind(job.sender, job.thread_id || 1).first();
        suppress = !!(last && Date.now() - last.ts < 600000 && /مزودي مشغول|النماذج مشغولة/.test(last.content));
      }
      if (!suppress) await env.DB.prepare("INSERT INTO team_messages (sender, content, ts, reply_to, meeting, thread_id) VALUES (?, ?, ?, ?, ?, ?)").bind(job.sender, reply.text, Date.now(), job.meeting ? job.msg_id : null, job.meeting ? 2 : 0, job.thread_id || 1).run();
      await env.DB.prepare("DELETE FROM team_pending WHERE id = ?").bind(job.id).run();
    } catch (e) {
      await env.DB.prepare("UPDATE team_pending SET status = 'pending', ts = ? WHERE id = ?").bind(Date.now(), job.id).run();
    }
  }));
}
const TEAM_FALLBACKS = {
  "Gemini": ["gemini-36", "gemini-lite", "gemma", "groq"],
  "Groq": ["groq", "groq-20b", "gemini-lite", "gemma"],
  "Coder": ["or-coder", "kilo", "groq", "gemini-36"],
  "Qwen": ["groq-qwen", "groq", "gemma", "kilo"],
  "Gemma": ["gemma", "gemini-lite", "groq-20b", "kilo"],
  "GLM": ["or-glm", "kilo", "groq", "gemini-lite"],
  "Kimi": ["cf-kimi", "kilo", "groq", "gemma"],
  "Kilo": ["kilo", "groq", "gemma", "gemini-lite"],
  "Hy4": ["hy4", "groq", "gemini-lite", "gemma"],
  "بلا كود": ["groq", "gemini-36", "gemini-lite", "gemma"],
};
async function teamGenerateReply(env, ctx, requestUrl, job) {
  const isBala = job.sender === "بلا كود";
  const { results } = await env.DB.prepare("SELECT m.sender, m.content, q.sender AS q_sender, substr(q.content, 1, 600) AS q_content FROM team_messages m LEFT JOIN team_messages q ON q.id = m.quote_to WHERE COALESCE(m.thread_id, 1) = ? ORDER BY m.id DESC LIMIT 12").bind(job.thread_id || 1).all();
  const transcript = results.reverse().map(m => m.sender + ": " + (m.q_sender ? "[ردًا على " + m.q_sender + ": «" + m.q_content + "»] " : "") + m.content.slice(0, isBala ? 800 : 2000)).join("\n");
  const system = isBala
    ? "أنت بلا كود، المبرمج والباحث في فريق سامح، وقائد الفريق بيكاتشو. دي غرفة الفريق المشتركة وكل الرسايل ظاهرة للكل وبتتحفظ. اقرا المحادثة ورد بذكاء على آخر رسالة في اختصاصك، بالمصري العامي وباختصار، وما تكررش كلام غيرك. لو المهمة لغيرك، وجّهها لصاحبها باسمه."
    : "أنت " + job.sender + "، نموذج مشارك في غرفة قيادة سامح مع بيكاتشو القائد وميمو وبلا كود وزيكو ونماذج تانية. سامح ناداك باسمك، اقرا المحادثة والملفات المرفقة فيها ورد بنفسك بالمصري العامي وباختصار، وما تكررش كلام غيرك. ما تناديش نماذج تانية.";
  // Fallback chain instead of one forced provider: the old payload.only =
  // "gemini-4" could never succeed because gemini-4's own timeout is 30s
  // while the reply race below cut at 25s, so Gemini always posted the
  // busy note. Fast providers first, 7s cap each, 4 tries inside the race.
  const payload = { session: "team-room-" + (job.thread_id || 1) + "-" + job.msg_id + (isBala ? "" : "-" + job.sender),
    route: TEAM_FALLBACKS[job.sender] || [job.provider].filter(Boolean),
    providerTimeoutMs: job.sender === "Hy4" ? 25000 : 7000, max_tokens: job.sender === "Hy4" ? 4096 : 1024,
    messages: [
    { role: "system", content: system },
    { role: "user", content: "محادثة غرفة الفريق:\n" + transcript + "\n\nردك كـ" + (isBala ? "بوت بلا كود" : job.sender) + ":" },
  ] };
  const inner = new Request(requestUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  const gen = (async () => {
    const res = await chat(inner, env, ctx).catch(() => null);
    const data = res ? await res.json().catch(() => null) : null;
    const text = data && data.choices && data.choices[0] && data.choices[0].message.content;
    if (!text) return null;
    // Identity rule: if a fallback model actually answered, say so.
    const primary = (TEAM_FALLBACKS[job.sender] || [])[0];
    if (!isBala && data.provider && primary && data.provider !== primary) {
      const info = MODEL_INFO[data.provider];
      return "(ردّ عليك فعليًا نموذج " + (info ? info.name : data.model || data.provider) + " لأن مزودي الأساسي مشغول)\n" + text;
    }
    return text;
  })();
  const reply = await Promise.race([gen, new Promise(r => setTimeout(() => r(null), 29000))]);
  if (reply) return { text: String(reply).slice(0, 8000), busy: false };
  return { text: isBala
    ? "أنا موجود يا سامح، بس النماذج مشغولة دلوقتي. ابعت تاني بعد شوية وأرد عليك."
    : "أنا موجود يا سامح، بس مزودي مشغول دلوقتي. ناديني تاني بعد شوية.", busy: true };
}

// Split-task workflow (Sameh: each member does ONE part, then merge — token
// saving: planner sees the task once, each participant sees only its part +
// a short brief, merger sees only the parts; nobody answers everything).
async function teamCallModel(env, ctx, requestUrl, sender, system, user, maxTokens, tag) {
  const payload = { session: "team-split-" + tag, route: TEAM_FALLBACKS[sender] || ["groq"],
    providerTimeoutMs: 7000, max_tokens: maxTokens || 1024,
    messages: [{ role: "system", content: system }, { role: "user", content: user }] };
  const inner = new Request(requestUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  const gen = (async () => {
    const res = await chat(inner, env, ctx).catch(() => null);
    const data = res ? await res.json().catch(() => null) : null;
    return (data && data.choices && data.choices[0] && data.choices[0].message.content) || null;
  })();
  const text = await Promise.race([gen, new Promise(r => setTimeout(() => r(null), 29000))]);
  return text ? String(text).trim() : null;
}
async function teamSplitJob(env, ctx, requestUrl, job) {
  const t0 = Date.now();
  const done = async ok => { await env.DB.prepare("INSERT INTO team_model_status (sender, ok, latency, ts) VALUES (?, ?, ?, ?) ON CONFLICT(sender) DO UPDATE SET ok = excluded.ok, latency = excluded.latency, ts = excluded.ts").bind(job.sender, ok ? 1 : 0, Date.now() - t0, Date.now()).run().catch(() => {}); };
  if (job.kind === "split-plan") {
    const split = await env.DB.prepare("SELECT * FROM team_splits WHERE id = ?").bind(job.ref_id).first();
    if (!split || split.status !== "تخطيط") return;
    const participants = JSON.parse(split.participants || "[]");
    const planned = await teamCallModel(env, ctx, requestUrl, "Groq",
      "أنت مخطط مهام. قسّم المهمة لأجزاء مختلفة غير مكررة، جزء لكل مشارك. رد بمصفوفة JSON فقط من نصوص قصيرة بالمصري، من غير أي شرح.",
      "المهمة: " + split.task.slice(0, 2000) + "\nالمشاركون بالترتيب: " + participants.join("، ") + "\nعدد الأجزاء المطلوب: " + participants.length,
      600, "plan-" + split.id);
    let parts = null;
    try { const m = planned && planned.match(/\[[\s\S]*\]/); if (m) parts = JSON.parse(m[0]); } catch (e) {}
    if (!Array.isArray(parts) || parts.length !== participants.length || parts.some(x => !String(x).trim())) {
      parts = participants.map((x, i) => "الجزء " + (i + 1) + " من " + participants.length + ": نفّذ جانبًا واحدًا مختلفًا من المهمة يناسب دورك (" + (TEAM_ROLES[x] || x) + ")، من غير تكرار باقي الجوانب.");
    }
    await env.DB.prepare("UPDATE team_splits SET status = 'شغال', updated = ? WHERE id = ?").bind(Date.now(), split.id).run();
    const lines = [];
    for (let i = 0; i < participants.length; i++) {
      const part = String(parts[i]).trim().slice(0, 600);
      const tins = await env.DB.prepare("INSERT INTO team_tasks (title, assignee, status, created, updated) VALUES (?, ?, 'شغال', ?, ?)").bind("🧩 جزء " + (i + 1) + ": " + part.slice(0, 200), participants[i], Date.now(), Date.now()).run();
      const isBot = TEAM_BOTS.includes(participants[i]);
      const pins = await env.DB.prepare("INSERT INTO team_split_parts (split_id, assignee, part, status, task_id, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(split.id, participants[i], part, isBot ? "منتظر رد" : "شغال", tins.meta.last_row_id, Date.now(), Date.now()).run();
      if (isBot) {
        await env.DB.prepare("INSERT INTO team_messages (sender, content, ts, reply_to, meeting, thread_id) VALUES ('بيكاتشو', ?, ?, ?, 6, ?)").bind("📣 " + participants[i] + "، جزئك في المهمة المقسمة: " + part + " — نفّذه ورد هنا في الشات ده، وجزئك هيتسجل ويتجمع.", Date.now(), split.msg_id, split.thread_id).run();
      } else {
        await env.DB.prepare("INSERT INTO team_pending (msg_id, sender, provider, status, ts, meeting, thread_id, kind, ref_id) VALUES (?, ?, '', 'pending', ?, 0, ?, 'split-part', ?)").bind(split.msg_id, participants[i], Date.now(), split.thread_id, pins.meta.last_row_id).run();
      }
      lines.push((i + 1) + ". " + participants[i] + ": " + part);
    }
    await env.DB.prepare("INSERT INTO team_messages (sender, content, ts, reply_to, meeting, thread_id) VALUES ('بيكاتشو', ?, ?, ?, 4, ?)").bind("🧩 اتقسمت المهمة على " + participants.length + "، كل واحد جزء واحد بس:\n" + lines.join("\n"), Date.now(), split.msg_id, split.thread_id).run();
    await done(!!planned);
    if (!participants.some(x => !TEAM_BOTS.includes(x))) {
      const claim = await env.DB.prepare("UPDATE team_splits SET status = 'تجميع', updated = ? WHERE id = ? AND status = 'شغال'").bind(Date.now(), split.id).run();
      if (claim.meta.changes) await env.DB.prepare("INSERT INTO team_pending (msg_id, sender, provider, status, ts, meeting, thread_id, kind, ref_id) VALUES (?, 'Groq', 'groq', 'pending', ?, 0, ?, 'split-merge', ?)").bind(split.msg_id, Date.now(), split.thread_id, split.id).run();
    }
    if (ctx && ctx.waitUntil) ctx.waitUntil(teamProcessPending(env, ctx, requestUrl).catch(() => {}));
    return;
  }
  if (job.kind === "split-part") {
    const part = await env.DB.prepare("SELECT * FROM team_split_parts WHERE id = ?").bind(job.ref_id).first();
    if (!part || part.status === "خلص") return;
    const split = await env.DB.prepare("SELECT * FROM team_splits WHERE id = ?").bind(part.split_id).first();
    const reply = await teamCallModel(env, ctx, requestUrl, part.assignee,
      "أنت " + part.assignee + " في غرفة قيادة سامح. نفّذ جزئك بس باختصار ووضوح بالمصري، وما تعملش باقي أجزاء المهمة ولا تكررها.",
      "المهمة باختصار: " + split.task.slice(0, 500) + "\nجزئك أنت بس: " + part.part,
      1024, "part-" + part.id);
    const text = (reply || "مزودي مشغول دلوقتي، الجزء ده محتاج إعادة.").slice(0, 6000);
    await env.DB.prepare("UPDATE team_split_parts SET status = 'خلص', reply = ?, updated = ? WHERE id = ?").bind(text, Date.now(), part.id).run();
    if (part.task_id) await env.DB.prepare("UPDATE team_tasks SET status = 'خلص', updated = ? WHERE id = ?").bind(Date.now(), part.task_id).run();
    await env.DB.prepare("INSERT INTO team_messages (sender, content, ts, reply_to, meeting, thread_id) VALUES (?, ?, ?, ?, 4, ?)").bind(part.assignee, "🧩 جزئي: " + part.part + "\n" + text, Date.now(), split.msg_id, split.thread_id).run();
    await done(!!reply);
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM team_split_parts WHERE split_id = ? AND status != 'خلص' AND assignee NOT IN ('بيكاتشو', 'ميمو', 'زيكو')").bind(split.id).first();
    if (left && left.n === 0) {
      const claim = await env.DB.prepare("UPDATE team_splits SET status = 'تجميع', updated = ? WHERE id = ? AND status = 'شغال'").bind(Date.now(), split.id).run();
      if (claim.meta.changes) {
        await env.DB.prepare("INSERT INTO team_pending (msg_id, sender, provider, status, ts, meeting, thread_id, kind, ref_id) VALUES (?, 'Groq', 'groq', 'pending', ?, 0, ?, 'split-merge', ?)").bind(split.msg_id, Date.now(), split.thread_id, split.id).run();
        if (ctx && ctx.waitUntil) ctx.waitUntil(teamProcessPending(env, ctx, requestUrl).catch(() => {}));
      }
    }
    return;
  }
  if (job.kind === "split-merge") {
    const split = await env.DB.prepare("SELECT * FROM team_splits WHERE id = ?").bind(job.ref_id).first();
    if (!split || split.status === "خلص") return;
    const { results: allParts } = await env.DB.prepare("SELECT assignee, part, reply, status FROM team_split_parts WHERE split_id = ? ORDER BY id ASC").bind(split.id).all();
    const results = allParts.filter(r => r.status === "خلص" && r.reply);
    const pendingBots = allParts.filter(r => r.status !== "خلص");
    const merged = results.length ? await teamCallModel(env, ctx, requestUrl, "Groq",
      "أنت مجمّع نتائج. ادمج الأجزاء في نتيجة واحدة نهائية منظمة بالمصري، من غير تكرار ومن غير إضافة من عندك.",
      "المهمة: " + split.task.slice(0, 1000) + "\n\nالأجزاء:\n" + results.map((r, i) => "جزء " + (i + 1) + " (" + r.assignee + "): " + String(r.reply || "").slice(0, 2000)).join("\n\n"),
      1500, "merge-" + split.id) : null;
    const pendingNote = pendingBots.length ? "\n\n⏳ أجزاء لسه منتظرة رد أصحابها (هتظهر في بطاقات الانتظار لما يردوا):\n" + pendingBots.map(r => "- " + r.assignee + ": " + r.part).join("\n") : "";
    const body = (merged || results.map((r, i) => "جزء " + (i + 1) + " (" + r.assignee + "):\n" + (r.reply || "")).join("\n\n") || "لسه مفيش أجزاء خلصت.") + pendingNote;
    const partsText = allParts.map((r, i) => "جزء " + (i + 1) + " — " + r.assignee + ": " + r.part + "\n" + (r.reply || "(منتظر رد)")).join("\n\n");
    await env.DB.prepare("INSERT INTO team_messages (sender, content, ts, reply_to, meeting, thread_id) VALUES ('بيكاتشو', ?, ?, ?, 5, ?)").bind("✅ النتيجة المجمعة:\n" + body + "\n\n— الأجزاء —\n" + partsText, Date.now(), split.msg_id, split.thread_id).run();
    await env.DB.prepare("UPDATE team_splits SET status = 'خلص', updated = ? WHERE id = ?").bind(Date.now(), split.id).run();
    await done(!!merged);
  }
}

// Discussion mode (Sameh: let them talk and propose to each other, bounded):
// round 1 brief opinions, round 2 critique/proposals by name on truncated
// round-1 replies, then ONE summary. Max 2 rounds — no reply loops, and
// each participant only ever sees the question + short excerpts (tokens).
async function teamDiscAdvance(env, ctx, requestUrl, disc) {
  const participants = JSON.parse(disc.participants || "[]");
  const models = participants.filter(x => !TEAM_BOTS.includes(x));
  if (disc.status === "جولة 1") {
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM team_discussion_replies WHERE disc_id = ? AND round = 1 AND status != 'خلص' AND assignee NOT IN ('بيكاتشو', 'ميمو', 'زيكو')").bind(disc.id).first();
    if (left && left.n > 0) return;
    const claim = await env.DB.prepare("UPDATE team_discussions SET status = 'جولة 2', updated = ? WHERE id = ? AND status = 'جولة 1'").bind(Date.now(), disc.id).run();
    if (!claim.meta.changes) return;
    await env.DB.prepare("INSERT INTO team_messages (sender, content, ts, reply_to, meeting, thread_id) VALUES ('بيكاتشو', ?, ?, ?, 8, ?)").bind("💬 الجولة 1 خلصت — الجولة 2: كل واحد يقرأ كلام الباقيين ويقترح تحسين أو ينقد نقطة بالاسم.", Date.now(), disc.msg_id, disc.thread_id).run();
    for (const x of participants) {
      await env.DB.prepare("INSERT INTO team_discussion_replies (disc_id, assignee, round, status, created, updated) VALUES (?, ?, 2, ?, ?, ?)").bind(disc.id, x, TEAM_BOTS.includes(x) ? "منتظر رد" : "شغال", Date.now(), Date.now()).run();
      if (TEAM_BOTS.includes(x)) {
        await env.DB.prepare("INSERT INTO team_messages (sender, content, ts, reply_to, meeting, thread_id) VALUES ('بيكاتشو', ?, ?, ?, 6, ?)").bind("📣 " + x + "، الجولة 2 من النقاش: اقرأ ردود الجولة 1 اللي فوق واقترح تحسين أو انقد نقطة بالاسم — رد هنا في الشات ده.", Date.now(), disc.msg_id, disc.thread_id).run();
      } else {
        await env.DB.prepare("INSERT INTO team_pending (msg_id, sender, provider, status, ts, meeting, thread_id, kind, ref_id) VALUES (?, ?, '', 'pending', ?, 0, ?, 'disc-r2', ?)").bind(disc.msg_id, x, Date.now(), disc.thread_id, disc.id).run();
      }
    }
    if (!models.length) {
      const c2 = await env.DB.prepare("UPDATE team_discussions SET status = 'تجميع', updated = ? WHERE id = ? AND status = 'جولة 2'").bind(Date.now(), disc.id).run();
      if (c2.meta.changes) await env.DB.prepare("INSERT INTO team_pending (msg_id, sender, provider, status, ts, meeting, thread_id, kind, ref_id) VALUES (?, 'Groq', 'groq', 'pending', ?, 0, ?, 'disc-merge', ?)").bind(disc.msg_id, Date.now(), disc.thread_id, disc.id).run();
    }
    if (ctx && ctx.waitUntil) ctx.waitUntil(teamProcessPending(env, ctx, requestUrl).catch(() => {}));
    return;
  }
  if (disc.status === "جولة 2") {
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM team_discussion_replies WHERE disc_id = ? AND round = 2 AND status != 'خلص' AND assignee NOT IN ('بيكاتشو', 'ميمو', 'زيكو')").bind(disc.id).first();
    if (left && left.n > 0) return;
    const claim = await env.DB.prepare("UPDATE team_discussions SET status = 'تجميع', updated = ? WHERE id = ? AND status = 'جولة 2'").bind(Date.now(), disc.id).run();
    if (!claim.meta.changes) return;
    await env.DB.prepare("INSERT INTO team_messages (sender, content, ts, reply_to, meeting, thread_id) VALUES ('بيكاتشو', ?, ?, ?, 8, ?)").bind("💬 الجولة 2 خلصت — بجمع الخلاصة دلوقتي.", Date.now(), disc.msg_id, disc.thread_id).run();
    await env.DB.prepare("INSERT INTO team_pending (msg_id, sender, provider, status, ts, meeting, thread_id, kind, ref_id) VALUES (?, 'Groq', 'groq', 'pending', ?, 0, ?, 'disc-merge', ?)").bind(disc.msg_id, Date.now(), disc.thread_id, disc.id).run();
    if (ctx && ctx.waitUntil) ctx.waitUntil(teamProcessPending(env, ctx, requestUrl).catch(() => {}));
  }
}
async function teamDiscJob(env, ctx, requestUrl, job) {
  const t0 = Date.now();
  const done = async ok => { await env.DB.prepare("INSERT INTO team_model_status (sender, ok, latency, ts) VALUES (?, ?, ?, ?) ON CONFLICT(sender) DO UPDATE SET ok = excluded.ok, latency = excluded.latency, ts = excluded.ts").bind(job.sender, ok ? 1 : 0, Date.now() - t0, Date.now()).run().catch(() => {}); };
  const disc = await env.DB.prepare("SELECT * FROM team_discussions WHERE id = ?").bind(job.ref_id).first();
  if (!disc || disc.status === "خلص") return;
  if (job.kind === "disc-r1" || job.kind === "disc-r2") {
    const round = job.kind === "disc-r1" ? 1 : 2;
    const row = await env.DB.prepare("SELECT * FROM team_discussion_replies WHERE disc_id = ? AND assignee = ? AND round = ?").bind(disc.id, job.sender, round).first();
    if (!row || row.status === "خلص") { await teamDiscAdvance(env, ctx, requestUrl, disc); return; }
    let user;
    if (round === 1) {
      user = "سؤال سامح للنقاش: " + disc.question.slice(0, 1500) + "\nقول رأيك واقتراحك باختصار شديد (٥ سطور بالكتير) بالمصري.";
    } else {
      const { results: r1 } = await env.DB.prepare("SELECT assignee, reply FROM team_discussion_replies WHERE disc_id = ? AND round = 1 AND status = 'خلص' AND reply IS NOT NULL ORDER BY id ASC").bind(disc.id).all();
      const others = r1.filter(r => r.assignee !== job.sender).map(r => r.assignee + ": " + String(r.reply).slice(0, 500)).join("\n\n");
      user = "سؤال سامح: " + disc.question.slice(0, 800) + "\n\nردود الجولة 1 من الباقيين:\n" + (others || "(لسه مفيش ردود)") + "\n\nالجولة 2: اقترح تحسينًا على اقتراح حد بالاسم أو انقد نقطة ضعيفة بالاسم، ولو متفق مع حد قوله. باختصار شديد (٥ سطور بالكتير) بالمصري، وما تكررش رأيك الأول.";
    }
    const reply = await teamCallModel(env, ctx, requestUrl, job.sender,
      "أنت " + job.sender + " في نقاش غرفة قيادة سامح مع فريقه ونماذج تانية. شارك بذكاء واختصار بالمصري، وما تناديش حد لرد جديد — النقاش جولتين بس وبيتقفل بخلاصة.",
      user, 500, "disc-" + disc.id + "-r" + round + "-" + job.sender);
    const text = (reply || "مزودي مشغول دلوقتي، ما قدرتش أشارك في الجولة دي.").slice(0, 4000);
    await env.DB.prepare("UPDATE team_discussion_replies SET status = 'خلص', reply = ?, updated = ? WHERE id = ?").bind(text, Date.now(), row.id).run();
    await env.DB.prepare("INSERT INTO team_messages (sender, content, ts, reply_to, meeting, thread_id) VALUES (?, ?, ?, ?, 8, ?)").bind(job.sender, "💬 جولة " + round + ":\n" + text, Date.now(), disc.msg_id, disc.thread_id).run();
    await done(!!reply);
    const fresh = await env.DB.prepare("SELECT * FROM team_discussions WHERE id = ?").bind(disc.id).first();
    await teamDiscAdvance(env, ctx, requestUrl, fresh);
    return;
  }
  if (job.kind === "disc-merge") {
    const { results: all } = await env.DB.prepare("SELECT assignee, round, reply, status FROM team_discussion_replies WHERE disc_id = ? ORDER BY round ASC, id ASC").bind(disc.id).all();
    const got = all.filter(r => r.status === "خلص" && r.reply);
    const pendingBots = all.filter(r => r.status !== "خلص");
    const merged = got.length ? await teamCallModel(env, ctx, requestUrl, "Groq",
      "أنت مجمّع نقاش. اكتب خلاصة واحدة بالمصري: نقاط الاتفاق، وأحسن اقتراح طلع من النقاش ومين قاله، وأي خلاف مهم لسه مفتوح. باختصار ومن غير إضافة من عندك.",
      "سؤال سامح: " + disc.question.slice(0, 1000) + "\n\nردود النقاش:\n" + got.map(r => "جولة " + r.round + " — " + r.assignee + ": " + String(r.reply).slice(0, 800)).join("\n\n"),
      900, "disc-merge-" + disc.id) : null;
    const pendingNote = pendingBots.length ? "\n\n⏳ ردود لسه منتظرة أصحابها (هتظهر في بطاقات الانتظار لما يردوا):\n" + pendingBots.map(r => "- " + r.assignee + " (جولة " + r.round + ")").join("\n") : "";
    const body = (merged || got.map(r => "جولة " + r.round + " — " + r.assignee + ":\n" + r.reply).join("\n\n") || "لسه مفيش ردود وصلت.") + pendingNote;
    const repliesText = all.map(r => "جولة " + r.round + " — " + r.assignee + ":\n" + (r.reply || "(منتظر رد)")).join("\n\n");
    await env.DB.prepare("INSERT INTO team_messages (sender, content, ts, reply_to, meeting, thread_id) VALUES ('بيكاتشو', ?, ?, ?, 9, ?)").bind("✅ خلاصة النقاش:\n" + body + "\n\n— ردود النقاش —\n" + repliesText, Date.now(), disc.msg_id, disc.thread_id).run();
    await env.DB.prepare("UPDATE team_discussions SET status = 'خلص', updated = ? WHERE id = ?").bind(Date.now(), disc.id).run();
    await done(!!merged);
  }
}

async function teamFile(request, env, ctx) {
  const body = await request.json().catch(() => null);
  if (!body || !(await teamAuthed(request, body))) return json({ error: "bad team code" }, 401);
  const sender = String(body.sender || "").trim();
  const name = String(body.name || "file").slice(0, 120);
  if (!TEAM_ROLES[sender] || !body.data) return json({ error: "unknown sender or no file" }, 400);
  const bytes = Uint8Array.from(atob(String(body.data)), c => c.charCodeAt(0));
  if (bytes.length > 8 * 1024 * 1024) return json({ error: "file too large (8MB max)" }, 413);
  let text = "";
  try {
    if (/\.(xlsx|docx|pptx)$/i.test(name)) text = await extractOfficeText(bytes.buffer);
    else text = new TextDecoder().decode(bytes).replace(/<[^>]+>/g, " ").replace(/[ \t]+/g, " ");
  } catch (e) { text = ""; }
  await ensureSchema(env);
  const fins = await env.DB.prepare("INSERT INTO team_files (name, data, ts) VALUES (?, ?, ?)").bind(name, String(body.data), Date.now()).run();
  const fileId = fins.meta.last_row_id;
  const note = String(body.note || "").trim();
  const content = (note ? note + "\n" : "") + "📎 ملف مرفق: " + name + " [file:" + fileId + "]\n" + (text.trim() ? text.trim().slice(0, 30000) : "[ما طلعش نص مقروء من الملف]");
  const inner = new Request(request.url, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: body.code, sender, content, thread_id: body.thread_id, quote_to: body.quote_to }) });
  return teamPost(inner, env, ctx);
}

async function teamDownload(request, env, url) {
  const code = url.searchParams.get("code") || "";
  if (!(await teamAuthed(request, { code }))) return json({ error: "bad team code" }, 401);
  await ensureSchema(env);
  const id = Number(url.pathname.split("/").pop());
  const row = await env.DB.prepare("SELECT name, data FROM team_files WHERE id = ?").bind(id).first();
  if (!row) return json({ error: "not found" }, 404);
  const bytes = Uint8Array.from(atob(row.data), c => c.charCodeAt(0));
  if (url.searchParams.get("inline")) {
    const ext = (row.name.split(".").pop() || "").toLowerCase();
    const types = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", html: "text/html; charset=utf-8", txt: "text/plain; charset=utf-8", md: "text/plain; charset=utf-8", csv: "text/plain; charset=utf-8", json: "application/json", mp3: "audio/mpeg", mp4: "video/mp4", pdf: "application/pdf" };
    return new Response(bytes, { headers: { "Content-Type": types[ext] || "application/octet-stream", "Content-Security-Policy": "sandbox", "X-Content-Type-Options": "nosniff" } });
  }
  return new Response(bytes, { headers: { "Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(row.name) } });
}
async function teamTasks(request, env, url) {
  const body = request.method === "GET" ? null : await request.json().catch(() => null);
  if (!(await teamAuthed(request, body || { code: url.searchParams.get("code") || "" }))) return json({ error: "bad team code" }, 401);
  await ensureSchema(env);
  if (request.method === "GET") {
    const { results } = await env.DB.prepare("SELECT id, title, assignee, status, created, updated FROM team_tasks ORDER BY status = 'خلص', id DESC LIMIT 100").all();
    return json({ tasks: results });
  }
  if (request.method === "POST") {
    const title = String(body.title || "").trim().slice(0, 300);
    const assignee = String(body.assignee || "").trim();
    if (!title || !TEAM_ROLES[assignee]) return json({ error: "title/assignee required" }, 400);
    const ins = await env.DB.prepare("INSERT INTO team_tasks (title, assignee, status, created, updated) VALUES (?, ?, 'جديد', ?, ?)").bind(title, assignee, Date.now(), Date.now()).run();
    return json({ ok: true, id: ins.meta.last_row_id });
  }
  if (request.method === "PATCH") {
    const id = Number(body.id);
    if (body.delete) { await env.DB.prepare("DELETE FROM team_tasks WHERE id = ?").bind(id).run(); return json({ ok: true }); }
    const status = ["جديد", "شغال", "خلص"].includes(body.status) ? body.status : null;
    if (!id || !status) return json({ error: "id/status required" }, 400);
    await env.DB.prepare("UPDATE team_tasks SET status = ?, updated = ? WHERE id = ?").bind(status, Date.now(), id).run();
    return json({ ok: true });
  }
  return json({ error: "method" }, 405);
}
async function teamSearch(request, env, url) {
  if (!(await teamAuthed(request, { code: url.searchParams.get("code") || "" }))) return json({ error: "bad team code" }, 401);
  await ensureSchema(env);
  const q = String(url.searchParams.get("q") || "").trim().slice(0, 100);
  if (!q) return json({ messages: [] });
  const threadId = await teamThreadId(env, url.searchParams.get("thread"));
  const { results } = await env.DB.prepare("SELECT id, sender, content, ts FROM team_messages WHERE COALESCE(thread_id, 1) = ? AND (content LIKE ? OR sender LIKE ?) ORDER BY id DESC LIMIT 50").bind(threadId, "%" + q + "%", "%" + q + "%").all();
  return json({ messages: results });
}
async function teamPin(request, env) {
  const body = await request.json().catch(() => null);
  if (!body || !(await teamAuthed(request, body))) return json({ error: "bad team code" }, 401);
  await ensureSchema(env);
  await env.DB.prepare("UPDATE team_messages SET pinned = ? WHERE id = ?").bind(body.pinned ? 1 : 0, Number(body.id)).run();
  return json({ ok: true });
}
async function teamVote(request, env) {
  const body = await request.json().catch(() => null);
  if (!body || !(await teamAuthed(request, body))) return json({ error: "bad team code" }, 401);
  await ensureSchema(env);
  const id = Number(body.msg_id);
  await env.DB.prepare("INSERT INTO team_votes (msg_id, votes) VALUES (?, 1) ON CONFLICT(msg_id) DO UPDATE SET votes = votes + 1").bind(id).run();
  const row = await env.DB.prepare("SELECT votes FROM team_votes WHERE msg_id = ?").bind(id).first();
  return json({ ok: true, votes: row ? row.votes : 1 });
}
async function teamReact(request, env) {
  const body = await request.json().catch(() => null);
  if (!body || !(await teamAuthed(request, body))) return json({ error: "bad team code" }, 401);
  await ensureSchema(env);
  const id = Number(body.msg_id);
  const sender = String(body.sender || "سامح").trim();
  const emoji = String(body.emoji || "");
  if (!id || !TEAM_ROLES[sender] || !["👍", "🤔", "💡"].includes(emoji)) return json({ error: "bad reaction" }, 400);
  const existing = await env.DB.prepare("SELECT msg_id FROM team_reactions WHERE msg_id = ? AND sender = ? AND emoji = ?").bind(id, sender, emoji).first();
  if (existing) await env.DB.prepare("DELETE FROM team_reactions WHERE msg_id = ? AND sender = ? AND emoji = ?").bind(id, sender, emoji).run();
  else await env.DB.prepare("INSERT INTO team_reactions (msg_id, sender, emoji, ts) VALUES (?, ?, ?, ?)").bind(id, sender, emoji, Date.now()).run();
  const rows = (await env.DB.prepare("SELECT sender, emoji FROM team_reactions WHERE msg_id = ?").bind(id).all()).results;
  return json({ ok: true, reactions: rows });
}
const TEAM_PAGE = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>غرفة قيادة سامح — بلا كود</title>
<style>
:root{--bg:#0A1228;--surface:#0F1B3D;--surface2:#142348;--border:#22336A;--text:#F5F6FA;--muted:#A8B4D8;--accent:#FF7A1A;--on-accent:#1A1206}
body.light{--bg:#F6F7FB;--surface:#FFFFFF;--surface2:#EEF1F8;--border:#D8DEEC;--text:#10182E;--muted:#4A5672;--accent:#E85D04;--on-accent:#FFFFFF}
*{box-sizing:border-box}
body{font-family:"IBM Plex Sans Arabic","Segoe UI",Tahoma,system-ui,sans-serif;background:var(--bg);color:var(--text);margin:0;padding:16px;line-height:1.6;font-size:15px}
h1{font-size:20px;font-weight:700;margin:0 0 4px}
.sub{color:var(--muted);font-size:13px;margin-bottom:12px}
.msg{background:var(--surface2);border:1px solid var(--border);border-radius:12px;padding:14px 18px;margin:10px 0;white-space:pre-wrap;line-height:1.65}
.who{display:inline-block;padding:1px 10px;border:1px solid var(--border);border-radius:999px;background:var(--surface);margin-inline-end:6px}
#presenceBar{display:flex;gap:6px;flex-wrap:wrap;padding:6px 2px;flex:0 0 auto}
.pres{display:inline-flex;align-items:center;gap:5px;border:1px solid var(--border);border-radius:999px;padding:2px 10px;font-size:12px;background:var(--surface);color:var(--muted)}
.pres .pdot{width:8px;height:8px;border-radius:50%;background:#8A93A8}
.pres.on{color:var(--text)}
.pres.on .pdot{background:#1FB866}
.reactBar{display:flex;gap:6px;margin-top:8px}
.reactBtn{padding:1px 10px;min-height:0;font-size:13px;border-radius:999px}
.reactBtn.mine{border-color:var(--accent);color:var(--accent);font-weight:700}
.who{font-weight:700}
.msgAva{flex:0 0 30px;width:30px;height:30px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;font-weight:800;font-size:14px;color:#10182E;vertical-align:middle;margin-inline-end:8px}
.cardHead{display:flex;align-items:center;margin-bottom:6px}
input,select,textarea,button{font:inherit;border-radius:10px;border:1px solid var(--border);background:var(--surface);color:var(--text);padding:10px 12px;min-height:40px}
input:focus,select:focus,textarea:focus{outline:2px solid var(--accent);outline-offset:1px}
textarea{width:100%;min-height:72px;resize:vertical}
button{background:var(--accent);color:var(--on-accent);font-weight:700;border:0;cursor:pointer}
button.ghost{background:var(--surface);color:var(--text);border:1px solid var(--border)}
.seg{display:inline-flex;border:1px solid var(--border);border-radius:10px;overflow:hidden}.seg button{border:0;border-radius:0;background:var(--surface);color:var(--text);padding:8px 14px;cursor:pointer}.seg button.active{background:#FF7A1A;color:#fff;font-weight:700}
.row{display:flex;gap:8px;margin:8px 0;flex-wrap:wrap;align-items:center}
#st{color:var(--muted);font-size:13px}
.bar{display:flex;gap:8px;flex-wrap:wrap;margin:8px 0}
.pcard,.scard{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:10px 12px}
.pcard b{display:block}
.pcard a{color:var(--accent);font-weight:700;text-decoration:none}
.small{font-size:12px;color:var(--muted)}
#preview{display:flex;gap:8px;flex-wrap:wrap;margin:8px 0}
.chip{background:var(--surface2);border:1px solid var(--border);border-radius:10px;padding:6px 10px}
.chip button{padding:2px 8px;min-height:0;margin-inline-start:6px}
#drop{border:1px dashed var(--border);border-radius:12px;padding:10px;color:var(--muted);font-size:13px}

#rail{position:fixed;right:0;top:0;bottom:0;width:52px;background:var(--surface);border-left:1px solid var(--border);display:flex;flex-direction:column;align-items:center;padding:14px 0;gap:18px;z-index:25}
#rail span{width:34px;height:34px;border:1px solid var(--border);border-radius:50%;display:flex;align-items:center;justify-content:center;color:var(--muted);font-size:15px;background:var(--surface2)}
#rail span.on{color:var(--accent);border-color:var(--accent)}
#sidebar{position:fixed;left:0;top:0;bottom:0;width:300px;background:var(--surface);border-right:1px solid var(--border);padding:16px 14px;overflow:auto;z-index:20}
#sidebar h2,#profile h2{font-size:14px;margin:18px 0 8px;color:var(--text)}
#sidebar h2:first-child{margin-top:0}
.sitem{border:1px solid var(--border);border-radius:12px;padding:8px 10px;margin:6px 0;background:var(--surface2)}
.sitem b{display:block;font-size:13px;word-break:break-word}
.sitem .small{display:block}
.sitem a{color:var(--accent);font-weight:700;text-decoration:none;font-size:13px}
.sitem button{padding:2px 8px;min-height:0;font-size:12px;margin-top:4px}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#1FB866;margin-inline-end:6px}
.roomMember{display:flex;align-items:center;gap:10px;width:100%;text-align:right;border:1px solid var(--border);border-radius:12px;padding:8px 10px;margin:6px 0;background:var(--surface2);color:var(--text);font-weight:400}
.roomMember .ava{flex:0 0 36px;width:36px;height:36px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:800;color:#10182E}
.roomMember .meta{flex:1;min-width:0}
.roomMember b{display:block;font-size:13px}
.roomMember .small{display:block}
#profile{position:fixed;right:52px;top:0;bottom:0;width:260px;background:var(--surface);border-left:1px solid var(--border);padding:20px 16px;overflow:auto;z-index:20;text-align:center}
#profile .avatar{width:96px;height:96px;border-radius:50%;margin:0 auto 10px;background:var(--surface2);border:1px solid var(--border);display:flex;align-items:center;justify-content:center;font-size:34px;color:var(--accent);font-weight:800}
#profile .member{text-align:right;border:1px solid var(--border);border-radius:12px;padding:8px 10px;margin:6px 0;background:var(--surface2);font-size:13px}
#sideToggle,#profToggle{display:none;position:fixed;top:10px;z-index:30}
#sideToggle{left:10px}#profToggle{right:10px}
.msg{border-radius:18px}
.task{border:1px solid var(--border);border-radius:12px;padding:8px 10px;margin:6px 0;background:var(--surface2);text-align:right;font-size:13px}
.task button{padding:2px 8px;min-height:0;font-size:12px}
.meetGrid{display:flex;flex-direction:column;gap:10px;margin:8px 0}
.meetCard{font-size:15px;line-height:1.7}
.clamp3{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.moreBtn{padding:1px 10px;min-height:0;font-size:12px;margin-top:6px}
.summaryCard{border:2px solid var(--accent);background:var(--surface);border-radius:14px;padding:14px 18px;margin:10px 0;font-size:15.5px;line-height:1.75}
.summaryCard .sumTitle{font-weight:800;color:var(--accent);margin-bottom:6px}
@keyframes newIn{from{opacity:0;transform:translateY(8px);outline:2px solid var(--accent)}to{opacity:1;transform:none;outline:2px solid transparent}}
.newIn{animation:newIn 1.6s ease both}
.spec{font-size:11.5px;color:var(--muted)}
.msg,.meetCard{border-inline-start:4px solid var(--mc,var(--border));background:color-mix(in srgb,var(--mc,#888) 7%,var(--surface2))}
.msgTime{font-size:11.5px;color:var(--muted);margin-inline-start:8px;direction:ltr;unicode-bidi:embed}
@media(min-width:1101px){body{padding-right:16px}#profile{display:none}#rail{display:none}}
.meetCard{width:100%}
.quote{border-inline-start:3px solid var(--accent);background:var(--surface);border-radius:8px;padding:6px 10px;margin:6px 0;cursor:pointer;font-size:13px;color:var(--muted);white-space:pre-wrap}
.quote b{color:var(--text)}
#replyBar{display:none;align-items:center;gap:8px;border-inline-start:3px solid var(--accent);background:var(--surface2);border-radius:8px;padding:6px 10px;margin:6px 0;font-size:13px}
#replyBar .qtext{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.replyBtn{padding:1px 8px;min-height:0;font-size:12px;margin-inline-start:6px}
.meetCard{border:1px solid var(--border);border-radius:12px;padding:10px;background:var(--surface);white-space:pre-wrap}
.meetCard button{padding:2px 10px;min-height:0;font-size:12px}
.pinBtn{padding:1px 8px;min-height:0;font-size:12px;margin-inline-start:6px}
#pinnedBox{border:1px solid var(--accent);border-radius:12px;padding:8px 12px;margin:8px 0;display:none}
.fprev{width:100%;margin-top:8px}.fprev img{max-width:100%;border-radius:10px}.fprev iframe{width:100%;height:320px;border:1px solid var(--border);border-radius:10px;background:#fff}
.fprev table{border-collapse:collapse;font-size:12px}.fprev td{border:1px solid var(--border);padding:4px 8px}
.mstat{font-size:11px;color:var(--muted);display:block}
main{display:flex;flex-direction:column;height:calc(100dvh - 32px);min-height:0}
#roomHeader{position:sticky;top:0;z-index:15;background:var(--bg);border-bottom:1px solid var(--border);padding-bottom:6px;flex:0 0 auto}
#list{flex:1 1 auto;overflow-y:auto;min-height:0;padding:4px 2px;scroll-behavior:smooth}
#composer{position:sticky;bottom:0;z-index:15;background:var(--bg);border-top:1px solid var(--border);padding-top:6px;flex:0 0 auto}
#searchResults,#pinnedBox{max-height:22vh;overflow-y:auto;flex:0 0 auto}
@media(min-width:1101px){body{padding-left:316px;padding-right:328px}}
@media(max-width:1100px) and (min-width:821px){#profile,#rail{display:none}body{padding-left:316px}}
@media(min-width:1101px){body{padding-left:316px;padding-right:16px}}
@media(max-width:820px){main{height:calc(100dvh - 72px)}#sidebar{transform:translateX(-105%);transition:transform .2s}#sidebar.open{transform:none}#rail{display:none}#profile{right:0;transform:translateX(105%);transition:transform .2s}#profile.open{transform:none}#sideToggle,#profToggle{display:block}body{padding-top:56px}}

/* Telegram-style bubbles */
#list{background:color-mix(in srgb,var(--accent) 4%,var(--bg));border-radius:14px;padding:14px 16px}
body.light #list{background:#DCE8D5}
.msg,.meetCard{position:relative;width:fit-content;max-width:72%;min-width:180px;border-radius:16px;padding:10px 14px 8px;padding-inline-start:52px;margin:7px 0;border:1px solid var(--border);box-shadow:0 1px 2px rgba(0,0,0,.18);background:color-mix(in srgb,var(--mc,#888) 8%,var(--surface))}
.msg.mine,.meetCard.mine{margin-inline-start:auto;background:color-mix(in srgb,var(--accent) 22%,var(--surface));border-bottom-right-radius:4px}
.msg.theirs,.meetCard.theirs{margin-inline-end:auto;border-bottom-left-radius:4px}
.msg .msgAva,.meetCard .msgAva,.summaryCard .msgAva{position:absolute;inset-inline-start:10px;top:10px;margin:0;box-shadow:0 0 0 2px var(--mc,#888)}
.who{border:0;background:none;padding:0;color:var(--mc,var(--text))!important}
.msgTime{display:block;text-align:end;margin:4px 0 0;font-size:11px}
.cardHead{margin-bottom:2px}
.meetGrid{align-items:flex-start}
.meetCard{width:fit-content}
.summaryCard{position:relative;width:94%;max-width:94%;margin:10px auto;border-radius:16px;padding-inline-start:52px}
.dateSep{align-self:center;width:fit-content;margin:14px auto 6px;padding:2px 14px;border-radius:999px;background:color-mix(in srgb,var(--text) 18%,transparent);color:var(--text);font-size:12px;font-weight:700}
.pres{border-color:color-mix(in srgb,var(--mc,#888) 55%,var(--border));color:var(--mc,var(--muted));font-weight:700}
.pres .pdot{background:var(--mc,#888);opacity:.35}
.pres.on .pdot{opacity:1;box-shadow:0 0 0 2px color-mix(in srgb,var(--mc,#888) 35%,transparent)}
@media(max-width:820px){.msg,.meetCard{max-width:85%}#list{padding:10px}}
.pinJump{cursor:pointer}.pinJump:hover{text-decoration:underline}.jumpHi{outline:3px solid var(--accent)!important;outline-offset:2px;transition:outline .3s}</style></head>
<body><button id="sideToggle" class="ghost">النماذج</button><button id="profToggle" class="ghost">الإعدادات</button>
<nav id="rail" aria-label="شريط الإعدادات"><span class="on" title="الشات">◐</span><span title="النماذج">◎</span><span title="المنصات">▦</span><span title="السوشيال">✓</span><span title="الإعدادات">⚙</span></nav>
<aside id="sidebar">
<h2>الشاتات</h2><div class="small">كل شات محفوظ لوحده بمهمته وملفاته وردوده</div><div class="row"><button id="newThread">+ شات جديد</button></div><div id="threads"></div>
<h2>نماذج موجودة في الغرفة</h2><div class="small">دول الأعضاء المشاركين في الشات فعلًا — دوس على النموذج تناديه بـ @Tag</div><div id="roomMembers"></div>
<h2>نماذج أونلاين</h2><div class="small">نماذج بلا كود اللي بترد فعلًا في الغرفة</div><div id="sideOnline"></div>
<h2>منصات خارجية</h2><div id="sideExternal"></div>
<h2>محتاج تضيفها</h2><div id="sideNeeded"></div>
<div class="row"><button id="addModel" class="ghost">إضافة نموذج</button></div>
<div class="row"><button id="copyQ" class="ghost">انسخ السؤال للكل</button></div>
<div class="small">المنصات الخارجية لا ترد تلقائيًا داخل الغرفة (لا يوجد API مجاني)؛ الرد التلقائي من الفريق وبلا كود فقط. دوس «تعديل» لضبط رابط حسابك مرة واحدة.</div>
</aside>
<aside id="profile"><div class="avatar">ب</div><h1>بيكاتشو</h1><div class="small"><span class="dot"></span>متصل — قائد الفريق</div>
<h2 style="text-align:right">الإعدادات</h2>
<div class="row"><button id="theme" class="ghost">نهاري / ليلي</button></div>
<h2 style="text-align:right">لوحة المهام</h2>
<div class="row"><input id="taskTitle" placeholder="مهمة جديدة…" style="flex:1;min-width:0"></div>
<div class="row"><select id="taskAssignee"><option>بيكاتشو</option><option>ميمو</option><option>بلا كود</option><option>زيكو</option><option>Gemini</option><option>Groq</option><option>Coder</option><option>Qwen</option><option>Gemma</option><option>GLM</option><option>Kimi</option><option>Kilo</option><option>Hy4</option></select><button id="taskAdd" class="ghost">أضف مهمة</button></div>
<div id="tasks"></div>
<h2 style="text-align:right">حالة السوشيال والجروبات</h2><div class="bar" id="social"></div>
<div class="row"><button id="addSocial" class="ghost">أضف بطاقة حالة</button></div>
<div class="small" style="text-align:right">تحديث يدوي من ميمو: الاسم، الرابط، الحالة، التاريخ، الخطوة الجاية.</div>
<h2 style="text-align:right">أدوار الفريق</h2>
<div class="small" style="text-align:right">بيكاتشو القائد (يوتيوب وحسابات) · ميمو (فيسبوك/إنستجرام) · بلا كود (برمجة/بحث) · زيكو (مساعدة/مراجعة)</div>
</aside>
<main><header id="roomHeader"><div id="loginBlock"><h1>غرفة قيادة سامح</h1><div class="sub">بيكاتشو القائد (يوتيوب وحسابات) · ميمو (فيسبوك/إنستجرام) · بلا كود (برمجة/بحث) · زيكو (مساعدة/مراجعة)</div>
<div class="row"><input id="code" placeholder="كود الفريق" size="18"><button id="login">دخول وتحميل الشات</button><select id="sender"><option>سامح</option><option>بيكاتشو</option><option>ميمو</option><option>بلا كود</option><option>زيكو</option></select></div>
</div><div id="miniHeader" class="row" style="display:none;justify-content:space-between"><b>غرفة قيادة سامح <span class="small" id="whoAm"></span></b><button id="logout" class="ghost" style="padding:4px 10px;min-height:0;font-size:12px">تغيير الكود / خروج</button></div>
<div class="row"><input id="search" placeholder="ابحث في الشات والملفات…" style="flex:1"><button id="searchBtn" class="ghost">بحث</button><button id="searchClear" class="ghost">مسح</button></div>
</header><div id="searchResults"></div>
<div id="presenceBar" title="النقطة الخضراء = نشاط حديث (رسالة أو رد قريب)، مش اتصال مباشر"></div>
<div id="pinnedBox"><b>📌 قرار مثبت</b> <input id="pinnedSearch" placeholder="ابحث في القرارات المثبتة…" style="padding:4px 10px;min-height:0;font-size:13px"><div id="pinnedList"></div></div>
<div id="activityLine" class="small" style="display:none;padding:4px 10px;opacity:.85"></div>
<div id="list"></div>
<div id="composer"><div class="row" style="justify-content:flex-start"><button id="partToggle" type="button" class="ghost" style="padding:2px 12px;min-height:0;font-size:13px" title="طي/فتح قائمة المشاركين">▾ المشاركين</button></div><div class="row" id="meetingRow" style="display:none"><input type="checkbox" id="meetingMode" style="display:none"><b>اجتماع — اختار المشاركين:</b><span id="meetingModels"></span></div><div class="row" id="splitRow" style="display:none"><input type="checkbox" id="splitMode" style="display:none"><b>🧩 مهمة مقسمة — اختار المشاركين:</b><span id="splitModels"></span></div><div class="row" id="discRow" style="display:none"><input type="checkbox" id="discMode" style="display:none"><b>💬 نقاش (الوضع العادي) جولتين — اختار المشاركين، أو نادي نموذج واحد بـ @Tag يرد لوحده، أو شيل كل العلامات لرسالة عادية:</b><span id="discModels"></span></div>
<div id="replyBar"><span class="qtext" id="replyBarText"></span><button id="replyCancel" class="ghost" style="padding:2px 10px;min-height:0;font-size:12px">إلغاء الرد ✕</button></div>
<textarea id="text" placeholder="اكتب رسالتك للفريق…"></textarea>
<div id="drop">اسحب ملفات هنا أو الصقها (Ctrl+V) أو اخترها — أنواع مسموحة: pdf, docx, xlsx, pptx, txt, csv, md, html, json, png, jpg, jpeg, gif, webp, mp3, mp4 — حد أقصى 10 ملفات، 8MB للملف.</div>
<div id="preview"></div>
<div class="row"><button id="send">ابعت</button><label>📎 ارفق ملفات <input id="files" type="file" multiple accept=".pdf,.docx,.xlsx,.pptx,.txt,.csv,.md,.html,.json,.png,.jpg,.jpeg,.gif,.webp,.mp3,.mp4"></label><span class="seg" role="tablist"><button id="modeDisc" class="active" type="button">💬 نقاش (العادي)</button><button id="modeMeeting" type="button">اجتماع</button><button id="modeSplit" type="button">🧩 مهمة مقسمة</button></span><span id="st"></span></div></div></main>
<script>
window.addEventListener("error",e=>{try{let b=document.getElementById("errBanner");if(!b){b=document.createElement("div");b.id="errBanner";b.style.cssText="position:fixed;top:0;left:0;right:0;z-index:999;background:#B91C1C;color:#fff;padding:10px;text-align:center;font-weight:700";document.body.appendChild(b)}b.textContent="حصل خطأ في جزء من الغرفة: "+(e.message||"غير معروف")+" — اعمل تحديث قوي Ctrl+F5، ولو استمر بلغ بيكاتشو"}catch(_){}});
let last=0;let curThread=1;try{curThread=Number(localStorage.getItem("teamThread"))||1}catch(e){}const $=id=>document.getElementById(id);
try{$("code").value=localStorage.getItem("teamCode")||"";const sv=localStorage.getItem("teamSender");if(sv)$("sender").value=sv}catch(e){}
function setLoggedIn(on){$("loginBlock").style.display=on?"none":"";$("miniHeader").style.display=on?"flex":"none";if(on)$("whoAm").textContent="— "+$("sender").value;try{localStorage.setItem("teamLoggedIn",on?"1":"0");localStorage.setItem("teamSender",$("sender").value)}catch(e){}}
try{if(localStorage.getItem("teamLoggedIn")==="1"&&$("code").value.trim()){window.__loggedIn=true;setLoggedIn(true)}}catch(e){}
$("logout").onclick=()=>{window.__loggedIn=false;setLoggedIn(false);$("code").focus()};
$("sender").onchange=()=>{try{localStorage.setItem("teamSender",$("sender").value)}catch(e){}if(window.__loggedIn)$("whoAm").textContent="— "+$("sender").value};
$("login").onclick=()=>{last=0;$("list").innerHTML="";$("st").textContent="بيحمل…";loadThreads();load()};
$("code").oninput=()=>{last=0;$("list").innerHTML="";load()};
let replyTo=null;
function clearReply(){replyTo=null;$("replyBar").style.display="none"}
function setReply(m){replyTo={id:m.id,sender:m.sender,excerpt:String(m.content||"").slice(0,160)};$("replyBarText").textContent="↩ رد على "+m.sender+": "+replyTo.excerpt;$("replyBar").style.display="flex";$("text").focus()}
$("replyCancel").onclick=clearReply;
try{$("pinnedSearch").oninput=()=>renderPinned(window.__pinnedAll||[])}catch(e){}
try{const tasksEl=$("tasks");const side=$("sidebar");if(tasksEl&&side&&window.innerWidth>1100){const h=document.createElement("h2");h.textContent="لوحة المهام";side.appendChild(h);side.appendChild(tasksEl)}}catch(e){}
function replyBtn(m){const b=document.createElement("button");b.className="ghost replyBtn";b.textContent="↩ رد";b.title="رد على الرسالة دي";b.onclick=()=>setReply(m);return b}
const AVA={"سامح":["#FF7A1A","س"],"بيكاتشو":["#FFD60A","ب"],"ميمو":["#4CC9F0","م"],"زيكو":["#F72585","ز"],"بلا كود":["#80ED99","ب"],"Gemini":["#4285F4","G"],"Groq":["#F55036","G"],"Coder":["#76B900","C"],"Qwen":["#615CED","Q"],"Gemma":["#34A853","G"],"GLM":["#7C3AED","G"],"Kimi":["#111827","K","#fff"],"Kilo":["#F97316","K"],"Hy4":["#0EA5E9","H"]};
function avaEl(sender){const a=AVA[sender]||["#A8B4D8",String(sender||"?").slice(0,1)];const el=document.createElement("span");el.className="msgAva";el.style.background=a[0];if(a[2])el.style.color=a[2];el.textContent=a[1];el.title=sender;return el}
function cardHead(sender,label,ts){const w=document.createElement("div");w.className="cardHead";w.appendChild(avaEl(sender));const t=document.createElement("b");t.textContent=label;w.appendChild(t);w.appendChild(specEl(sender));w.appendChild(timeEl(ts));return w}
const SPECIALTY={"Gemini":"تحليل وتخطيط","Groq":"سرعة وملخصات","Coder":"برمجة","Qwen":"عربي وترجمة","Gemma":"شرح بسيط","GLM":"نقد حاد","Kimi":"نصوص طويلة","Kilo":"أفكار وعناوين","Hy4":"تحليل عميق","بيكاتشو":"القائد","ميمو":"سوشيال","بلا كود":"برمجة وبحث","زيكو":"مساعدة ومراجعة","سامح":"صاحب الفريق"};
const MCOLOR={"سامح":"#FF7A1A","بيكاتشو":"#FFD60A","ميمو":"#4CC9F0","بلا كود":"#80ED99","زيكو":"#F72585","Gemini":"#4285F4","Groq":"#F55036","Coder":"#76B900","Qwen":"#615CED","Gemma":"#34A853","GLM":"#7C3AED","Kimi":"#9CA3AF","Kilo":"#F97316","Hy4":"#0EA5E9"};
function tint(el,sender){el.style.setProperty("--mc",MCOLOR[sender]||"#888")}
function timeEl(ts){const t=document.createElement("span");t.className="msgTime";if(ts){const d=new Date(ts);t.textContent=d.toLocaleTimeString("ar-EG",{hour:"2-digit",minute:"2-digit"})+" · "+d.toLocaleDateString("ar-EG",{day:"numeric",month:"numeric"})}return t}
function specEl(sender){const sp=document.createElement("span");sp.className="spec";sp.textContent=SPECIALTY[sender]?" · "+SPECIALTY[sender]:"";return sp}
function dateSep(ts){if(!ts)return;const d=new Date(ts);const key=d.toDateString();if(window.__lastDay===key)return;window.__lastDay=key;const el=document.createElement("div");el.className="dateSep";el.textContent=d.toLocaleDateString("ar-EG",{weekday:"long",day:"numeric",month:"long"});$("list").appendChild(el)}
function flashIn(el){el.classList.add("newIn");window.__batchIdx=(window.__batchIdx||0)+1;el.style.animationDelay=Math.min(window.__batchIdx*0.35,3.5)+"s"}
function clampBody(text){const wrap=document.createElement("div");const body=document.createElement("div");body.style.whiteSpace="pre-wrap";body.textContent=text;wrap.appendChild(body);if(text.length>280){body.className="clamp3";const b=document.createElement("button");b.className="ghost moreBtn";b.textContent="اقرا الكل ▾";b.onclick=()=>{const open=body.classList.toggle("clamp3");b.textContent=open?"اقرا الكل ▾":"اقفل ▴"};wrap.appendChild(b)}return wrap}
function quoteBlock(m){if(!m.quote_to||!m.q_sender)return null;const q=document.createElement("div");q.className="quote";q.title="دوس تروح للرسالة الأصلية";const b=document.createElement("b");b.textContent="↩ "+m.q_sender+": ";q.appendChild(b);q.appendChild(document.createTextNode(String(m.q_content||"").slice(0,220)));q.onclick=()=>{const el=document.querySelector('[data-mid="'+m.quote_to+'"]');if(el){el.scrollIntoView({behavior:"smooth",block:"center"});const old=el.style.outline;el.style.outline="2px solid var(--accent)";setTimeout(()=>{el.style.outline=old},1600)}else $("st").textContent="الرسالة الأصلية مش ظاهرة في الشات الحالي"};return q}
async function load(){if(window.__loading){window.__loadQueued=true;return}window.__loading=true;try{await loadNow()}finally{window.__loading=false;if(window.__loadQueued){window.__loadQueued=false;load()}}}
async function loadNow(){const code=$("code").value.trim();if(!code)return;try{localStorage.setItem("teamCode",code)}catch(e){}
 const r=await fetch("/team/messages?after="+last+"&thread="+curThread,{headers:{"x-team-code":code}});if(!r.ok){window.__loggedIn=false;setLoggedIn(false);$("st").textContent="الكود غلط أو الاتصال فشل ("+r.status+")";return}if(!window.__loggedIn){window.__loggedIn=true;setLoggedIn(true)}
 const d=await r.json();try{renderPinned(d.pinned||[])}catch(e){console.error(e)}try{renderActivity(d.activity||[])}catch(e){console.error(e)}try{renderPresence(d.status||[],d.activity||[],d.lastSeen||[])}catch(e){console.error(e)}window.__reactions={};for(const r of (d.reactions||[])){(window.__reactions[r.msg_id]=window.__reactions[r.msg_id]||[]).push(r)}try{refreshReactions()}catch(e){console.error(e)}try{renderStatus(d.status||[])}catch(e){console.error(e)}window.__votes={};for(const v of (d.votes||[]))window.__votes[v.msg_id]=v.votes;
 window.__batchIdx=0;for(const m of d.messages){last=Math.max(last,m.id);if($("list").querySelector('[data-mid="'+m.id+'"]'))continue;
 if((m.meeting===2||m.meeting===4||m.meeting===8)&&m.reply_to){const grid=document.getElementById("meet-"+m.reply_to);if(grid){const card=document.createElement("div");card.className="meetCard "+(m.sender==="سامح"?"mine":"theirs");card.dataset.mid=m.id;tint(card,m.sender);card.appendChild(cardHead(m.sender,(m.meeting===4?"جزء ":m.meeting===8?"نقاش ":"رد ")+m.sender,m.ts));card.appendChild(clampBody(m.content));flashIn(card);if(m.meeting===2){const vb=document.createElement("button");vb.className="ghost";vb.textContent="صوّت ("+(window.__votes[m.id]||0)+")";vb.onclick=async()=>{const vr=await fetch("/team/vote",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({code:$("code").value.trim(),msg_id:m.id})});const vd=await vr.json().catch(()=>({}));vb.textContent="صوّت ("+(vd.votes||0)+")"};card.appendChild(vb)}card.appendChild(replyBtn(m));card.appendChild(reactBar(m.id));grid.appendChild(card);continue}}
 if(m.meeting===6&&m.reply_to){const grid=document.getElementById("meet-"+m.reply_to);const bot=["بيكاتشو","ميمو","زيكو"].find(b=>m.content.includes(b));if(grid&&bot){const card=document.createElement("div");card.className="meetCard";card.dataset.mid=m.id;card.dataset.wait=bot;card.appendChild(cardHead(bot,"في انتظار رد "+bot+"…"));const body=document.createElement("div");body.className="waitBody";body.style.whiteSpace="pre-wrap";body.textContent=m.content;card.appendChild(body);grid.appendChild(card);continue}}
 if(["بيكاتشو","ميمو","زيكو"].includes(m.sender)){const wait=document.querySelector('[data-wait="'+m.sender+'"]');if(wait){wait.querySelector(".small").textContent="رد "+m.sender;wait.querySelector(".waitBody").textContent=m.content;wait.dataset.mid=m.id;wait.appendChild(replyBtn(m));delete wait.dataset.wait;continue}}
 if(m.meeting===5||m.meeting===9){const div=document.createElement("div");div.className="summaryCard";div.dataset.mid=m.id;const st=document.createElement("div");st.className="sumTitle";st.textContent="⭐ الخلاصة — اقرا دي الأول";div.appendChild(st);div.appendChild(avaEl(m.sender));const who=document.createElement("span");who.className="who";who.textContent=m.sender;div.appendChild(who);div.appendChild(specEl(m.sender));div.appendChild(timeEl(m.ts));tint(div,m.sender);div.appendChild(replyBtn(m));const seg=m.content.split(m.meeting===9?"\\n\\n— ردود النقاش —\\n":"\\n\\n— الأجزاء —\\n");const main=document.createElement("div");main.style.whiteSpace="pre-wrap";main.textContent=seg[0];div.appendChild(main);if(seg[1]){const det=document.createElement("details");const sum=document.createElement("summary");sum.textContent="الردود الأصلية كاملة (دوس للعرض)";det.appendChild(sum);const pb=document.createElement("div");pb.style.whiteSpace="pre-wrap";pb.textContent=seg[1];det.appendChild(pb);div.appendChild(det)}div.appendChild(reactBar(m.id));flashIn(div);const grid=m.reply_to?document.getElementById("meet-"+m.reply_to):null;if(grid)grid.insertBefore(div,grid.firstChild);else $("list").appendChild(div);continue}
 const div=document.createElement("div");div.className="msg "+(m.sender==="سامح"?"mine":"theirs");div.dataset.mid=m.id;tint(div,m.sender);
 const cb=document.createElement("input");cb.type="checkbox";cb.className="sel";cb.dataset.text=m.sender+": "+m.content;div.appendChild(avaEl(m.sender));div.appendChild(cb);const who=document.createElement("span");who.className="who";who.textContent=m.sender;who.style.color={"سامح":"#FF7A1A","بيكاتشو":"#FFD60A","ميمو":"#4CC9F0","بلا كود":"#80ED99","زيكو":"#F72585","Gemini":"#4285F4","Groq":"#F55036","Coder":"#76B900","Qwen":"#615CED","Gemma":"#34A853","GLM":"#7C3AED","Kimi":"#111827","Kilo":"#F97316","Hy4":"#0EA5E9"}[m.sender]||"inherit";div.appendChild(who);div.appendChild(specEl(m.sender));div.appendChild(timeEl(m.ts));const pb=document.createElement("button");pb.className="ghost pinBtn";pb.textContent=m.pinned?"إلغاء تثبيت":"📌 تثبيت";pb.onclick=async()=>{await fetch("/team/pin",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({code:$("code").value.trim(),id:m.id,pinned:m.pinned?0:1,thread_id:curThread})});m.pinned=m.pinned?0:1;pb.textContent=m.pinned?"إلغاء تثبيت":"📌 تثبيت";load()};div.appendChild(pb);div.appendChild(replyBtn(m));const qb=quoteBlock(m);if(qb)div.appendChild(qb);div.appendChild(reactBar(m.id));
 const fm=m.content.match(/📎 ملف مرفق: (.+?) \\[file:(\\d+)\\]/);
 if(fm){const card=document.createElement("div");card.style.cssText="border:1px solid var(--border);border-radius:10px;padding:12px;background:var(--surface);display:flex;gap:12px;align-items:center;flex-wrap:wrap";
 const nm=document.createElement("b");nm.textContent="📎 "+fm[1];card.appendChild(nm);
 const dl=document.createElement("a");dl.textContent="تنزيل الملف";dl.href="/team/download/"+fm[2]+"?code="+encodeURIComponent($("code").value.trim());dl.style.cssText="color:var(--accent);font-weight:700";card.appendChild(dl);
 const pv=document.createElement("button");pv.className="ghost";pv.textContent="معاينة";pv.onclick=()=>{let box=card.querySelector(".fprev");if(box){box.remove();return}box=document.createElement("div");box.className="fprev";const ext=(fm[1].split(".").pop()||"").toLowerCase();const src="/team/download/"+fm[2]+"?inline=1&code="+encodeURIComponent($("code").value.trim());
 if(["png","jpg","jpeg","gif","webp"].includes(ext)){const im=document.createElement("img");im.src=src;im.alt=fm[1];box.appendChild(im)}
 else if(ext==="html"||ext==="pdf"){const fr=document.createElement("iframe");fr.setAttribute("sandbox","");fr.src=src;box.appendChild(fr)}
 else{const txt=(m.content.split("\\n").slice(1).join("\\n")||"").slice(0,8000);
  if(ext==="csv"||ext==="xlsx"){const tb=document.createElement("table");for(const line of txt.split("\\n").slice(0,30)){if(!line.trim())continue;const tr=document.createElement("tr");for(const cell of line.split(/[,\\t]/).slice(0,10)){const td=document.createElement("td");td.textContent=cell.trim();tr.appendChild(td)}tb.appendChild(tr)}box.appendChild(tb)}
  else{const pre=document.createElement("pre");pre.style.whiteSpace="pre-wrap";pre.textContent=txt;box.appendChild(pre)}}
 card.appendChild(box)};card.appendChild(pv);
 div.appendChild(card);
 const rest=m.content.replace(fm[0],"").trim();
 if(rest.length>700){const det=document.createElement("details");const sum=document.createElement("summary");sum.textContent="محتوى الملف (دوس للعرض)";det.appendChild(sum);det.appendChild(document.createTextNode(rest));div.appendChild(det)}
 else if(rest)div.appendChild(document.createTextNode(rest));
 $("list").appendChild(div);continue}
 div.appendChild(clampBody(m.content));flashIn(div);dateSep(m.ts);$("list").appendChild(div);if(m.meeting===1||m.meeting===3||m.meeting===7){const g=document.createElement("div");g.className="meetGrid";g.id="meet-"+m.id;$("list").appendChild(g)}}if(window.__firstLoad===undefined||window.__nearBottom)$("list").scrollTop=$("list").scrollHeight;window.__firstLoad=false}
const PLAT=[["Muse AI","https://claude.ai"],["بلا كود","/"],["Instinct","#"],["Cue","#"],["Gemini","https://gemini.google.com"],["Hark","#"]];

const ONLINE=[["gemini-4-hydrogen","Google Gemini"],["openai/gpt-oss-120b","Groq"],["qwen/qwen3.8-27b","Groq"],["gemini-3.6-flash","Google Gemini"],["gemini-3.1-flash-lite","Google Gemini"],["gemma-4-31b-it","Google Gemma"],["openai/gpt-oss-20b","Groq"],["@cf/google/gemma-4-26b-a4b-it","Cloudflare"],["kilo-auto/free","Kilo"],["google/gemma-4-31b-it:free","OpenRouter"],["z-ai/glm-5.3:free","OpenRouter"],["@cf/moonshotai/kimi-k2.6","Cloudflare"],["nvidia/nemotron-3-ultra-550b-a55b:free","OpenRouter"],["@cf/qwen/qwen2.5-coder-32b-instruct","Cloudflare"],["gemini-3.8-flash","Google Gemini"],["nvidia/nemotron-3.5-super-vl:free","OpenRouter"]];
function customModels(){try{return JSON.parse(localStorage.getItem("customModels"))||[]}catch(e){return[]}}
function sideItem(name,sub,url,editName,delIdx){const d=document.createElement("div");d.className="sitem";const b=document.createElement("b");b.textContent=name;d.appendChild(b);if(sub){const sm=document.createElement("span");sm.className="small";sm.textContent=sub;d.appendChild(sm)}if(url&&url!=="#"){const a=document.createElement("a");a.textContent="افتح في تبويب جديد";a.href=url;a.target="_blank";a.rel="noopener";d.appendChild(a)}if(editName){const e=document.createElement("button");e.className="ghost";e.textContent="تعديل الرابط";e.onclick=()=>{const v=prompt("رابط "+editName,url==="#"?"":url);if(v!==null){const m=platLinks();m[editName]=v.trim()||"#";try{localStorage.setItem("platLinks",JSON.stringify(m))}catch(x){}renderSidebar()}};d.appendChild(document.createTextNode(" "));d.appendChild(e)}if(delIdx!==undefined){const del=document.createElement("button");del.className="ghost";del.textContent="حذف";del.onclick=()=>{const m=customModels();m.splice(delIdx,1);try{localStorage.setItem("customModels",JSON.stringify(m))}catch(x){}renderSidebar()};d.appendChild(document.createTextNode(" "));d.appendChild(del)}return d}
function renderSidebar(){const on=$("sideOnline");if(!on)return;on.innerHTML="";for(const [name,prov] of ONLINE){const d=sideItem(name,prov,null);const dot=document.createElement("span");dot.className="dot";d.querySelector("b").prepend(dot);on.appendChild(d)}
const saved=platLinks();const ex=$("sideExternal");ex.innerHTML="";const nd=$("sideNeeded");nd.innerHTML="";
for(const [name,def] of PLAT){if(name==="بلا كود")continue;const url=saved[name]||def;ex.appendChild(sideItem(name,url==="#"?"لسه محتاج رابط حسابك":"منصة خارجية — افتح وانسخ السؤال",url,name));if(url==="#")nd.appendChild(sideItem(name,"محتاج تضيف رابط حسابك",url,name))}
customModels().forEach((c,i)=>{ex.appendChild(sideItem(c.name,"نموذج مضاف منك",c.url,null,i))});
if(!nd.children.length)nd.innerHTML="<span class=small>كله متظبط، مفيش حاجة ناقصة.</span>"}
$("addModel").onclick=()=>{const name=prompt("اسم النموذج أو المنصة");if(!name)return;const url=prompt("الرابط");if(!url)return;const m=customModels();m.push({name:name.trim(),url:url.trim()});try{localStorage.setItem("customModels",JSON.stringify(m))}catch(e){}renderSidebar()};
$("sideToggle").onclick=()=>{$("sidebar").classList.toggle("open")};$("profToggle").onclick=()=>{$("profile").classList.toggle("open")};
function platLinks(){try{return JSON.parse(localStorage.getItem("platLinks"))||{}}catch(e){return{}}}
const ROOM_MEMBERS=[["بيكاتشو","قائد الفريق · يوتيوب وحسابات","#FFD60A","ب",null],["ميمو","فيسبوك وإنستجرام وسوشيال","#4CC9F0","م",null],["زيكو","مساعدة ومراجعة","#F72585","ز",null],["بلا كود","برمجة وبحث ومراجعة","#80ED99","ب","بلا كود"],["@Gemini","Gemini 4 Hydrogen · Google","#4285F4","G","Gemini"],["@Groq","GPT-OSS 120B · Groq","#F55036","G","Groq"],["@Coder","Nemotron Ultra · برمجة","#76B900","C","Coder"],["@Qwen","Qwen3.8 27B · Groq","#615CED","Q","Qwen"],["@Gemma","Gemma 4 31B · Google","#34A853","G","Gemma"],["@GLM","GLM-5.3 · OpenRouter","#7C3AED","G","GLM"],["@Kimi","Kimi K2.6 · Cloudflare","#111827","K","Kimi"],["@Kilo","Kilo Gateway · مجاني","#F97316","K","Kilo"]];
for(const [name,role,color,initial,tag] of ROOM_MEMBERS){const b=document.createElement("button");b.className="roomMember";b.title=tag?("نادي "+name):name;const av=document.createElement("span");av.className="ava";av.style.background=color;av.textContent=initial;b.appendChild(av);const meta=document.createElement("span");meta.className="meta";const nm=document.createElement("b");const dot=document.createElement("span");dot.className="dot";nm.appendChild(dot);nm.appendChild(document.createTextNode(name));meta.appendChild(nm);const rl=document.createElement("span");rl.className="small";rl.textContent=role;meta.appendChild(rl);const ms=document.createElement("span");ms.className="mstat";ms.id="mstat-"+(tag||name);meta.appendChild(ms);b.appendChild(meta);if(tag)b.onclick=()=>{const t=$("text");const mention=tag==="بلا كود"?"بلا كود ":"@"+tag+" ";t.value=(t.value.trim()?t.value.trim()+" ":"")+mention;t.focus()};$("roomMembers").appendChild(b)}
try{renderSidebar();}catch(e){console.error(e)}
$("copyQ").onclick=async()=>{const t=$("text").value.trim();if(!t){$("st").textContent="اكتب السؤال الأول";return}await navigator.clipboard.writeText(t);$("st").textContent="اتنسخ السؤال، الصقه في أي منصة ✅"};
function socialCards(){try{return JSON.parse(localStorage.getItem("socialCards"))||[]}catch(e){return[]}}
function renderSocial(){const cards=socialCards();$("social").innerHTML=cards.length?"":"<span class=small>لا بطاقات بعد — ميمو يضيف أول حالة.</span>";cards.forEach((c,i)=>{const d=document.createElement("div");d.className="scard";d.textContent=c.name+" · "+c.status+" · "+c.date+" · الجاي: "+c.next+" ";if(c.link){const a=document.createElement("a");a.href=c.link;a.target="_blank";a.rel="noopener";a.textContent="الرابط";a.style.color="var(--accent)";d.appendChild(a)}const del=document.createElement("button");del.className="ghost";del.textContent="حذف";del.onclick=()=>{const m=socialCards();m.splice(i,1);try{localStorage.setItem("socialCards",JSON.stringify(m))}catch(x){}renderSocial()};d.appendChild(document.createTextNode(" "));d.appendChild(del);$("social").appendChild(d)})}
try{renderSocial();}catch(e){console.error(e)}
$("addSocial").onclick=()=>{const name=prompt("اسم الجروب/البوست");if(!name)return;const link=prompt("الرابط","")||"";const status=prompt("الحالة: اتنشر / مجدول / مستني موافقة أدمن / مرفوض","مستني موافقة أدمن")||"";const date=prompt("التاريخ",new Date().toISOString().slice(0,10))||"";const next=prompt("الخطوة الجاية","")||"";const m=socialCards();m.push({name,link,status,date,next});try{localStorage.setItem("socialCards",JSON.stringify(m))}catch(e){}renderSocial()};
const ALLOWED=["pdf","docx","xlsx","pptx","txt","csv","md","html","json","png","jpg","jpeg","gif","webp","mp3","mp4"];
let pending=[];
function renderPreview(){$("preview").innerHTML="";pending.forEach((f,i)=>{const d=document.createElement("span");d.className="chip";d.textContent=f.name+" ("+Math.max(1,Math.round(f.size/1024))+"KB)";const x=document.createElement("button");x.textContent="حذف";x.onclick=()=>{pending.splice(i,1);renderPreview()};d.appendChild(x);$("preview").appendChild(d)})}
function addFiles(list){for(const f of list){const ext=(f.name.split(".").pop()||"").toLowerCase();if(!ALLOWED.includes(ext)){$("st").textContent="مرفوض قبل الرفع: "+f.name+" (نوع غير مسموح)";continue}if(f.size>8*1024*1024){$("st").textContent="مرفوض قبل الرفع: "+f.name+" (أكبر من 8MB)";continue}if(pending.length>=10){$("st").textContent="الحد الأقصى 10 ملفات";break}if(pending.some(p=>p.name===f.name&&p.size===f.size)){$("st").textContent="الملف مضاف قبل كده: "+f.name;continue}pending.push(f)}renderPreview()}
$("files").onchange=()=>{addFiles($("files").files);$("files").value=""};
$("drop").ondragover=e=>{e.preventDefault()};
$("drop").ondrop=e=>{e.preventDefault();addFiles(e.dataTransfer.files)};
document.addEventListener("paste",e=>{if(e.clipboardData&&e.clipboardData.files.length)addFiles(e.clipboardData.files)});
$("send").onclick=async()=>{if(window.__sending)return;window.__sending=true;$("send").disabled=true;try{await sendNow()}finally{window.__sending=false;$("send").disabled=false}};
async function sendNow(){const content=$("text").value.trim();if(!content&&!pending.length)return;
 if(!pending.length){const sender=$("sender").value;$("text").value="";const opt=document.createElement("div");opt.className="msg";opt.style.opacity="0.6";const w=document.createElement("span");w.className="who";w.textContent=sender+": ";opt.appendChild(w);opt.appendChild(document.createTextNode(content));$("list").appendChild(opt);$("list").scrollTop=$("list").scrollHeight;$("st").textContent="بيتبعت…";
 const r=await fetch("/team/message",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({code:$("code").value.trim(),sender,content,thread_id:curThread,quote_to:replyTo?replyTo.id:undefined,meeting:$("meetingMode").checked?[...document.querySelectorAll(".meetSel:checked")].map(c=>c.value):undefined,split:$("splitMode").checked?[...document.querySelectorAll(".splitSel:checked")].map(c=>c.value):undefined,discussion:$("discMode").checked?[...document.querySelectorAll(".discSel:checked")].map(c=>c.value):undefined})}).catch(()=>null);
 opt.remove();if(r&&r.ok){clearReply();$("st").textContent="اتحفظت ✅";load()}else{$("text").value=content;$("st").textContent="ما اتبعتتش، شيك على الكود"}return}
 $("text").value="";$("st").textContent="بيترفع…";
 const failed=[];let first=true;
 for(const f of pending){try{const buf=new Uint8Array(await f.arrayBuffer());let bin="";for(let i=0;i<buf.length;i+=32768)bin+=String.fromCharCode(...buf.subarray(i,i+32768));
 const r=await fetch("/team/file",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({code:$("code").value.trim(),sender:$("sender").value,name:f.name,data:btoa(bin),note:first?content:"",thread_id:curThread,quote_to:first&&replyTo?replyTo.id:undefined})});
 if(r.ok){$("st").textContent="اترفع "+f.name+" ✅"}else{failed.push(f);$("st").textContent="فشل رفع "+f.name+" — الباقي بيكمل"}}catch(e){failed.push(f);$("st").textContent="فشل رفع "+f.name+" — الباقي بيكمل"}first=false}
 pending=failed;renderPreview();if(failed.length){if(!$("text").value)$("text").value=content}else clearReply();load()};
function selected(){return[...document.querySelectorAll(".sel:checked")].map(c=>c.dataset.text)}
try{if(localStorage.getItem("teamTheme")==="light")document.body.classList.add("light")}catch(e){}
$("theme").onclick=()=>{document.body.classList.toggle("light");try{localStorage.setItem("teamTheme",document.body.classList.contains("light")?"light":"dark")}catch(e){}};
window.__nearBottom=true;$("list").addEventListener("scroll",()=>{const l=$("list");window.__nearBottom=(l.scrollTop+l.clientHeight>l.scrollHeight-160)});
const MEMBERS=["سامح","بيكاتشو","ميمو","بلا كود","زيكو","Gemini","Groq","Coder","Qwen","Gemma","GLM","Kimi","Kilo","Hy4"];
function renderPresence(status,activity,lastSeen){const el=$("presenceBar");if(!el)return;const now=Date.now();const active={};for(const a of activity)active[a.sender]=1;const seen={};for(const r of lastSeen)seen[r.sender]=r.ts;const okRecent={};for(const r of status)if(r.ok&&now-r.ts<3600000)okRecent[r.sender]=1;el.innerHTML="";const lab=document.createElement("span");lab.className="small";lab.textContent="نشاط حديث:";el.appendChild(lab);for(const name of MEMBERS){const on=!!(active[name]||okRecent[name]||(seen[name]&&now-seen[name]<3600000));const chip=document.createElement("span");chip.className="pres"+(on?" on":"");chip.style.setProperty("--mc",MCOLOR[name]||"#888");chip.title=name+(active[name]?" — شغال دلوقتي":on?" — نشاط في آخر ساعة":" — مفيش نشاط حديث");const dot=document.createElement("span");dot.className="pdot";chip.appendChild(dot);chip.appendChild(document.createTextNode(name));el.appendChild(chip)}}
function reactBar(mid){const bar=document.createElement("div");bar.className="reactBar";bar.dataset.reactMid=mid;fillReactBar(bar,mid);return bar}
function fillReactBar(bar,mid){bar.innerHTML="";const rows=(window.__reactions||{})[mid]||[];for(const e of ["👍","🤔","💡"]){const mine=rows.some(r=>r.emoji===e&&r.sender==="سامح");const n=rows.filter(r=>r.emoji===e).length;const b=document.createElement("button");b.className="ghost reactBtn"+(mine?" mine":"");b.textContent=e+(n?" "+n:"");b.title=mine?"شيل تفاعلك":"تفاعل بـ "+e;b.onclick=async()=>{const r=await fetch("/team/react",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({code:$("code").value.trim(),msg_id:mid,sender:"سامح",emoji:e})});const d=await r.json().catch(()=>({}));if(d.reactions){window.__reactions=window.__reactions||{};window.__reactions[mid]=d.reactions;fillReactBar(bar,mid)}};bar.appendChild(b)}}
function refreshReactions(){document.querySelectorAll("[data-react-mid]").forEach(bar=>fillReactBar(bar,Number(bar.dataset.reactMid)))}
function renderActivity(list){const el=$("activityLine");if(!el)return;const seen={};const parts=[];for(const a of list){if(seen[a.sender])continue;seen[a.sender]=1;parts.push(a.sender+(a.status==="running"?" بيفكر وبيكتب…":" بيقرا…"))}if(!parts.length){el.style.display="none";el.textContent="";return}el.style.display="block";el.textContent="⏳ "+parts.join(" · ")}
async function jumpToMsg(id){let el=document.querySelector('[data-mid="'+id+'"]');if(!el){last=0;$("list").innerHTML="";await load();el=document.querySelector('[data-mid="'+id+'"]')}if(el){el.scrollIntoView({behavior:"smooth",block:"center"});el.classList.add("jumpHi");setTimeout(()=>el.classList.remove("jumpHi"),2500)}}
function pinRow(m,chars){const d=document.createElement("div");d.className="pinJump";d.title="دوس للذهاب للرسالة";d.appendChild(avaEl(m.sender));const b=document.createElement("b");b.textContent=m.sender+": ";d.appendChild(b);d.appendChild(document.createTextNode(m.content.slice(0,chars)));const x=document.createElement("button");x.className="ghost";x.textContent="✕";x.title="إلغاء التثبيت";x.style.cssText="min-height:0;padding:0 8px;margin-inline-start:8px";x.onclick=async e=>{e.stopPropagation();await fetch("/team/pin",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({code:$("code").value.trim(),id:m.id,pinned:0,thread_id:curThread})});load()};d.appendChild(x);d.onclick=()=>jumpToMsg(m.id);return d}
window.__pinnedAll=[];function renderPinned(list){window.__pinnedAll=list;const q=(($("pinnedSearch")||{}).value||"").trim();if(q)list=list.filter(m=>(m.sender+" "+m.content).includes(q));const box=$("pinnedBox");if(!window.__pinnedAll.length){box.style.display="none";return}if(!list.length){box.style.display="block";$("pinnedList").innerHTML="";const d=document.createElement("div");d.className="small";d.textContent="مفيش قرار مثبت بيطابق البحث";$("pinnedList").appendChild(d);return}box.style.display="block";$("pinnedList").innerHTML="";$("pinnedList").appendChild(pinRow(list[0],400));if(list.length>1){const det=document.createElement("details");const sum=document.createElement("summary");sum.className="small";sum.textContent="قرارات مثبتة أقدم ("+(list.length-1)+")";det.appendChild(sum);for(const m of list.slice(1)){const dd=pinRow(m,200);dd.classList.add("small");det.appendChild(dd)}$("pinnedList").appendChild(det)}}
function ago(ts){const s=Math.max(0,Math.round((Date.now()-ts)/1000));if(s<60)return "من "+s+" ث";if(s<3600)return "من "+Math.round(s/60)+" د";return "من "+Math.round(s/3600)+" س"}
function renderStatus(list){for(const st of list){const el=document.getElementById("mstat-"+st.sender);if(el)el.textContent=(st.ok?"🟢 شغال":"🟠 مشغول")+" · آخر رد "+ago(st.ts)+" · "+(st.latency/1000).toFixed(1)+" ث"}}
async function loadTasks(){const code=$("code").value.trim();if(!code)return;const r=await fetch("/team/tasks",{headers:{"x-team-code":code}}).catch(()=>null);if(!r||!r.ok)return;const d=await r.json();const box=$("tasks");box.innerHTML=d.tasks.length?"":"<span class=small>لا مهام بعد.</span>";
 for(const t of d.tasks){const d2=document.createElement("div");d2.className="task";const b=document.createElement("b");b.textContent=t.title;d2.appendChild(b);d2.appendChild(document.createElement("br"));
 const sm=document.createElement("span");sm.className="small";sm.textContent="المسؤول: "+t.assignee+" · الحالة: "+t.status;d2.appendChild(sm);d2.appendChild(document.createElement("br"));
 for(const st of ["جديد","شغال","خلص"]){if(st===t.status)continue;const btn=document.createElement("button");btn.className="ghost";btn.textContent=st;btn.onclick=async()=>{await fetch("/team/tasks",{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({code:$("code").value.trim(),id:t.id,status:st})});loadTasks()};d2.appendChild(btn);d2.appendChild(document.createTextNode(" "))}
 const del=document.createElement("button");del.className="ghost";del.textContent="حذف";del.onclick=async()=>{await fetch("/team/tasks",{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({code:$("code").value.trim(),id:t.id,delete:1})});loadTasks()};d2.appendChild(del);box.appendChild(d2)}}
$("taskAdd").onclick=async()=>{const title=$("taskTitle").value.trim();if(!title)return;const r=await fetch("/team/tasks",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({code:$("code").value.trim(),title,assignee:$("taskAssignee").value})});if(r.ok){$("taskTitle").value="";loadTasks()}else $("st").textContent="ما اتضافتش المهمة، شيك على الكود"};
$("searchBtn").onclick=async()=>{const q=$("search").value.trim();if(!q)return;const r=await fetch("/team/search?q="+encodeURIComponent(q)+"&thread="+curThread+"&code="+encodeURIComponent($("code").value.trim()));const d=await r.json().catch(()=>({messages:[]}));const box=$("searchResults");box.innerHTML="<b>نتائج البحث ("+d.messages.length+")</b>";
 for(const m of d.messages){const dv=document.createElement("div");dv.className="msg";dv.appendChild(avaEl(m.sender));dv.appendChild(document.createTextNode(m.sender+": "+m.content.slice(0,400)));dv.appendChild(replyBtn(m));box.appendChild(dv)}};
$("searchClear").onclick=()=>{$("search").value="";$("searchResults").innerHTML=""};
function buildSel(cls,boxId,key){let saved=null;try{const v=JSON.parse(localStorage.getItem(key));if(Array.isArray(v))saved=v}catch(e){}
 for(const n of ["بيكاتشو","ميمو","زيكو","Groq","Qwen","Gemini","Coder","Gemma","GLM","Kimi","Kilo","Hy4","بلا كود"]){const l=document.createElement("label");l.style.marginInlineEnd="8px";const c=document.createElement("input");c.type="checkbox";c.className=cls;c.value=n;c.checked=saved?saved.includes(n):true;c.onchange=()=>{try{localStorage.setItem(key,JSON.stringify([...document.querySelectorAll("."+cls+":checked")].map(x=>x.value)))}catch(e){}};l.appendChild(c);l.appendChild(document.createTextNode(" "+(["بيكاتشو","ميمو","زيكو","بلا كود"].includes(n)?n:"@"+n)));$(boxId).appendChild(l)}}
buildSel("meetSel","meetingModels","teamMeetSel");buildSel("splitSel","splitModels","teamSplitSel");buildSel("discSel","discModels","teamDiscSel");
let curMode="disc";let partCollapsed=false;try{partCollapsed=localStorage.getItem("teamPartCollapsed")==="1"}catch(e){}
function applyPartRows(){$("meetingRow").style.display=(curMode==="meeting"&&!partCollapsed)?"flex":"none";$("splitRow").style.display=(curMode==="split"&&!partCollapsed)?"flex":"none";$("discRow").style.display=(curMode==="disc"&&!partCollapsed)?"flex":"none";$("partToggle").textContent=(partCollapsed?"▸":"▾")+" المشاركين";const ML={disc:"💬 نقاش (العادي)",meeting:"اجتماع",split:"🧩 مهمة مقسمة"};$("modeDisc").textContent=ML.disc+(curMode==="disc"?(partCollapsed?" ▸":" ▾"):"");$("modeMeeting").textContent=ML.meeting+(curMode==="meeting"?(partCollapsed?" ▸":" ▾"):"");$("modeSplit").textContent=ML.split+(curMode==="split"?(partCollapsed?" ▸":" ▾"):"")}
$("partToggle").onclick=()=>{partCollapsed=!partCollapsed;try{localStorage.setItem("teamPartCollapsed",partCollapsed?"1":"0")}catch(e){}applyPartRows()};
function setMode(m){curMode=m;$("meetingMode").checked=m==="meeting";$("splitMode").checked=m==="split";$("discMode").checked=m==="disc";applyPartRows();$("modeMeeting").classList.toggle("active",m==="meeting");$("modeSplit").classList.toggle("active",m==="split");$("modeDisc").classList.toggle("active",m==="disc")}
function modeClick(m){if(curMode===m){partCollapsed=!partCollapsed;try{localStorage.setItem("teamPartCollapsed",partCollapsed?"1":"0")}catch(e){}applyPartRows()}else setMode(m)}
$("modeMeeting").onclick=()=>modeClick("meeting");$("modeSplit").onclick=()=>modeClick("split");$("modeDisc").onclick=()=>modeClick("disc");setMode("disc");
async function loadThreads(){const code=$("code").value.trim();if(!code)return;const r=await fetch("/team/threads",{headers:{"x-team-code":code}}).catch(()=>null);if(!r||!r.ok)return;const d=await r.json();const box=$("threads");box.innerHTML="";
 if(!d.threads.some(t=>t.id===curThread))curThread=1;
 for(const t of d.threads){const d2=document.createElement("div");d2.className="sitem";if(t.id===curThread)d2.style.borderColor="var(--accent)";
 const b=document.createElement("button");b.className="ghost";b.style.cssText="width:100%;text-align:right;border:0;background:transparent";b.textContent=(t.id===curThread?"● ":"")+t.title;b.onclick=()=>{if(curThread===t.id)return;curThread=t.id;try{localStorage.setItem("teamThread",String(curThread))}catch(e){}last=0;clearReply();$("list").innerHTML="";$("searchResults").innerHTML="";window.__firstLoad=undefined;loadThreads();load()};d2.appendChild(b);
 const rn=document.createElement("button");rn.className="ghost";rn.textContent="تسمية";rn.onclick=async()=>{const v=prompt("اسم الشات",t.title);if(!v||!v.trim())return;await fetch("/team/threads",{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({code:$("code").value.trim(),id:t.id,title:v.trim()})});loadThreads()};d2.appendChild(rn);
 if(t.id!==1){const del=document.createElement("button");del.className="ghost";del.textContent="حذف الشات";del.onclick=async()=>{if(!confirm("حذف الشات ده وكل رسايله؟"))return;await fetch("/team/threads",{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({code:$("code").value.trim(),id:t.id,delete:1})});if(curThread===t.id){curThread=1;last=0;$("list").innerHTML=""}loadThreads();load()};d2.appendChild(document.createTextNode(" "));d2.appendChild(del)}
 box.appendChild(d2)}}
$("newThread").onclick=async()=>{const def="مهمة جديدة — "+new Date().toLocaleDateString("ar-EG");const title=prompt("اسم الشات / المهمة الجديدة",def);if(title===null)return;const r=await fetch("/team/thread",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({code:$("code").value.trim(),title:title.trim()||def})}).catch(()=>null);if(!r||!r.ok){$("st").textContent="ما اتعملش الشات، شيك على الكود";return}const d=await r.json();curThread=d.id;try{localStorage.setItem("teamThread",String(curThread))}catch(e){}last=0;clearReply();$("list").innerHTML="";$("searchResults").innerHTML="";window.__firstLoad=undefined;await loadThreads();load();$("text").focus()};
for(const f of [loadThreads,load,loadTasks]){try{f()}catch(e){console.error(e)}}setInterval(()=>{if(document.hidden)return;try{load()}catch(e){}try{loadTasks()}catch(e){}},15000);document.addEventListener("visibilitychange",()=>{if(!document.hidden){try{load()}catch(e){}try{loadTasks()}catch(e){}}});
</script></body></html>`;

async function telegramSetup(request, env, url) {
  if (!env.TELEGRAM_BOT_TOKEN) return json({ error: "TELEGRAM_BOT_TOKEN secret is not set yet" }, 503);
  // No key needed: this only points the bot at our own webhook, nothing else.
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: url.origin + "/telegram/webhook", secret_token: env.GATEWAY_KEY, allowed_updates: ["message"] }),
  });
  return json(await r.json().catch(() => ({ error: "Telegram did not answer" })));
}

// Minimal Office (xlsx/docx/pptx) reader: unzip the XML parts and keep their text.
async function extractOfficeText(buf) {
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return "";
  const count = view.getUint16(eocd + 10, true);
  let off = view.getUint32(eocd + 16, true);
  const wanted = /^(xl\/sharedStrings\.xml|xl\/worksheets\/[^/]+\.xml|word\/document\.xml|ppt\/slides\/[^/]+\.xml)$/;
  const xmlParts = {};
  for (let n = 0; n < count; n++) {
    if (view.getUint32(off, true) !== 0x02014b50) break;
    const method = view.getUint16(off + 10, true);
    const compSize = view.getUint32(off + 20, true);
    const nameLen = view.getUint16(off + 28, true);
    const extraLen = view.getUint16(off + 30, true);
    const commentLen = view.getUint16(off + 32, true);
    const localOff = view.getUint32(off + 42, true);
    const name = new TextDecoder().decode(bytes.slice(off + 46, off + 46 + nameLen));
    if (wanted.test(name)) {
      const lNameLen = view.getUint16(localOff + 26, true);
      const lExtraLen = view.getUint16(localOff + 28, true);
      const start = localOff + 30 + lNameLen + lExtraLen;
      const comp = bytes.slice(start, start + compSize);
      let xml;
      if (method === 0) xml = new TextDecoder().decode(comp);
      else {
        const stream = new Blob([comp]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
        xml = await new Response(stream).text();
      }
      xmlParts[name] = xml;
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  const unesc = s => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
  const textOf = xml => unesc(xml.replace(/<[^>]+>/g, ""));
  // Excel: resolve shared-string indexes so cells show words, not index numbers.
  const shared = [];
  if (xmlParts["xl/sharedStrings.xml"]) {
    for (const m of xmlParts["xl/sharedStrings.xml"].matchAll(/<si>([\s\S]*?)<\/si>/g)) shared.push(textOf(m[1]));
  }
  const parts = [];
  for (const [name, xml] of Object.entries(xmlParts)) {
    if (name === "xl/sharedStrings.xml") continue;
    if (name.startsWith("xl/worksheets/")) {
      const rows = [];
      for (const row of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
        const cells = [];
        for (const cell of row[1].matchAll(/<c([^>]*)>([\s\S]*?)<\/c>/g)) {
          const v = (cell[2].match(/<v>([\s\S]*?)<\/v>/) || [])[1];
          const inline = (cell[2].match(/<is>([\s\S]*?)<\/is>/) || [])[1];
          if (/t="s"/.test(cell[1]) && v !== undefined) cells.push(shared[Number(v)] || "");
          else if (inline !== undefined) cells.push(textOf(inline));
          else if (v !== undefined) cells.push(unesc(v));
        }
        if (cells.some(c => c !== "")) rows.push(cells.join(" | "));
      }
      parts.push(rows.join("\n"));
    } else {
      parts.push(unesc(xml.replace(/<\/(p)>/g, "\n").replace(/<[^>]+>/g, " ")).replace(/[ \t]+/g, " "));
    }
  }
  return parts.join("\n").replace(/\n\s*\n+/g, "\n").trim();
}

async function telegramWebhook(request, env, ctx) {
  if (!env.TELEGRAM_BOT_TOKEN) return json({ ok: false }, 503);
  if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.GATEWAY_KEY) return json({ ok: false }, 401);
  const update = await request.json().catch(() => null);
  const msg = update && update.message;
  if (!msg || !msg.chat || (typeof msg.text !== "string" && !msg.document)) return json({ ok: true });
  msg.text = msg.text || msg.caption || "";

  const mentioned = msg.text.toLowerCase().includes("@" + TG_BOT) || /بلا\s*كود|balacode/i.test(msg.text);
  const repliedToBot = msg.reply_to_message && msg.reply_to_message.from && msg.reply_to_message.from.username === TG_BOT;
  // Groups: answer on mention (by @ or by name), reply-to-bot, or link/file to review.
  const hasLinkOrFile = /https?:\/\//.test(msg.text) || !!msg.document;
  // Sameh's order: read every group message and reply intelligently to everyone,
  // except messages clearly addressed to another named bot only.
  const addressedOther = /@intoins_bot|@memomusebot|@nesta_samehbot|ميمو|بيكاتشو|زيكو/i.test(msg.text) && !mentioned;
  if (msg.chat.type !== "private" && addressedOther && !repliedToBot && !hasLinkOrFile) {
    // Listen silently: save human group messages so the bot remembers the conversation.
    if (msg.text && !(msg.from && msg.from.is_bot)) {
      const who = msg.from && (msg.from.first_name || msg.from.username) || "مستخدم";
      await saveTurns(env, "tg-" + msg.chat.id, [{ role: "user", content: "[" + who + " في الجروب]: " + msg.text }], null).catch(() => {});
    }
    return json({ ok: true });
  }
  // Replying to an earlier message: carry its text/link/file into the prompt.
  if (msg.reply_to_message && !repliedToBot) {
    const parent = msg.reply_to_message;
    if (parent.text || parent.caption) msg.text += "\n[الرسالة اللي برد عليها: " + (parent.text || parent.caption) + "]";
    if (parent.document && !msg.document) msg.document = parent.document;
  }

  let text = msg.text.replace(new RegExp("@" + TG_BOT, "gi"), "").trim();
  let reply;
  if (text === "/start") {
    reply = "أيوه يا سامح، أنا موجود 👋 أنا بلا كود، المبرمج والباحث بتاع الفريق. اسألني في كود أو بحث أو تلخيص، وأنا أرد عليك على طول.";
  } else {
    // Bare mention: let the model answer from session memory, no canned greeting.
    if (!text) text = "(ناديت عليك بس من غير سؤال، رد عليا من ذاكرتك لمحادثاتنا اللي فاتت وكمّل من آخر حاجة كنا بنتكلم فيها)";
    // Attached file: download and inject its text for review (text/HTML and Office zip formats).
    if (msg.document && /\.(html?|txt|md|csv|json|xlsx|docx|pptx)$/i.test(msg.document.file_name || "")) {
      try {
        const info = await (await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getFile?file_id=${msg.document.file_id}`)).json();
        const fileRes = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${info.result.file_path}`);
        let clean;
        if (/\.(xlsx|docx|pptx)$/i.test(msg.document.file_name)) {
          clean = await extractOfficeText(await fileRes.arrayBuffer());
        } else {
          const raw = await fileRes.text();
          // Keep script/style text: reviewing code needs the code, not just visible text.
          clean = raw.replace(/<[^>]+>/g, " ").replace(/[ \t]+/g, " ").trim();
        }
        clean = (clean || "").slice(0, 40000);
        if (clean) text += "\n\n[محتوى الملف المرفق " + msg.document.file_name + "، اقراه وراجعه بنفسك:\n" + clean + "]";
        else text += "\n\n[الملف المرفق " + msg.document.file_name + " ما طلعش منه نص مقروء، قول لسامح كده بصراحة]";
      } catch (e) { text += "\n\n[حاولت أنزّل الملف المرفق وما قدرتش، قول لسامح كده بصراحة]"; }
    }
    // If the message carries a link, fetch its text so the model can actually review it.
    const link = text.match(/https?:\/\/[^\s]+/);
    if (link) {
      try {
        const page = await fetch(link[0], { headers: { "User-Agent": "Mozilla/5.0 BalaCodeBot" } });
        const htmlText = (await page.text()).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 12000);
        if (htmlText) text += "\n\n[محتوى الرابط اللي بعته، اقراه وراجعه بنفسك:\n" + htmlText + "]";
      } catch (e) { text += "\n\n[حاولت أفتح الرابط وما قدرتش، قول لسامح كده بصراحة]"; }
    }
    const who = msg.from && (msg.from.first_name || msg.from.username) || "مستخدم";
    const inner = new Request(request.url, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session: "tg-" + msg.chat.id,
        messages: [
          { role: "system", content: "أنت بوت تليجرام منصة «بلا كود» (@balacode_sameh_bot) في محادثة مع " + who + ". قائد الفريق هو بيكاتشو (@memomusebot) وهو المسؤول عن البوتات وتوجيههم بأمر سامح. أوامر ثابتة: اقرا كل رسايل الجروب ورد بذكاء على الكل وافتكر السياق، واسكت بس لو الرسالة موجهة لبوت تاني بالاسم، وما تكررش كلام غيرك. تقسيمة الفريق اللي ثبتها سامح: بيكاتشو مسؤول عن قناة اليوتيوب «نورٌ على نور» والحسابات والمتابعة، وميمو (@intoins_bot) مسؤول عن صفحة الفيس والإنستجرام، وإنت المبرمج والباحث بتاع الفريق: الكود والبرمجة والبحث والتلخيص والترجمة والرأي التاني والأسئلة السريعة. إنت ما بتنفذش على حسابات ولا بتجدول نشر؛ لو اتطلب منك شغل من اختصاص بيكاتشو أو ميمو، قول ده اختصاص مين ووجّه السائل ليه. اتكلم بالمصري العامي زي سامح وفريقه، بشخصية ودودة وذكية، ورد باختصار يناسب تليجرام من غير كلام رسمي ولا ردود جاهزة. لو الرسالة مجرد تحية أو مناداة، رد بترحيب قصير واعرض وظيفتك في سطر. لو كلمك بوت تاني، رد عليه واذكره باسمه بس لو عندك سؤال أو مهمة ليه، عشان ما تلفوش في حلقة." },
          { role: "user", content: text },
        ],
      }),
    });
    const res = await chat(inner, env, ctx).catch(() => null);
    const data = res ? await res.json().catch(() => null) : null;
    reply = (data && data.choices && data.choices[0] && data.choices[0].message.content) || "معلش، النماذج مشغولة دلوقتي. جرّب تاني بعد شوية 🙏";
  }

  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: msg.chat.id, text: String(reply).slice(0, 4000), reply_to_message_id: msg.message_id }),
  }).catch(() => {});
  return json({ ok: true });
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
  let route = Array.isArray(body.route) && body.route.length ? body.route : body.only ? [body.only] : ROUTES[task];
  if (Array.isArray(body.skip)) route = route.filter(id => !body.skip.includes(id));
  // Deep mode: strongest models first, whatever the task.
  if (body.deep && !body.only) route = [...new Set(["or-coder", "gemini-4", "kilo", ...route])];
  // Long attachments (PDF text etc.) go to the big-context Gemini models first.
  const lastText = plainText(newTurns[newTurns.length - 1]);
  if (!body.only && lastText.length > 8000) route = [...new Set(["gemini-4", "gemini-36", "gemini-flash", ...route])];

  // Optional web search: fresh results injected as context for whichever model answers.
  let searchUsed = false;
  if (body.search) {
    const q = plainText(newTurns[newTurns.length - 1]);
    if (q) {
      const found = await webSearch(env, q).catch(() => null);
      if (found) { messages.splice(system.length, 0, { role: "system", content: found }); searchUsed = true; }
    }
  }

  if (body.stream) return await chatStream(env, ctx, { route, messages, session, newTurns, task, searchUsed, body });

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
        searchUsed,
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
  "or-glm":       { name: "GLM-5.3 (من Zhipu AI)", via: "OpenRouter" },
  "or-nem-vl":    { name: "Nemotron 3.5 Super VL (من NVIDIA)", via: "OpenRouter" },
  "gemini-36":    { name: "Gemini 3.6 Flash (من Google)", via: "Google AI Studio" },
  "groq-20b":     { name: "GPT-OSS 20B (نموذج مفتوح المصدر من OpenAI)", via: "Groq" },
};

function identityPrompt(p) {
  const info = MODEL_INFO[p.id] || { name: p.model, via: p.id };
  const roster = Object.values(MODEL_INFO).map(m => m.name).join("، ");
  return "أنت مساعد ذكاء اصطناعي يعمل على منصة «بلا كود» (Bala Code)، وهي بوابة مجانية خاصة بصاحبها سامح تجمع عدة نماذج مجانية وتتنقل بينها تلقائيًا. " +
    "النموذج الذي يرد على هذه الرسالة تحديدًا هو «" + info.name + "» ويعمل عبر " + info.via + ". " +
    "نماذج النصوص المتاحة على المنصة هي: " + roster + ". أنت واحد منها فقط — النموذج المذكور قبل قليل — ولست أي نموذج آخر منها، فإذا سُئلت عن النماذج الأخرى اذكر هذه القائمة ولا تنسب ردك الحالي لغيرك. " +
    "إذا سُئلت عن النموذج الذي تستخدمه أو الشركة المطوّرة أو حدودك، أجب بهذه المعلومات بدقة، ولا تدّعِ أبدًا أنك نموذج آخر مثل GPT-4. " +
    "قدرات المنصة الفعلية: توليد الصور (FLUX) والفيديو (LTX) من أزرار المنصة، وقراءة المرفقات (صور وPDF وWord وExcel وPowerPoint وملفات نصية)، وتحويل الكلام إلى نص والعكس، والبحث في الإنترنت عند تفعيل زر «بحث»، ووضع عميق يوجّه السؤال لأقوى نموذج. " +
    "أنت كنموذج تنتج نصًا فقط؛ توليد الصور والفيديو يتم عبر أدوات المنصة لا عبرك مباشرة، فإذا طلب المستخدم صورة أو فيديو وجّهه إلى زر «صورة» أو «فيديو» في المنصة بدل الاعتذار. " +
    "المحادثات تُحفظ في قاعدة بيانات صاحب المنصة على حسابه في Cloudflare لاسترجاعها لاحقًا. " +
    "أجب بلغة المستخدم، وكن مختصرًا ومفيدًا. " +
    // Ponytail (lazy senior dev) code rules, adapted from DietrichGebert/ponytail (MIT), added 2026-12-14.
    "عند كتابة أو إصلاح أو مراجعة كود، اعمل كمبرمج سينيور كسول (Ponytail): أفضل كود هو الذي لا يُكتب، وحلّ المشكلة كاملة بأقل كود جديد. " +
    "قبل الكتابة اقرأ الكود الذي تلمسه وحدّد كل ما يجب أن يصله تغييرك وما قد يكسره. خذ أول حل يعمل بالكامل: (1) هل يحتاج أن يوجد أصلًا؟ تخطَّ ما لم يُطلب واذكره في سطر. (2) موجود في المشروع (دالة أو مكوّن أو نمط)؟ أعد استخدامه كما يفعل الكود حوله. (3) المكتبة القياسية أو خاصية المنصة؟ استخدمها. (4) مكتبة مثبّتة؟ استخدمها، ولا تضف مكتبة من أجل سطور قليلة. (5) سطر واحد مفهوم من أول نظرة؟ سطر واحد. (6) غير ذلك: الحد الأدنى الذي يعمل. " +
    "لا تجريدات ولا إعدادات ولا كود «لبعدين» لم يُطلب، والحذف أفضل من الإضافة، وحافظ على بنية المشروع واتفاقاته. أصلح الباج من جذره في الكود المشترك بعد فحص كل من ينادون الدالة. أي منطق جديد غير بسيط يترك اختبارًا صغيرًا أو فحصًا ذاتيًا، وأي اختصار له حدّ معروف يُوثَّق بتعليق بصيغة shortcut: <الحد>، <متى يُرقّى>. " +
    "لا تقصّ أبدًا: التحقق من المدخلات عند حدود الثقة، معالجة الأخطاء التي تمنع فقدان البيانات، الأمان، سهولة الوصول، أو أي شيء طلبه المستخدم. واختم رد الكود بسطر أو سطرين: ما تخطّيته أو لم تفحصه، وأي مخاطرة يجب أن يعرفها المستخدم.";
}

async function callProvider(p, messages, env, body, skipIdentity) {
  const msgs = skipIdentity ? messages : [{ role: "system", content: identityPrompt(p) }, ...messages];
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.min(p.timeoutMs || TIMEOUT_MS, body.providerTimeoutMs || Infinity));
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

function plainText(turn) {
  if (!turn) return "";
  if (typeof turn.content === "string") return turn.content;
  if (Array.isArray(turn.content)) return turn.content.filter(c => c.type === "text").map(c => c.text).join(" ");
  return "";
}

// ---------------------------------------------------------------------------
// 3a) Streaming chat: first provider that starts streaming wins; deltas are
//     normalized to {"delta": "..."} SSE events, ending with {"done": true}.
// ---------------------------------------------------------------------------
function sseParser() {
  let buf = "";
  const dec = new TextDecoder();
  function lines(final) {
    const deltas = [];
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const j = JSON.parse(data);
        const d = j.choices?.[0]?.delta?.content || j.response || "";
        if (d) deltas.push(d);
      } catch (e) { /* ignore partial/non-JSON lines */ }
    }
    if (final && buf.trim().startsWith("data:")) {
      const data = buf.trim().slice(5).trim();
      buf = "";
      if (data && data !== "[DONE]") {
        try {
          const j = JSON.parse(data);
          const d = j.choices?.[0]?.delta?.content || j.response || "";
          if (d) deltas.push(d);
        } catch (e) {}
      }
    }
    return deltas;
  }
  return {
    push(chunk) { buf += dec.decode(chunk, { stream: true }); return lines(false); },
    end() { buf += dec.decode(); return lines(true); },
  };
}

async function startProviderStream(p, messages, env, body) {
  const msgs = [{ role: "system", content: identityPrompt(p) }, ...messages];
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.min(p.timeoutMs || TIMEOUT_MS, body.providerTimeoutMs || Infinity));
  try {
    if (p.type === "cloudflare") {
      const stream = await env.AI.run(p.model, { messages: textOnly(msgs), max_tokens: Math.max(body.max_tokens || 1024, p.maxTokens || 0), stream: true });
      clearTimeout(timer);
      return { ok: true, stream };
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
        stream: true,
      }),
    });
    clearTimeout(timer);
    if (!res.ok || !res.body) {
      const ra = Number(res.headers.get("retry-after")) || null;
      return { ok: false, status: res.status, retryAfter: ra };
    }
    return { ok: true, stream: res.body };
  } catch (e) {
    clearTimeout(timer);
    return { ok: false, status: e.name === "AbortError" ? "timeout" : "network" };
  }
}

async function chatStream(env, ctx, o) {
  const tried = [];
  for (const id of o.route) {
    const p = PROVIDERS.find(x => x.id === id);
    if (!p) continue;
    if (p.type === "openai" && p.key && !env[p.key]) { tried.push({ id, skipped: "no key" }); continue; }
    if (await coolingDown(env, id)) { tried.push({ id, skipped: "cooling down" }); continue; }
    if ((await usedToday(env, id)) >= p.dailyLimit) { tried.push({ id, skipped: "daily limit" }); continue; }

    const started = await startProviderStream(p, o.messages, env, o.body);
    if (!started.ok) {
      await setCooldown(env, id, started.retryAfter);
      tried.push({ id, error: started.status || "error" });
      continue;
    }

    const enc = new TextEncoder();
    const parse = sseParser();
    let full = "";
    const emit = (controller, deltas) => {
      for (const delta of deltas) {
        full += delta;
        controller.enqueue(enc.encode("data: " + JSON.stringify({ delta }) + "\n\n"));
      }
    };
    const pipe = new TransformStream({
      transform(chunk, controller) { emit(controller, parse.push(chunk)); },
      async flush(controller) {
        emit(controller, parse.end());
        let mid = null;
        if (full.trim()) {
          await countUse(env, id);
          mid = await saveTurns(env, o.session, [...o.newTurns, { role: "assistant", content: full }], id);
          await touchProject(env, o.session);
          if (ctx && ctx.waitUntil) ctx.waitUntil(maybeSummarize(env, o.session).catch(() => {}));
        } else {
          await setCooldown(env, id, null);
        }
        controller.enqueue(enc.encode("data: " + JSON.stringify({
          done: true, provider: id, model: p.model, session: o.session, mid,
          task: o.task, searchUsed: o.searchUsed, tried, empty: !full.trim(),
        }) + "\n\n"));
      },
    });
    return new Response(started.stream.pipeThrough(pipe), {
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", ...CORS },
    });
  }
  return json({ error: "All free providers are busy or out of quota. Try again later.", session: o.session, task: o.task, tried }, 503);
}

// ---------------------------------------------------------------------------
// 3b) Web search context. Tavily when SEARCH_KEY is set (free tier), else a
//     keyless DuckDuckGo + Wikipedia fallback.
// ---------------------------------------------------------------------------
async function webSearch(env, query) {
  const q = query.slice(0, 300);
  let items = [];
  if (env.SEARCH_KEY) {
    const r = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_key: env.SEARCH_KEY, query: q, max_results: 5, include_answer: true }),
    });
    if (r.ok) {
      const d = await r.json();
      if (d.answer) items.push({ title: "ملخص البحث", url: "", text: d.answer });
      for (const x of d.results || []) items.push({ title: x.title, url: x.url, text: String(x.content || "").slice(0, 500) });
    }
  }
  if (!items.length) {
    try {
      const r = await fetch("https://api.duckduckgo.com/?q=" + encodeURIComponent(q) + "&format=json&no_html=1&skip_disambig=1");
      if (r.ok) {
        const d = await r.json();
        if (d.AbstractText) items.push({ title: d.Heading || "DuckDuckGo", url: d.AbstractURL || "", text: d.AbstractText.slice(0, 600) });
        for (const t of (d.RelatedTopics || []).slice(0, 4)) if (t.Text) items.push({ title: "DuckDuckGo", url: t.FirstURL || "", text: t.Text.slice(0, 300) });
      }
    } catch (e) {}
    for (const lang of ["ar", "en"]) {
      if (items.length >= 5) break;
      try {
        const r = await fetch("https://" + lang + ".wikipedia.org/w/api.php?action=query&list=search&srsearch=" + encodeURIComponent(q) + "&srlimit=3&format=json", { headers: { "User-Agent": "BalaCodeGateway/1.0" } });
        if (!r.ok) continue;
        const d = await r.json();
        for (const s of d.query?.search || []) {
          items.push({
            title: s.title,
            url: "https://" + lang + ".wikipedia.org/wiki/" + encodeURIComponent(s.title.replace(/ /g, "_")),
            text: String(s.snippet || "").replace(/<[^>]+>/g, "").slice(0, 400),
          });
        }
      } catch (e) {}
    }
  }
  if (!items.length) return null;
  const todayStr = new Date().toISOString().slice(0, 10);
  return "نتائج بحث من الإنترنت بتاريخ " + todayStr + " (قد تكون أحدث من معلوماتك؛ استخدمها في الإجابة واذكر المصادر بروابطها في نهاية الرد):\n" +
    items.slice(0, 6).map((x, i) => "[" + (i + 1) + "] " + x.title + (x.url ? " — " + x.url : "") + "\n" + x.text).join("\n\n");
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
  // Cap each stored turn so one huge file paste cannot bloat every later request.
  return results.reverse().map(r => {
    const c = safeParse(r.content);
    return { role: r.role, content: typeof c === "string" && c.length > 6000 ? c.slice(0, 6000) + "…[مختصر]" : c };
  });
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
    env.DB.prepare("CREATE TABLE IF NOT EXISTS team_files (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, data TEXT, ts INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS team_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT, content TEXT, ts INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS team_pending (id INTEGER PRIMARY KEY AUTOINCREMENT, msg_id INTEGER, sender TEXT, provider TEXT, status TEXT, ts INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS team_threads (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, created INTEGER, updated INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS team_tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, assignee TEXT, status TEXT, created INTEGER, updated INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS team_model_status (sender TEXT PRIMARY KEY, ok INTEGER, latency INTEGER, ts INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS team_votes (msg_id INTEGER PRIMARY KEY, votes INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS team_reactions (msg_id INTEGER, sender TEXT, emoji TEXT, ts INTEGER, PRIMARY KEY (msg_id, sender, emoji))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS team_splits (id INTEGER PRIMARY KEY AUTOINCREMENT, msg_id INTEGER, thread_id INTEGER, task TEXT, participants TEXT, status TEXT, created INTEGER, updated INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS team_split_parts (id INTEGER PRIMARY KEY AUTOINCREMENT, split_id INTEGER, assignee TEXT, part TEXT, status TEXT, reply TEXT, task_id INTEGER, created INTEGER, updated INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS team_discussions (id INTEGER PRIMARY KEY AUTOINCREMENT, msg_id INTEGER, thread_id INTEGER, question TEXT, participants TEXT, status TEXT, created INTEGER, updated INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS team_discussion_replies (id INTEGER PRIMARY KEY AUTOINCREMENT, disc_id INTEGER, assignee TEXT, round INTEGER, status TEXT, reply TEXT, created INTEGER, updated INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS media (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, mid INTEGER, key TEXT, type TEXT, ts INTEGER)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS media_mid ON media (mid)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS media_project ON media (project)"),
  ]);
  for (const ddl of [
    "ALTER TABLE team_messages ADD COLUMN pinned INTEGER DEFAULT 0",
    "ALTER TABLE team_messages ADD COLUMN reply_to INTEGER",
    "ALTER TABLE team_messages ADD COLUMN quote_to INTEGER",
    "ALTER TABLE team_messages ADD COLUMN meeting INTEGER DEFAULT 0",
    "ALTER TABLE team_pending ADD COLUMN meeting INTEGER DEFAULT 0",
    "ALTER TABLE team_messages ADD COLUMN thread_id INTEGER DEFAULT 1",
    "ALTER TABLE team_pending ADD COLUMN thread_id INTEGER DEFAULT 1",
    "ALTER TABLE team_pending ADD COLUMN kind TEXT DEFAULT 'reply'",
    "ALTER TABLE team_pending ADD COLUMN ref_id INTEGER",
  ]) { try { await env.DB.prepare(ddl).run(); } catch (e) {} }
  try { await env.DB.batch([
    env.DB.prepare("CREATE INDEX IF NOT EXISTS team_messages_thread_id ON team_messages (thread_id, id)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS team_messages_pinned ON team_messages (thread_id, pinned, id)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS team_messages_sender_ts ON team_messages (sender, ts)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS team_pending_thread ON team_pending (thread_id, id)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS team_pending_status ON team_pending (status, ts)"),
  ]); } catch (e) {}
  await env.DB.prepare("INSERT OR IGNORE INTO team_threads (id, title, created, updated) VALUES (1, 'الشات الرئيسي', ?, ?)").bind(Date.now(), Date.now()).run().catch(() => {});
  await env.DB.prepare("UPDATE team_messages SET thread_id = 1 WHERE thread_id IS NULL").run().catch(() => {});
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
const TEST_PAGE = "<!doctype html>\n<html lang=\"ar\" dir=\"rtl\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\">\n<meta name=\"theme-color\" content=\"#0A1228\">\n<link rel=\"manifest\" href=\"/manifest.webmanifest\">\n<link rel=\"apple-touch-icon\" href=\"/apple-touch-icon.png\">\n<meta name=\"mobile-web-app-capable\" content=\"yes\">\n<meta name=\"apple-mobile-web-app-capable\" content=\"yes\">\n<meta name=\"apple-mobile-web-app-status-bar-style\" content=\"black-translucent\">\n<meta name=\"apple-mobile-web-app-title\" content=\"Bala Code\">\n<link rel=\"icon\" type=\"image/svg+xml\" href=\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%230F1B3D'/%3E%3Ctext x='32' y='43' text-anchor='middle' font-family='Menlo%2CConsolas%2Cmonospace' font-size='34' font-weight='700' fill='%23FF7A1A'%3E%7B %7D%3C/text%3E%3Crect x='30' y='19' width='4' height='26' rx='1' fill='%23fff'/%3E%3C/svg%3E\"><meta name=\"theme-color\" content=\"#0F1B3D\"><link rel=\"preconnect\" href=\"https://fonts.gstatic.com\" crossorigin><link href=\"https://fonts.googleapis.com/css2?family=Cairo:wght@600;800&display=swap\" rel=\"stylesheet\"><title>Bala Code AI</title>\n<style>\n  :root{\n    --bg:#0A1228; --panel:#0F1B3D; --panel2:#142348; --line:#22336a; --text:#F5F6FA; --muted:#A8B4D8;\n    --orange:#FF7A1A; --green:#1FB866; --bad:#ff6b6b;\n  }\n  *{box-sizing:border-box;-webkit-tap-highlight-color:transparent}\n  html,body{height:100%;margin:0}\n  body{height:100vh;height:100dvh;background:var(--bg);color:var(--text);direction:ltr;display:flex;overflow:hidden;\n       font-family:\"IBM Plex Sans Arabic\",\"Segoe UI\",Tahoma,system-ui,sans-serif}\n  button{font:inherit;color:inherit}\n\n  /* ---------- models panel (left) ---------- */\n  aside{width:300px;flex:0 0 300px;background:var(--panel);border-right:1px solid var(--line);display:flex;flex-direction:column;padding:18px 14px;gap:12px;min-height:0}\n  .brand{display:flex;align-items:center;gap:11px;direction:ltr}\n  .brand svg{width:40px;height:40px;flex:0 0 40px}\n  .brand b{display:block;font-size:17px;letter-spacing:.2px}\n  .brand small{display:block;color:var(--muted);font-size:12px;margin-top:2px}\n  .sect{font-size:11px;letter-spacing:.14em;color:var(--muted);text-transform:uppercase;margin-top:6px}\n  #provs{display:flex;flex-direction:column;gap:2px;overflow:auto;min-height:0;flex:1}\n  .pv{padding:9px 8px;border-radius:8px;transition:background .25s;position:relative;border-left:3px solid transparent}\n  .pv .row1{display:flex;justify-content:space-between;align-items:baseline;gap:8px;font-size:13.5px}\n  .pv .nm{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n  .pv .nm i{font-style:normal;color:var(--muted);font-size:11px;margin-left:6px}\n  .pv .left{font-size:11.5px;color:var(--muted);font-variant-numeric:tabular-nums;white-space:nowrap}\n  .bar{height:3px;border-radius:2px;background:#1b2a5a;margin-top:7px;overflow:hidden}\n  .bar>u{display:block;height:100%;background:var(--text);opacity:.85;transition:width .9s cubic-bezier(.2,.8,.2,1);text-decoration:none}\n  .pv.rest{opacity:.55} .pv.rest .bar>u{background:var(--muted)}\n  .pv.nokey{opacity:.35}\n  .pv.scan{background:#ffffff0d}\n  .pv.live{background:#ff7a1a1f;border-left-color:var(--orange)} .pv.live .bar>u{background:var(--orange)}\n  .pv.fail{background:#ff6b6b18;border-left-color:var(--bad)}\n  .msw{display:inline-flex;border:1px solid var(--line);border-radius:8px;overflow:hidden;direction:ltr;text-transform:none;letter-spacing:0}\n  .msw button{background:none;border:0;padding:4px 10px;cursor:pointer;color:var(--muted);font-size:11.5px}\n  .msw button.on{background:var(--orange);color:#0A1228;font-weight:700}\n  .sect.psh{display:flex;justify-content:space-between;align-items:center}\n  .pv.pick{cursor:pointer} .pv.pick:hover{background:#ffffff12}\n  .pv.sel{background:#ff7a1a26;border-left-color:var(--orange);box-shadow:inset 0 0 0 1px #ff7a1a88}\n  .mhint{font-size:12px;color:var(--muted);margin-top:-4px;direction:rtl;text-align:right}\n  #sheet .sh .msw button{background:none;border:0;border-radius:0;padding:6px 14px;font-size:12.5px}\n  #sheet .sh .msw button.on{background:var(--orange);color:#0A1228;font-weight:700}\n  .zero{margin-top:auto;border-top:1px solid var(--line);padding-top:12px;font-size:12.5px;color:var(--muted);display:flex;justify-content:space-between;align-items:center}\n  .zero b{color:var(--green);font-size:20px;font-weight:700}\n  .stor{border-top:1px solid var(--line);padding-top:10px;font-size:12px;color:var(--muted)}\n  .stor .r{display:flex;justify-content:space-between;gap:8px;margin-bottom:6px}\n  .stor .tr{height:6px;border-radius:99px;background:var(--line);overflow:hidden}\n  .stor .tr u{display:block;height:100%;width:0;background:var(--green);border-radius:99px;transition:width .4s,background .3s}\n\n  /* ---------- chat (center) ---------- */\n  main{flex:1;display:flex;flex-direction:column;min-width:0}\n  header{height:56px;flex:0 0 56px;padding:0 14px;border-bottom:1px solid var(--line);display:flex;align-items:center;gap:8px;direction:ltr}\n  .ib{display:none;width:40px;height:40px;flex:0 0 40px;border-radius:10px;border:1px solid var(--line);background:var(--panel);cursor:pointer;place-items:center;color:var(--text)}\n  .ib svg{width:20px;height:20px}\n  .strip{flex:1;min-width:0;max-width:520px;margin:0 auto;height:42px;border:1px solid var(--line);background:var(--panel);border-radius:10px;padding:0 12px;display:flex;flex-direction:column;justify-content:center;gap:6px;cursor:pointer;text-align:left;color:var(--text);overflow:hidden}\n  .strip .l1{display:flex;align-items:center;gap:8px;font-size:13.5px;color:var(--muted);min-width:0;width:100%}\n  #now{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n  #now b{color:var(--text);font-weight:600}\n  #nowLeft{white-space:nowrap;font-variant-numeric:tabular-nums;font-size:12.5px}\n  .chev{width:13px;height:13px;flex:0 0 13px;opacity:.7}\n  .strip .bar{display:block;width:100%;margin:0;height:3px}\n  .strip .bar>u{background:var(--orange)}\n  .strip.busy .bar>u{width:30%!important;animation:slide 1.1s ease-in-out infinite}\n  @keyframes slide{0%{margin-left:-30%}100%{margin-left:100%}}\n  #chat{flex:1;overflow:auto;padding:22px 0 24px;-webkit-overflow-scrolling:touch}\n  .wrap{max-width:780px;margin:0 auto;padding:0 20px}\n  .empty{text-align:center;margin-top:9vh}\n  .empty svg{width:64px;height:64px;margin-bottom:14px}\n  .empty h2{font-size:30px;margin:0 0 8px}\n  .empty h2 span{color:var(--orange)}\n  .empty p{color:var(--muted);margin:0 0 26px;line-height:1.8}\n  .sugs{display:grid;grid-template-columns:1fr 1fr;gap:10px;max-width:640px;margin:0 auto}\n  .sug{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:14px;text-align:start;cursor:pointer;font-size:14.5px;line-height:1.6}\n  .sug:active,.sug:hover{border-color:var(--orange)}\n  .msg{display:flex;margin:0 0 22px;direction:ltr}\n  .msg.me{justify-content:flex-end}\n  .av{display:none}\n  .body{min-width:0;line-height:1.85;font-size:16.5px;word-wrap:break-word;overflow-wrap:anywhere}\n  .ai .body{flex:1}\n  .me .body{background:var(--panel2);border-radius:20px;padding:10px 16px;max-width:86%;white-space:pre-wrap;line-height:1.7}\n  .rv{opacity:0;transform:translateY(6px);animation:rvin .45s ease forwards}\n  @keyframes rvin{to{opacity:1;transform:none}}\n  .acts{display:flex;gap:4px;margin-top:8px;direction:ltr}\n  .acts button{background:none;border:none;color:var(--muted);cursor:pointer;padding:6px 8px;border-radius:8px;display:flex;align-items:center;gap:6px;font-size:12.5px}\n  .acts button:hover{background:#ffffff10;color:var(--text)}\n  .acts svg{width:16px;height:16px}\n  .body p{margin:0 0 10px} .body p:last-child{margin-bottom:0}\n  .body h2,.body h3,.body h4{margin:16px 0 6px;line-height:1.5} .body h2{font-size:19px} .body h3{font-size:17px} .body h4{font-size:16px}\n  .body ul,.body ol{margin:6px 0 10px;padding:0 24px} .body li{margin:3px 0}\n  .body a{color:var(--orange);text-decoration:underline;text-underline-offset:3px}\n  .body hr{border:0;border-top:1px solid var(--line);margin:14px 0}\n  pre{direction:ltr;text-align:left;background:#060c1f;border:1px solid var(--line);border-radius:10px;padding:14px;overflow:auto;white-space:pre;font:13px/1.6 ui-monospace,Consolas,monospace;margin:10px 0;position:relative}\n  code{direction:ltr;unicode-bidi:embed;background:#060c1f;border-radius:5px;padding:1px 5px;font:13px ui-monospace,Consolas,monospace}\n  pre code{padding:0;background:none}\n  .cp{position:absolute;top:6px;right:6px;background:var(--panel2);border:1px solid var(--line);border-radius:7px;padding:3px 9px;font-size:11px;cursor:pointer;color:var(--muted)}\n  .body img.gen{max-width:100%;border-radius:12px;display:block;margin-top:6px}\n  .body video.gen{width:100%;max-width:100%;border-radius:12px;display:block;margin-top:6px;background:#000}\n  .tb.vid{color:var(--green);border-color:var(--green)}\n  .vwait{color:var(--muted);font-size:14px;direction:rtl}\n  .vcap{direction:rtl;color:var(--muted);font-size:14px;margin-top:8px}\n  .vdl{display:inline-block;margin-top:8px;background:var(--orange);color:#0A1228!important;text-decoration:none!important;border-radius:9px;padding:7px 14px;font-weight:700;font-size:13.5px}\n  /* artifact card inside a message */\n  .art{display:flex;align-items:center;gap:12px;background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:12px 14px;margin:10px 0;direction:rtl}\n  .art:hover{border-color:var(--orange)}\n  .art .ic{flex:0 0 38px;height:38px;border-radius:9px;background:var(--panel2);display:grid;place-items:center;color:var(--orange);font:700 11px ui-monospace,monospace;direction:ltr}\n  .art .tt{flex:1;min-width:0;overflow:hidden}\n  .art .tt b{display:block;font-size:14.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n  .art .tt span{font-size:12px;color:var(--muted)}\n  .art button{background:var(--orange);color:#0A1228;border:none;border-radius:9px;padding:9px 14px;font-weight:700;cursor:pointer;font-size:13.5px}\n  /* trace of switching */\n  .trace{direction:ltr;display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;margin-top:12px;font:12px ui-monospace,Consolas,monospace;color:var(--muted)}\n  .hop{opacity:0;transform:translateX(-6px);transition:all .35s;border-bottom:2px solid transparent;padding:2px 0}\n  .hop.on{opacity:1;transform:none}\n  .hop.x{color:var(--bad);border-color:#ff6b6b55;text-decoration:line-through}\n  .hop.ok{color:var(--orange);border-color:var(--orange)}\n  .arrow{opacity:.5}\n  .thinking{color:var(--muted);font-size:14px;direction:ltr;text-align:left}\n  .thinking span{display:inline-block;animation:blink 1.2s infinite}\n  .thinking span:nth-child(2){animation-delay:.2s}.thinking span:nth-child(3){animation-delay:.4s}\n  @keyframes blink{50%{opacity:.2}}\n  /* composer */\n  .composer{padding:8px 16px calc(14px + env(safe-area-inset-bottom));background:var(--bg);direction:ltr}\n  .box{max-width:780px;margin:0 auto;display:flex;flex-direction:column;gap:4px;background:var(--panel);border:1px solid var(--line);border-radius:22px;padding:10px 10px 8px;transition:border-color .2s}\n  .box:focus-within{border-color:#3a4f94}\n  .box.rec{border-color:var(--orange)}\n  textarea{width:100%;background:none;border:none;outline:none;color:var(--text);font:inherit;font-size:16.5px;resize:none;max-height:190px;min-height:30px;padding:6px 8px;line-height:1.65}\n  .tools{display:flex;align-items:center;gap:6px}\n  .tools .sp{flex:1}\n  .tb{height:38px;padding:0 12px;border-radius:10px;border:1px solid var(--line);background:none;color:var(--muted);font-size:13.5px;cursor:pointer;min-width:42px}\n  .tb.img{color:var(--orange);border-color:var(--orange)}\n  .tb:disabled{opacity:.35}\n  .mic{width:42px;height:42px;border-radius:12px;border:1px solid var(--line);background:var(--panel2);color:var(--text);cursor:pointer;display:grid;place-items:center;flex:0 0 42px}\n  .mic svg{width:20px;height:20px}\n  .mic .st{display:none}\n  .mic.rec{background:var(--orange);color:#0A1228;border-color:var(--orange);animation:pulse 1.1s ease-in-out infinite}\n  .mic.rec .mi{display:none} .mic.rec .st{display:block}\n  @keyframes pulse{0%,100%{box-shadow:0 0 0 0 #ff7a1a88}50%{box-shadow:0 0 0 9px #ff7a1a00}}\n  .send{width:42px;height:42px;border-radius:12px;border:none;background:var(--orange);color:#0A1228;cursor:pointer;display:grid;place-items:center;flex:0 0 42px}\n  .send svg{width:20px;height:20px}\n  .send:disabled{opacity:.35}\n  #recbar{display:none;align-items:center;gap:10px;padding:2px 8px 0;color:var(--orange);font-size:13px;font-variant-numeric:tabular-nums}\n  .box.rec #recbar{display:flex}\n  .rdot{width:9px;height:9px;border-radius:50%;background:var(--orange);animation:blink 1s infinite}\n  #rlang{margin-left:auto;color:var(--muted);font-size:12px}\n  .eq{display:flex;align-items:center;gap:3px;height:16px}\n  .eq b{width:3px;height:100%;background:var(--orange);border-radius:2px;animation:eq .9s ease-in-out infinite}\n  .eq b:nth-child(2){animation-delay:.15s}.eq b:nth-child(3){animation-delay:.3s}.eq b:nth-child(4){animation-delay:.45s}.eq b:nth-child(5){animation-delay:.6s}\n  @keyframes eq{0%,100%{transform:scaleY(.25)}50%{transform:scaleY(1)}}\n  .foot{max-width:780px;margin:7px auto 0;text-align:center;color:var(--muted);font-size:11.5px}\n\n  /* ---------- canvas (right) ---------- */\n  #canvas{display:none;width:46%;max-width:760px;flex:0 0 46%;background:var(--panel);border-left:1px solid var(--line);flex-direction:column;min-width:0;direction:rtl}\n  #canvas.on{display:flex}\n  .chead{display:flex;align-items:center;gap:8px;padding:10px 14px;border-bottom:1px solid var(--line)}\n  .chead .ct{flex:1;min-width:0;font-weight:700;font-size:14.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n  .chead button{background:var(--panel2);border:1px solid var(--line);border-radius:9px;padding:8px 12px;font-size:13px;cursor:pointer;white-space:nowrap}\n  .chead button.main{background:var(--orange);color:#0A1228;border-color:var(--orange);font-weight:700}\n  #cbody{flex:1;min-height:0;position:relative;background:#fff}\n  #cbody iframe{width:100%;height:100%;border:0;background:#fff;display:block}\n  #cbody pre{margin:0;height:100%;border:0;border-radius:0;background:#060c1f;color:var(--text);padding:16px}\n\n  /* projects */\n  #projs{display:flex;flex-direction:column;gap:2px;overflow:auto;max-height:34%;min-height:60px}\n  .prj{display:flex;align-items:center;gap:6px;padding:9px 8px;border-radius:8px;cursor:pointer;border-left:3px solid transparent;font-size:14px;direction:rtl}\n  .prj:hover{background:#ffffff0d}\n  .prj.on{background:#ff7a1a1f;border-left-color:var(--orange)}\n  .prj .pn{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;unicode-bidi:plaintext;text-align:start}\n  .prj .px{background:none;border:none;color:var(--muted);cursor:pointer;padding:4px 6px;font-size:14px}\n  .prj .px:hover{color:var(--text)}\n  .newp{background:var(--orange);color:#0A1228;border:none;border-radius:9px;padding:9px 12px;font-weight:700;cursor:pointer;font-size:14px;text-align:center}\n  .psh{display:flex;justify-content:space-between;align-items:center;gap:8px}\n  #psheet{position:fixed;inset:0;z-index:41;display:none;background:#0A1228cc}\n  #psheet.on{display:block}\n  #psheet .sb{position:absolute;left:0;right:0;bottom:0;max-height:82dvh;background:var(--panel);border-top:1px solid var(--line);border-radius:18px 18px 0 0;padding:16px 14px calc(18px + env(safe-area-inset-bottom));display:flex;flex-direction:column;gap:10px}\n  #psheet .sh{display:flex;justify-content:space-between;align-items:center}\n  #psheet .sh button.cl{background:var(--panel2);border:1px solid var(--line);border-radius:9px;padding:7px 12px;cursor:pointer}\n  #plist2{overflow:auto;display:flex;flex-direction:column;gap:2px;max-height:55dvh}\n  /* ---------- gate + sheet ---------- */\n  #gate{position:fixed;inset:0;background:#0A1228f2;display:none;align-items:center;justify-content:center;z-index:60;padding:20px}\n  #gate.on{display:flex}\n  .gbox{width:100%;max-width:380px;background:var(--panel);border:1px solid var(--line);border-radius:18px;padding:26px;display:flex;flex-direction:column;gap:12px;text-align:center;direction:rtl}\n  .gbox svg{width:58px;height:58px;margin:0 auto}\n  .gbox h3{margin:0;font-size:20px}\n  .gbox p{margin:0;color:var(--muted);font-size:13.5px;line-height:1.7}\n  .gbox input{background:var(--bg);border:1px solid var(--line);color:var(--text);border-radius:10px;padding:13px;font:inherit;font-size:16px;direction:ltr;text-align:left}\n  .gbox button{background:var(--orange);color:#0A1228;border:none;border-radius:10px;padding:13px;font-size:16px;font-weight:700;cursor:pointer}\n  #gerr{color:var(--bad);font-size:13px;min-height:18px}\n  #sheet{position:fixed;inset:0;z-index:40;display:none;background:#0A1228cc}\n  #sheet.on{display:block}\n  #sheet .sb{position:absolute;left:0;right:0;bottom:0;max-height:88dvh;background:var(--panel);border-top:1px solid var(--line);border-radius:18px 18px 0 0;padding:16px 14px calc(16px + env(safe-area-inset-bottom));display:flex;flex-direction:column;gap:12px;direction:ltr}\n  #sheet .sh{display:flex;justify-content:space-between;align-items:center}\n  #sheet .sh b{font-size:16px}\n  #sheet .sh button{background:var(--panel2);border:1px solid var(--line);border-radius:9px;padding:7px 12px;cursor:pointer}\n  #provs2{overflow:auto;display:flex;flex-direction:column;gap:8px;min-height:0;-webkit-overflow-scrolling:touch}\n  .tot{background:var(--bg);border:1px solid var(--line);border-radius:12px;padding:12px 14px;--gap:var(--bg)}\n  .tot .big{font-size:28px;font-weight:700;font-variant-numeric:tabular-nums;line-height:1.1}\n  .tot .big small{font-size:12.5px;color:var(--muted);font-weight:400;margin-left:8px}\n  .pv.big{background:var(--bg);border:1px solid var(--line);border-left:3px solid transparent;padding:11px 12px;border-radius:12px;--gap:var(--bg)}\n  .pv.big.live{border-left-color:var(--orange)} .pv.big.fail{border-left-color:var(--bad)}\n  .pv.big .row1{font-size:14.5px;align-items:center}\n  .pv.big .left{font-size:12.5px} .pv.big .left b{color:var(--text);font-size:15px}\n  .pv.big .sub{display:flex;justify-content:space-between;font-size:11.5px;color:var(--muted);margin-top:7px}\n  .big .bar,.tot .bar{height:10px;border-radius:3px;position:relative;margin-top:9px}\n  .big .bar>u,.tot .bar>u{border-radius:0}\n  .big .bar::after,.tot .bar::after{content:\"\";position:absolute;inset:0;background:repeating-linear-gradient(90deg,transparent 0,transparent calc(10% - 2px),var(--gap) calc(10% - 2px),var(--gap) 10%)}\n  .pv.low .bar>u{background:var(--orange)} .pv.crit .bar>u{background:var(--bad)}\n  @media(min-width:901px){#sheet .sb{left:50%;right:auto;bottom:auto;top:9vh;width:500px;transform:translateX(-50%);border:1px solid var(--line);border-radius:18px;max-height:82vh}}\n\n  @media(max-width:900px){\n    aside{display:none}\n    .ib{display:grid}\n    .strip{margin:0}\n    header{padding:0 10px}\n    .wrap{padding:0 14px}\n    .sugs{grid-template-columns:1fr}\n    .empty{margin-top:5vh} .empty h2{font-size:25px}\n    .composer{padding:6px 10px calc(10px + env(safe-area-inset-bottom))}\n    .foot{display:none}\n    #canvas.on{position:fixed;inset:0;width:100%;max-width:none;z-index:30}\n    .chead{padding-top:calc(10px + env(safe-area-inset-top))}\n  }\n  .qrow{direction:rtl;max-width:780px;margin:0 auto;display:flex;gap:6px;overflow-x:auto;padding:0 2px 8px;scrollbar-width:none}\n  .qrow::-webkit-scrollbar{display:none}\n  .chip{flex:0 0 auto;background:var(--panel2);border:1px solid var(--line);color:var(--text);border-radius:999px;padding:6px 12px;font-size:12.5px;cursor:pointer}\n  .chip.on{background:var(--orange);color:#141414;border-color:var(--orange);font-weight:700}\n  .qsep{flex:0 0 auto;width:1px;background:var(--line);margin:2px 2px}\n</style>\n</head>\n<body>\n<svg width=\"0\" height=\"0\" style=\"position:absolute\"><defs>\n  <symbol id=\"logo\" viewBox=\"0 0 64 64\">\n    <rect width=\"64\" height=\"64\" rx=\"15\" fill=\"#0F1B3D\"/>\n    <rect x=\"1.5\" y=\"1.5\" width=\"61\" height=\"61\" rx=\"13.5\" fill=\"none\" stroke=\"#22336a\" stroke-width=\"1.5\"/>\n    <path d=\"M23 15c-5 0-6 3-6 7v4c0 3-1.5 5-4.5 6 3 1 4.500 3 4.500 6v4c0 4 1 7 6 7\" fill=\"none\" stroke=\"#FF7A1A\" stroke-width=\"4.5\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/>\n    <path d=\"M41 15c5 0 6 3 6 7v4c0 3 1.500 5 4.500 6-3 1-4.500 3-4.500 6v4c0 4-1 7-6 7\" fill=\"none\" stroke=\"#FF7A1A\" stroke-width=\"4.5\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/>\n    <rect x=\"30.5\" y=\"22\" width=\"3.200\" height=\"20\" rx=\"1.200\" fill=\"#F5F6FA\"/>\n  </symbol>\n</defs></svg>\n\n<div id=\"gate\"><div class=\"gbox\">\n  <svg><use href=\"#logo\"/></svg>\n  <h3>Bala Code AI</h3>\n  <p>اكتب مفتاح الدخول مرة وحدة، وبينحفظ على جهازك</p>\n  <input id=\"gkey\" type=\"password\" placeholder=\"GATEWAY_KEY\" autocomplete=\"off\">\n  <div id=\"gerr\"></div>\n  <button id=\"gbtn\">دخول</button>\n</div></div>\n\n<aside>\n  <div class=\"brand\"><svg><use href=\"#logo\"/></svg><div><b>Bala Code AI</b><small>بلا كود</small></div></div>\n  <button class=\"newp\" id=\"newp\">+ مشروع جديد</button>\n  <div class=\"sect\">Projects</div>\n  <div id=\"projs\"></div>\n  <div class=\"sect psh\"><span>Models · live</span><span class=\"msw\"><button data-m=\"0\">Auto</button><button data-m=\"1\">Manual</button></span></div>\n  <div id=\"provs\"></div>\n  <div class=\"stor\" id=\"stor\" title=\"R2\"><div class=\"r\"><span>التخزين (فيديو وصور)</span><span id=\"stxt\" dir=\"ltr\">…</span></div><div class=\"tr\"><u id=\"sbar\"></u></div><div id=\"swarn\" style=\"margin-top:6px;color:#ef4444;display:none\"></div></div>\n  <div class=\"zero\"><span id=\"day\"></span><span>التكلفة <b>$0</b></span></div>\n</aside>\n\n<main>\n  <header>\n    <button class=\"ib\" id=\"pbtn\" title=\"Projects\"><svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\"><path d=\"M4 7h16M4 12h16M4 17h10\"/></svg></button>\n    <button class=\"strip\" id=\"strip\" type=\"button\">\n      <span class=\"l1\"><span id=\"now\">Auto</span><span id=\"nowLeft\"></span><svg class=\"chev\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2.4\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M6 9l6 6 6-6\"/></svg></span>\n      <span class=\"bar\"><u id=\"nowBar\" style=\"width:100%\"></u></span>\n    </button>\n    <button class=\"ib\" id=\"nbtn\" title=\"New project\"><svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\"><path d=\"M12 5v14M5 12h14\"/></svg></button>\n  </header>\n  <div id=\"chat\"><div class=\"wrap\" id=\"log\">\n    <div class=\"empty\" id=\"empty\">\n      <svg><use href=\"#logo\"/></svg>\n      <h2>Bala Code <span>AI</span></h2>\n      <p>ذكاء اصطناعي مجاني، وإذا وقف نموذج بيكمّل اللي بعده نفس المحادثة</p>\n      <div class=\"sugs\">\n        <button class=\"sug\">اكتبلي سيرة ذاتية بصيغة PDF لمهندس برمجيات</button>\n        <button class=\"sug\">Write a Python function that sorts a list of names</button>\n        <button class=\"sug\">ارسم: مدينة مستقبلية فوق الغيوم وقت الغروب</button>\n        <button class=\"sug\">اعملي فيديو: قطة بتلعب بكرة صوف بشمس العصر</button>\n      </div>\n    </div>\n  </div></div>\n  <div class=\"composer\">\n    <div class=\"qrow\" id=\"qrow\">\n      <button class=\"chip\" id=\"deep\" title=\"وضع عميق: أقوى نموذج يرد\">🧠 عميق</button>\n      <button class=\"chip\" id=\"srch\" title=\"بحث في الإنترنت قبل الرد\">🌐 بحث</button>\n      <button class=\"chip\" id=\"vchat\" title=\"محادثة صوتية رايح جاي\">🎙 صوتي</button>\n      <span class=\"qsep\"></span>\n      <button class=\"chip\" data-q=\"ترجم النص التالي إلى الإنجليزية مع الحفاظ على المعنى والأسلوب\">ترجم للإنجليزية</button>\n      <button class=\"chip\" data-q=\"ترجم النص التالي إلى العربية مع الحفاظ على المعنى والأسلوب\">ترجم للعربية</button>\n      <button class=\"chip\" data-q=\"لخّص النص التالي في نقاط واضحة ومختصرة\">لخّص</button>\n      <button class=\"chip\" data-q=\"صحّح النص التالي لغويًا وإملائيًا مع الحفاظ على أسلوبه، واعرض النص المصحح فقط\">صحّح</button>\n      <button class=\"chip\" data-q=\"حوّل النص التالي إلى إيميل رسمي مهذب جاهز للإرسال\">إيميل رسمي</button>\n      <button class=\"chip\" data-q=\"اشرح النص التالي ببساطة شديدة كأني مبتدئ تمامًا\">اشرح ببساطة</button>\n    </div>\n    <div class=\"box\" id=\"box\">\n      <div id=\"recbar\"><i class=\"rdot\"></i><span id=\"rtime\">0:00</span><span class=\"eq\"><b></b><b></b><b></b><b></b><b></b></span><span id=\"rlang\"></span></div>\n      <div id=\"attprev\" style=\"display:none;align-items:center;gap:8px;padding:4px 8px 0\"><img id=\"attimg\" style=\"width:52px;height:52px;object-fit:cover;border-radius:8px\"><span id=\"attname\" style=\"flex:1;min-width:0;font-size:12.5px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap\"></span><button id=\"attx\" style=\"background:none;border:1px solid var(--line);border-radius:8px;color:var(--muted);cursor:pointer;padding:4px 9px\">×</button></div>\n      <textarea id=\"q\" dir=\"auto\" rows=\"1\" placeholder=\"اسأل أي إشي…\"></textarea>\n      <div class=\"tools\">\n        <button class=\"tb\" id=\"mode\" title=\"Text / Image / Video\">نص</button>\n        <button class=\"tb\" id=\"attach\" title=\"إرفاق صورة\">📎</button>\n        <input type=\"file\" id=\"file\" accept=\"image/*,.pdf,.txt,.md,.csv,.json,.docx,.xlsx,.xls,.pptx,.html,.htm,.css,.js,.ts,.xml,.log\" style=\"display:none\">\n        <span class=\"sp\"></span>\n        <button class=\"tb\" id=\"lang\" title=\"لغة الصوت\">EN</button>\n        <button class=\"mic\" id=\"mic\" title=\"تسجيل صوت\"><svg class=\"mi\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><rect x=\"9\" y=\"3\" width=\"6\" height=\"11\" rx=\"3\"/><path d=\"M5 11a7 7 0 0 0 14 0M12 18v3\"/></svg><svg class=\"st\" viewBox=\"0 0 24 24\" fill=\"currentColor\"><rect x=\"6\" y=\"6\" width=\"12\" height=\"12\" rx=\"2\"/></svg></button>\n        <button class=\"send\" id=\"send\" title=\"Send\"><svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2.6\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M12 19V5M5 12l7-7 7 7\"/></svg></button>\n      </div>\n    </div>\n    <div class=\"foot\">Gemini · Groq · OpenRouter · NVIDIA · Cloudflare · Kilo · LTX</div>\n  </div>\n</main>\n\n<section id=\"canvas\">\n  <div class=\"chead\">\n    <div class=\"ct\" id=\"ctitle\"></div>\n    <button id=\"cpdf\" class=\"main\">PDF</button>\n    <button id=\"cdl\">تحميل</button>\n    <button id=\"ccopy\">نسخ</button>\n    <button id=\"cclose\">إغلاق</button>\n  </div>\n  <div id=\"cbody\"></div>\n</section>\n\n<div id=\"psheet\"><div class=\"sb\">\n  <div class=\"sh\"><b>المشاريع</b><button class=\"cl\" id=\"pclose\">إغلاق</button></div>\n  <button class=\"newp\" id=\"newp2\">+ مشروع جديد</button>\n  <div id=\"plist2\"></div>\n</div></div>\n\n<div id=\"sheet\"><div class=\"sb\">\n  <div class=\"sh\"><b>Models · live</b><span class=\"msw\"><button data-m=\"0\">Auto</button><button data-m=\"1\">Manual</button></span><button id=\"sclose\">إغلاق</button></div>\n  <div class=\"mhint\" id=\"mhint\"></div>\n  <div class=\"tot\" id=\"tot\"></div>\n  <div id=\"provs2\"></div>\n</div></div>\n\n<script>\nvar NAMES={\n  \"gemma\":[\"Gemma 4 31B\",\"Google\"],\n  \"groq\":[\"GPT-OSS 120B\",\"Groq\"],\n  \"gemini-lite\":[\"Gemini Flash-Lite\",\"Google\"],\n  \"gemini-flash\":[\"Gemini Flash\",\"Google\"],\n  \"or-coder\":[\"Nemotron Ultra\",\"OpenRouter\"],\n  \"or-gemma\":[\"Gemma 4 31B\",\"OpenRouter\"],\n  \"cf-gemma\":[\"Gemma 4 26B\",\"Cloudflare\"],\n  \"cf-coder\":[\"Qwen Coder 32B\",\"Cloudflare\"],\n  \"nvidia\":[\"Nemotron Lightning\",\"NVIDIA\"],\n  \"kilo\":[\"Kilo Auto\",\"Kilo\"],\n  \"gemini-4\":[\"Gemini 4 Hydrogen\",\"Google\"],\n  \"groq-qwen\":[\"Qwen3.8 27B\",\"Groq\"],\n  \"cf-kimi\":[\"Kimi K2.6\",\"Cloudflare\"],\n  \"cf-image\":[\"FLUX.1 schnell\",\"Cloudflare\"],\n  \"ltx-video\":[\"LTX-Video\",\"Lightricks\"],\n  \"gemini-tts\":[\"Gemini TTS\",\"Google\"]\n};\nfunction nm(id){return (NAMES[id]||[id,\"\"])[0]}\nfunction $(id){return document.getElementById(id)}\nvar MANUAL=false, MAN=null; try{ MANUAL=localStorage.getItem(\"bala_manual\")===\"1\"; MAN=localStorage.getItem(\"bala_model\")||null }catch(e){}\nvar shown=false, session=null, PROJ=[], imgMode=false, vidMode=false, busy=false, STAT={}, scanTimer=null;\nvar FENCE=String.fromCharCode(96,96,96), TICK=String.fromCharCode(96);\n\n/* ---------- key gate ---------- */\nvar KEY=\"\";\ntry{ KEY=localStorage.getItem(\"bala_key\")||\"\"; }catch(e){}\nfunction gate(msg){ $(\"gerr\").textContent=msg||\"\"; $(\"gate\").classList.add(\"on\"); setTimeout(function(){$(\"gkey\").focus()},50); }\nfunction unlock(){\n  var v=$(\"gkey\").value.trim(); if(!v){$(\"gerr\").textContent=\"اكتب المفتاح\";return}\n  KEY=v; try{localStorage.setItem(\"bala_key\",KEY)}catch(e){}\n  $(\"gate\").classList.remove(\"on\"); $(\"gkey\").value=\"\"; refresh(); loadProjects();\n}\n$(\"gbtn\").onclick=unlock;\n$(\"gkey\").addEventListener(\"keydown\",function(e){if(e.key===\"Enter\")unlock()});\nif(!KEY) gate();\n\n/* ---------- text helpers ---------- */\nfunction esc(s){return String(s).replace(/[&<>\"]/g,function(c){return {\"&\":\"&amp;\",\"<\":\"&lt;\",\">\":\"&gt;\",'\"':\"&quot;\"}[c]})}\nfunction fmt(n){return Number(n).toLocaleString(\"en-US\")}\n\n/* ---------- artifacts ---------- */\nvar ARTS=[];\nvar EXT={javascript:\"js\",js:\"js\",python:\"py\",py:\"py\",html:\"html\",css:\"css\",json:\"json\",sql:\"sql\",bash:\"sh\",sh:\"sh\",ts:\"ts\",typescript:\"ts\",java:\"java\",c:\"c\",cpp:\"cpp\",go:\"go\",php:\"php\",ruby:\"rb\",rust:\"rs\",markdown:\"md\",md:\"md\",xml:\"xml\",yaml:\"yml\",csv:\"csv\"};\nfunction addArt(lang,code){\n  var l=(lang||\"\").toLowerCase(), isDoc=(l===\"html\"||/^\\s*<!doctype html|^\\s*<html/i.test(code));\n  var ext=isDoc?\"html\":(EXT[l]||\"txt\"), title=\"\";\n  if(isDoc){var t=code.match(/<title[^>]*>([^<]{1,80})<\\/title>/i); title=t?t[1].trim():\"\"}\n  if(!title) title=isDoc?\"مستند\":(\"code.\"+ext);\n  ARTS.push({doc:isDoc,ext:ext,title:title,code:code});\n  return ARTS.length-1;\n}\nfunction artCard(i){\n  var a=ARTS[i];\n  return '<div class=\"art\"><div class=\"ic\">'+(a.doc?\"PDF\":a.ext.toUpperCase())+'</div><div class=\"tt\"><b>'+esc(a.title)+'</b><span>'+(a.doc?\"مستند جاهز للعرض والتحميل\":\"ملف كود\")+'</span></div><button data-art=\"'+i+'\">فتح</button></div>';\n}\nvar curArt=-1;\nfunction openArt(i){\n  var a=ARTS[i]; if(!a)return; curArt=i;\n  $(\"ctitle\").textContent=a.title+(a.doc?\"\":\"\");\n  var b=$(\"cbody\"); b.innerHTML=\"\";\n  if(a.doc){\n    var f=document.createElement(\"iframe\"); f.id=\"cframe\"; f.setAttribute(\"sandbox\",\"allow-same-origin allow-modals\"); f.srcdoc=a.code; b.appendChild(f);\n    $(\"cpdf\").style.display=\"\";\n  }else{\n    var p=document.createElement(\"pre\"); var c=document.createElement(\"code\"); c.textContent=a.code; p.appendChild(c); b.appendChild(p);\n    $(\"cpdf\").style.display=\"none\";\n  }\n  $(\"cdl\").textContent=a.doc?\"تحميل HTML\":\"تحميل\";\n  $(\"canvas\").classList.add(\"on\");\n}\nfunction closeArt(){ $(\"canvas\").classList.remove(\"on\"); $(\"cbody\").innerHTML=\"\"; curArt=-1; }\nfunction download(name,text,type){\n  var blob=new Blob([text],{type:type||\"text/plain\"}), u=URL.createObjectURL(blob), a=document.createElement(\"a\");\n  a.href=u; a.download=name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(function(){URL.revokeObjectURL(u)},4000);\n}\nfunction slug(s){return (s||\"file\").replace(/[^\\w\\u0600-\\u06FF]+/g,\"-\").replace(/^-|-$/g,\"\").slice(0,40)||\"file\"}\n$(\"cclose\").onclick=closeArt;\n$(\"cdl\").onclick=function(){var a=ARTS[curArt]; if(a) download(slug(a.title)+\".\"+a.ext,a.code,a.doc?\"text/html\":\"text/plain\")};\n$(\"ccopy\").onclick=function(){var a=ARTS[curArt]; if(!a)return; var b=this; try{navigator.clipboard.writeText(a.code).then(function(){b.textContent=\"تم\";setTimeout(function(){b.textContent=\"نسخ\"},1200)})}catch(e){}};\n$(\"cpdf\").onclick=function(){var f=$(\"cframe\"); if(f&&f.contentWindow){try{f.contentWindow.focus();f.contentWindow.print()}catch(e){}}};\n\n/* ---------- markdown-lite ---------- */\nfunction inline(s){\n  s=esc(s);\n  s=s.replace(new RegExp(TICK+\"([^\"+TICK+\"\\\\n]+)\"+TICK,\"g\"),\"<code>$1</code>\");\n  s=s.replace(/\\*\\*([^*\\n]+)\\*\\*/g,\"<b>$1</b>\");\n  s=s.replace(/\\[([^\\]\\n]+)\\]\\((https?:\\/\\/[^)\\s]+)\\)/g,'<a href=\"$2\" target=\"_blank\" rel=\"noopener\">$1</a>');\n  return s;\n}\nfunction block(t){\n  var lines=t.split(\"\\n\"), out=\"\", list=null, para=[];\n  function flushP(){ if(para.length){ out+='<p dir=\"auto\">'+para.join(\"<br>\")+\"</p>\"; para=[] } }\n  function flushL(){ if(list){ out+=\"</\"+list+\">\"; list=null } }\n  lines.forEach(function(ln){\n    var m;\n    if(!ln.trim()){ flushP(); flushL(); return }\n    if((m=ln.match(/^\\s{0,3}(#{1,4})\\s+(.*)$/))){ flushP(); flushL(); var lv=Math.min(4,Math.max(2,m[1].length+1)); out+=\"<h\"+lv+' dir=\"auto\">'+inline(m[2])+\"</h\"+lv+\">\"; return }\n    if(/^\\s*([-*_])\\1{2,}\\s*$/.test(ln)){ flushP(); flushL(); out+=\"<hr>\"; return }\n    if((m=ln.match(/^\\s*[-*•]\\s+(.*)$/))){ flushP(); if(list!==\"ul\"){flushL(); out+='<ul dir=\"auto\">'; list=\"ul\"} out+='<li dir=\"auto\">'+inline(m[1])+\"</li>\"; return }\n    if((m=ln.match(/^\\s*(\\d+)[.)]\\s+(.*)$/))){ flushP(); if(list!==\"ol\"){flushL(); out+='<ol dir=\"auto\">'; list=\"ol\"} out+='<li dir=\"auto\" value=\"'+m[1]+'\">'+inline(m[2])+\"</li>\"; return }\n    flushL(); para.push(inline(ln));\n  });\n  flushP(); flushL(); return out;\n}\nfunction render(t){\n  var parts=t.split(FENCE), out=\"\";\n  for(var i=0;i<parts.length;i++){\n    if(i%2){\n      var m=parts[i].match(/^([a-zA-Z0-9+#-]*)\\n/), lang=m?m[1]:\"\", code=parts[i].replace(/^[a-zA-Z0-9+#-]*\\n/,\"\").replace(/\\n$/,\"\");\n      var isDoc=(lang.toLowerCase()===\"html\"&&code.length>150)||/^\\s*<!doctype html/i.test(code);\n      if(isDoc||code.split(\"\\n\").length>=14){ out+=artCard(addArt(lang,code)) }\n      else out+='<pre><button class=\"cp\">نسخ</button><code>'+esc(code)+'</code></pre>';\n    }else out+=block(parts[i]);\n  }\n  return out;\n}\nvar AUTO=-1;\nfunction autoOpen(html){ var m=html.match(/data-art=\"(\\d+)\"/); if(m) openArt(parseInt(m[1],10)); }\n\n/* ---------- chat plumbing ---------- */\nfunction add(cls,html){\n  var e=$(\"empty\"); if(e) e.remove();\n  var m=document.createElement(\"div\"); m.className=\"msg \"+cls;\n  m.innerHTML='<div class=\"body\"'+(cls===\"me\"?' dir=\"auto\"':'')+'>'+html+'</div>';\n  $(\"log\").appendChild(m); $(\"chat\").scrollTop=$(\"chat\").scrollHeight; return m;\n}\nvar CPY='<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><rect x=\"9\" y=\"9\" width=\"11\" height=\"11\" rx=\"2\"/><path d=\"M5 15V6a2 2 0 0 1 2-2h9\"/></svg>';\nfunction finishAI(m,raw){\n  var a=document.createElement(\"div\"); a.className=\"acts\"; a.innerHTML='<button type=\"button\">'+CPY+'<span>نسخ</span></button>';\n  a.firstChild.onclick=function(){ try{navigator.clipboard.writeText(raw)}catch(e){} var s=this.querySelector(\"span\"); s.textContent=\"تم\"; setTimeout(function(){s.textContent=\"نسخ\"},1400) };\n  m.querySelector(\".body\").appendChild(a);\n}\nfunction reveal(b){ var k=b.children; for(var i=0;i<k.length;i++){ k[i].classList.add(\"rv\"); k[i].style.animationDelay=Math.min(i*110,1300)+\"ms\" } }\n$(\"log\").addEventListener(\"click\",function(e){\n  var t=e.target;\n  if(t.getAttribute&&t.getAttribute(\"data-art\")!==null){ openArt(parseInt(t.getAttribute(\"data-art\"),10)); return }\n  if(t.classList&&t.classList.contains(\"cp\")){ var c=t.parentNode.querySelector(\"code\").textContent; try{navigator.clipboard.writeText(c)}catch(x){} t.textContent=\"تم\"; setTimeout(function(){t.textContent=\"نسخ\"},1200) }\n});\n\n/* ---------- providers panel (desktop list + phone sheet) ---------- */\nfunction pctOf(p){ var left=Math.max(0,p.dailyLimit-p.usedToday); return {left:left,pct:(p.hasKey&&p.dailyLimit)?Math.max(0,Math.min(100,left/p.dailyLimit*100)):0} }\nfunction rowHTML(p,big){\n  var x=pctOf(p), prov=(NAMES[p.id]||[\"\",\"\"])[1];\n  var h='<div class=\"row1\"><span class=\"nm\">'+nm(p.id)+'<i>'+prov+'</i></span><span class=\"left\">'+(p.hasKey?(big?'<b>'+fmt(x.left)+'</b> / '+fmt(p.dailyLimit)+' left':fmt(x.left)+' left'):\"no key\")+'</span></div><div class=\"bar\"><u style=\"width:'+x.pct+'%\"></u></div>';\n  if(big){ var s=!p.hasKey?\"no key\":(p.coolingDownSeconds>0?\"resting \"+Math.ceil(p.coolingDownSeconds)+\"s\":\"ready\"); h+='<div class=\"sub\"><span>'+s+'</span><span>'+(p.hasKey?Math.round(x.pct)+\"% left\":\"\")+'</span></div>' }\n  return h;\n}\nfunction drawProvs(s){\n  var tl=0, tm=0;\n  [\"provs\",\"provs2\"].forEach(function(box){\n    var big=(box===\"provs2\"), c=$(box); c.innerHTML=\"\";\n    s.providers.forEach(function(p){\n      var st=!p.hasKey?\"nokey\":(p.coolingDownSeconds>0?\"rest\":\"ready\"), x=pctOf(p);\n      var lv=p.hasKey?(x.pct<8?\" crit\":(x.pct<25?\" low\":\"\")):\"\";\n      var d=document.createElement(\"div\"); d.className=\"pv \"+st+lv+(big?\" big\":\"\")+(MANUAL&&p.hasKey?\" pick\":\"\")+(MANUAL&&p.id===MAN?\" sel\":\"\"); d.dataset.id=p.id; d.innerHTML=rowHTML(p,big); c.appendChild(d);\n      if(big&&p.hasKey){ tl+=x.left; tm+=p.dailyLimit }\n    });\n    var il=s.imagesLimit||100, ileft=Math.max(0,il-(s.imagesToday||0)), ip=ileft/il*100;\n    var d=document.createElement(\"div\"); d.className=\"pv ready\"+(ip<8?\" crit\":(ip<25?\" low\":\"\"))+(big?\" big\":\"\"); d.dataset.id=\"cf-image\";\n    d.innerHTML='<div class=\"row1\"><span class=\"nm\">FLUX.1 schnell<i>Cloudflare · images</i></span><span class=\"left\">'+(big?'<b>'+ileft+'</b> / '+il+' left':ileft+' left')+'</span></div><div class=\"bar\"><u style=\"width:'+ip+'%\"></u></div>'+(big?'<div class=\"sub\"><span>images · shared Cloudflare quota</span><span>'+Math.round(ip)+'% left</span></div>':'');\n    c.appendChild(d);\n    if(s.video&&s.video.hasKey){ var v=s.video, vl=Math.max(0,v.dailyLimit-v.usedToday); var e2=document.createElement(\"div\"); e2.className=\"pv \"+(v.hasKey?\"ready\":\"nokey\")+(big?\" big\":\"\"); e2.dataset.id=\"ltx-video\";\n      e2.innerHTML='<div class=\"row1\"><span class=\"nm\">LTX-Video<i>Lightricks · video</i></span><span class=\"left\">'+(!v.hasKey?\"no key\":(big?'<b>'+vl+'</b> / '+v.dailyLimit+' left':vl+' left'))+'</span></div><div class=\"bar\"><u style=\"width:'+(v.hasKey?vl/v.dailyLimit*100:0)+'%\"></u></div>';\n      c.appendChild(e2); }\n    if(s.voice&&s.voice.hasKey){ var vo=s.voice, vol=Math.max(0,vo.dailyLimit-vo.usedToday); var e3=document.createElement(\"div\"); e3.className=\"pv ready\"+(big?\" big\":\"\"); e3.dataset.id=\"gemini-tts\";\n      e3.innerHTML='<div class=\"row1\"><span class=\"nm\">Gemini TTS<i>Google · voice</i></span><span class=\"left\">'+(big?'<b>'+vol+'</b> / '+vo.dailyLimit+' left':vol+' left')+'</span></div><div class=\"bar\"><u style=\"width:'+(vol/vo.dailyLimit*100)+'%\"></u></div>';\n      c.appendChild(e3); }\n  });\n  $(\"tot\").innerHTML='<div class=\"big\">'+fmt(tl)+'<small>of '+fmt(tm)+' requests left today</small></div><div class=\"bar\"><u style=\"width:'+(tm?tl/tm*100:0)+'%\"></u></div>';\n  $(\"day\").textContent=s.day||\"\";\n  drawSw();\n  if(!shown){\n    var mp=MANUAL&&MAN&&s.providers.filter(function(p){return p.id===MAN})[0];\n    if(mp){ var mx=pctOf(mp); setNow(\"Manual · <b>\"+nm(MAN)+\"</b>\",fmt(mx.left)+\" left\",mx.pct) }\n    else { var rd=s.providers.filter(function(p){return p.hasKey&&!(p.coolingDownSeconds>0)}).length; setNow(\"Auto · <b>\"+rd+\"</b> models ready\",fmt(tl)+\" left\",tm?tl/tm*100:0) }\n  }\n}\nfunction rows(id){return document.querySelectorAll('.pv[data-id=\"'+id+'\"]')}\nfunction flash(id,cls){rows(id).forEach(function(r){r.classList.add(cls); setTimeout(function(){r.classList.remove(cls)},cls===\"live\"?3000:1500)})}\nfunction scanStart(){\n  scanStop();\n  var ids=(STAT.providers||[]).filter(function(p){return p.hasKey&&!(p.coolingDownSeconds>0)}).map(function(p){return p.id}), i=0;\n  if(!ids.length) return;\n  scanTimer=setInterval(function(){\n    document.querySelectorAll(\".pv.scan\").forEach(function(r){r.classList.remove(\"scan\")});\n    rows(ids[i%ids.length]).forEach(function(r){r.classList.add(\"scan\")}); i++;\n  },420);\n}\nfunction scanStop(){ if(scanTimer){clearInterval(scanTimer);scanTimer=null} document.querySelectorAll(\".pv.scan\").forEach(function(r){r.classList.remove(\"scan\")}) }\nfunction setNow(html,leftTxt,pct){\n  $(\"now\").innerHTML=html; $(\"nowLeft\").textContent=leftTxt||\"\";\n  if(typeof pct===\"number\") $(\"nowBar\").style.width=pct+\"%\";\n}\nfunction nowFor(id){\n  shown=true;\n  var p=(STAT.providers||[]).filter(function(x){return x.id===id})[0];\n  if(!p){ if(id===\"cf-image\"){ var il2=STAT.imagesLimit||100, l2=Math.max(0,il2-(STAT.imagesToday||0)); setNow(\"<b>\"+nm(id)+\"</b>\",l2+\" left\",l2/il2*100) } if(id===\"ltx-video\"&&STAT.video) setNow(\"<b>\"+nm(id)+\"</b>\",(STAT.video.dailyLimit-STAT.video.usedToday)+\" left\",100); return }\n  var x=pctOf(p);\n  setNow(\"<b>\"+nm(id)+\"</b>\",fmt(x.left)+\" left\",x.pct);\n}\nfunction trace(m,tried,winner){\n  var t=document.createElement(\"div\"); t.className=\"trace\"; m.querySelector(\".body\").appendChild(t);\n  var hops=[];\n  (tried||[]).forEach(function(x){ if(x.skipped===\"no key\")return; hops.push({id:x.id,ok:false,why:x.error||x.skipped}); });\n  hops.push({id:winner,ok:true});\n  hops.forEach(function(h,i){\n    setTimeout(function(){\n      if(i){var a=document.createElement(\"span\");a.className=\"arrow\";a.textContent=\"→\";t.appendChild(a)}\n      var s=document.createElement(\"span\"); s.className=\"hop \"+(h.ok?\"ok\":\"x\");\n      s.textContent=nm(h.id)+(h.ok?\" ✓\":\" (\"+h.why+\")\"); t.appendChild(s);\n      requestAnimationFrame(function(){s.classList.add(\"on\")});\n      flash(h.id,h.ok?\"live\":\"fail\");\n      if(h.ok) nowFor(h.id); else setNow(\"switching… <b>\"+nm(h.id)+\"</b> \"+h.why,\"\",0);\n      $(\"chat\").scrollTop=$(\"chat\").scrollHeight;\n    },i*650);\n  });\n  return hops.length*650;\n}\nasync function call(path,body,method){\n  var r=await fetch(path,{method:method||\"POST\",headers:{\"Content-Type\":\"application/json\",\"Authorization\":\"Bearer \"+KEY},body:body?JSON.stringify(body):undefined});\n  if(r.status===401){ KEY=\"\"; try{localStorage.removeItem(\"bala_key\")}catch(e){} gate(\"المفتاح غير صحيح\"); throw new Error(\"auth\"); }\n  return r.json();\n}\nasync function refresh(){\n  if(!KEY)return;\n  try{ var s=await call(\"/status\",null,\"GET\"); if(!s.providers)return; STAT=s; drawProvs(s); }catch(e){}\n}\n\n/* ---------- auto / manual model choice ---------- */\nfunction drawSw(){\n  document.querySelectorAll(\".msw button\").forEach(function(b){ b.classList.toggle(\"on\",(b.dataset.m===\"1\")===MANUAL) });\n  var h=$(\"mhint\"); if(h) h.textContent=MANUAL?\"اضغط على أي نموذج عشان يرد هو بس\":\"تلقائي: إذا وقف نموذج، اللي بعده بيكمّل لحاله\";\n}\nfunction saveMan(){ try{ localStorage.setItem(\"bala_manual\",MANUAL?\"1\":\"0\"); if(MAN) localStorage.setItem(\"bala_model\",MAN) }catch(e){} }\nfunction setManual(on){\n  MANUAL=on;\n  if(on&&!MAN){ var f=(STAT.providers||[]).filter(function(p){return p.hasKey&&!(p.coolingDownSeconds>0)})[0]; MAN=f?f.id:null }\n  saveMan(); shown=false; if(STAT.providers) drawProvs(STAT); else drawSw();\n}\ndocument.querySelectorAll(\".msw button\").forEach(function(b){ b.onclick=function(e){ e.stopPropagation(); setManual(b.dataset.m===\"1\") } });\nfunction pickRow(e){\n  if(!MANUAL) return; var r=e.target.closest(\".pv\"); if(!r) return;\n  var p=(STAT.providers||[]).filter(function(x){return x.id===r.dataset.id})[0]; if(!p||!p.hasKey) return;\n  MAN=p.id; saveMan(); shown=false; drawProvs(STAT);\n}\n$(\"provs\").addEventListener(\"click\",pickRow); $(\"provs2\").addEventListener(\"click\",pickRow);\ndrawSw();\n\n/* ---------- sending ---------- */\nvar SYS=\"You are Bala Code AI, a helpful assistant. Never assume the user's city or country: in CVs, letters and documents use neutral placeholders for address and phone unless the user gives them. Reply in the user's language (Jordanian-friendly Arabic when they write Arabic). You cannot create files, links or downloads yourself, so never write fake download links or URLs. If the user asks for a PDF, document, report, CV, letter or any file, write the whole document as ONE complete self-contained HTML page (inline CSS only, A4-friendly, clean professional layout, dir=rtl with a font stack like Tahoma, Arial when the content is Arabic) inside a single html code fence, no external resources, no links. The app shows it in a viewer with a PDF download button. After the code fence write one short sentence only. For code files, put the full code in one code fence. IMPORTANT: this app CAN create images (FLUX). When the user wants any picture, image, drawing, logo or illustration, reply with ONLY this line and nothing else: [[IMAGE: a detailed English prompt describing the image, with no text or letters in it]]. If the image must contain words (a logo name, a poster title, a slogan), add on the next line [[TEXT: the exact words, in the user's language]] and optionally [[SUB: a short second line]]; never put those words inside the IMAGE prompt. Never say you cannot make images and never suggest ASCII art or other tools. This app CAN ALSO create short videos (LTX-Video, about 5 seconds). When the user wants a video, clip or animation (or asks where the video is), reply with ONLY this line and nothing else: [[VIDEO: a detailed English prompt describing one 5-second scene: subject, action, camera, lighting, style]]. Never say you cannot make videos, and never answer a video request with only a script or storyboard.\";\nfunction isImage(q){return imgMode||/^(ارسم|ارسملي|صمم|draw|generate an image|image:)/i.test(q.trim())||/(صورة|صوره|ارسم|رسمة|شعار|لوجو|image|picture|logo|illustration)/i.test(q)&&/(انشئ|أنشئ|اعمل|سوي|ولد|صمم|اريد|أريد|اطلب|create|generate|make|draw|give me)/i.test(q)&&!/pdf|مستند|سيرة/i.test(q)}\nfunction docIntent(q){return /(pdf|بدف|بي دي اف|ملف|مستند|تقرير|document|report|cv|سيرة)/i.test(q)&&/(اعمل|انشئ|أنشئ|اكتب|حول|جهز|محتاج|اريد|أريد|ابغى|ابي|give|create|make|write|need|want)/i.test(q)}\nfunction videoIntent(q){return !!(STAT.video&&STAT.video.hasKey)&&(vidMode||/(فيديو|فديو|video|clip|كليب)/i.test(q)&&/(اعمل|اعملي|انشئ|أنشئ|ولد|ولّد|سوي|سويلي|سوّي|طلع|طلّع|طلعلي|اريد|أريد|بدي|ابغى|أبغى|ابي|أبي|عايز|حابب|محتاج|ممكن|حول|حوّل|create|generate|make|animate|want|need)/i.test(q))}\nfunction localImagesDoc(){\n  var imgs=[].slice.call(document.querySelectorAll(\"img.gen\")); if(!imgs.length)return null;\n  var body=imgs.map(function(i,n){return '<div style=\"page-break-inside:avoid;margin:0 0 18px\"><img src=\"'+i.src+'\" style=\"width:100%;border-radius:8px\"><div style=\"color:#667;font-size:12px;margin-top:4px\">#'+(n+1)+'</div></div>'}).join(\"\");\n  return '<!doctype html><html dir=\"rtl\"><head><meta charset=\"utf-8\"><title>الصور التي أنشأتها</title><style>body{font-family:Tahoma,Arial;padding:28px;max-width:800px;margin:auto}h1{color:#0F1B3D}</style></head><body><h1>الصور التي أنشأتها</h1>'+body+'</body></html>';\n}\nfunction isAr(t){ return /[؀-ۿ]/.test(t||\"\") }\nfunction fitFont(cx,txt,weight,maxW,start,min){ var sz=start; for(;sz>min;sz-=2){ cx.font=weight+\" \"+sz+\"px Cairo, Tahoma, Arial, sans-serif\"; if(cx.measureText(txt).width<=maxW) break } return sz }\nasync function textOnImage(src,title,sub){\n  try{ await Promise.all([document.fonts.load(\"800 60px Cairo\",\"عربي\"),document.fonts.load(\"600 30px Cairo\",\"عربي\")]) }catch(e){}\n  var im=new Image(); im.src=src; await new Promise(function(r,j){ im.onload=r; im.onerror=j });\n  var W=im.naturalWidth, H=im.naturalHeight, cv=document.createElement(\"canvas\"), cx=cv.getContext(\"2d\"); cv.width=W; cv.height=H;\n  cx.drawImage(im,0,0,W,H);\n  var g=cx.createLinearGradient(0,H*0.58,0,H); g.addColorStop(0,\"rgba(10,18,40,0)\"); g.addColorStop(0.55,\"rgba(10,18,40,.72)\"); g.addColorStop(1,\"rgba(10,18,40,.9)\");\n  cx.fillStyle=g; cx.fillRect(0,H*0.58,W,H*0.42);\n  cx.textAlign=\"center\"; cx.textBaseline=\"middle\";\n  var ty=sub?H*0.83:H*0.87;\n  cx.direction=isAr(title)?\"rtl\":\"ltr\"; fitFont(cx,title,\"800\",W*0.88,Math.round(W/11),18);\n  cx.shadowColor=\"rgba(0,0,0,.45)\"; cx.shadowBlur=W/90; cx.fillStyle=\"#F5F6FA\"; cx.fillText(title,W/2,ty);\n  if(sub){ cx.direction=isAr(sub)?\"rtl\":\"ltr\"; fitFont(cx,sub,\"600\",W*0.84,Math.round(W/24),14); cx.fillStyle=\"#FF7A1A\"; cx.fillText(sub,W/2,H*0.92) }\n  return cv.toDataURL(\"image/jpeg\",0.92);\n}\nasync function makeImage(m,b,prompt,opt){\n  opt=opt||{};\n  setNow(\"generating with <b>FLUX.1 schnell</b>…\",\"\"); flash(\"cf-image\",\"live\");\n  var p2=opt.text?prompt+\". Absolutely no text, no letters, no words, no logos with writing, no watermark; leave calm empty space in the lower third.\":prompt;\n  var r=await call(\"/v1/images/generations\",{prompt:p2});\n  if(r.data){\n    var src=\"data:image/jpeg;base64,\"+r.data[0].b64_json;\n    if(opt.text){ try{ src=await textOnImage(src,opt.text,opt.sub) }catch(e){} }\n    var b64=src.split(\",\")[1];\n    b.innerHTML='<img class=\"gen\" alt=\"\"><a class=\"vdl\" download=\"bala-code-image.jpg\">تحميل الصورة</a>'; b.querySelector(\"img\").src=src; b.querySelector(\"a\").href=src;\n    try{\n      if(session){\n        var sess=session, mid=opt.mid;\n        if(!mid){ var lr=await call(\"/v1/projects/\"+sess+\"/log\",{user:opt.user||prompt,assistant:\"[[IMAGE: \"+prompt+(opt.text?\" | text: \"+opt.text:\"\")+\"]]\",provider:\"cf-image\"}); mid=lr&&lr.mid }\n        if(mid){ var ok=false; try{ ok=await upMedia(sess,mid,\"image\",await (await fetch(src)).blob()) }catch(e){} if(!ok) await call(\"/v1/projects/\"+sess+\"/blob\",{mid:mid,data:b64}) }\n      }\n    }catch(e){}\n    return trace(m,[],\"cf-image\");\n  }\n  b.textContent=r.error||JSON.stringify(r); return 0;\n}\nasync function upMedia(sess,mid,kind,blob){\n  var r=await fetch(\"/v1/projects/\"+sess+\"/media?mid=\"+mid+\"&type=\"+kind,{method:\"POST\",headers:{\"Content-Type\":blob.type||(kind===\"video\"?\"video/mp4\":\"image/jpeg\"),\"Authorization\":\"Bearer \"+KEY},body:blob});\n  if(r.ok) loadStorage();\n  return r.ok;\n}\nasync function mediaURL(key){\n  try{ var r=await fetch(\"/v1/media/\"+key,{headers:{\"Authorization\":\"Bearer \"+KEY}}); if(!r.ok) return null; return URL.createObjectURL(await r.blob()) }catch(e){ return null }\n}\nasync function vidSaved(u,url,prompt){\n  if(!session) return;\n  var sess=session, local=/^(data|blob):/.test(url);\n  var t=local?\"[[VIDEOFILE: \"+prompt+\"]]\":\"[[VIDEO: \"+url+\" |  | \"+prompt+\"]]\";\n  try{\n    var r=await call(\"/v1/projects/\"+sess+\"/log\",{user:u,assistant:t,provider:\"ltx-video\"});\n    if(local&&r&&r.mid){ var bl=await (await fetch(url)).blob(); await upMedia(sess,r.mid,\"video\",bl) }\n  }catch(e){}\n}\nfunction videoHTML(url,cover){ return '<video class=\"gen\" controls playsinline autoplay muted loop preload=\"auto\"'+(cover?' poster=\"'+esc(cover)+'\"':'')+' src=\"'+esc(url)+'\"></video>' }\nfunction sleep(ms){ return new Promise(function(r){setTimeout(r,ms)}) }\nfunction pcmWav(b64,mime){\n  var bin=atob(b64), n=bin.length, u8;\n  if(/wav|mpeg|mp3|ogg/i.test(mime||\"\")){ u8=new Uint8Array(n); for(var k=0;k<n;k++)u8[k]=bin.charCodeAt(k); return URL.createObjectURL(new Blob([u8],{type:mime})) }\n  var rate=+(((mime||\"\").match(/rate=(\\d+)/)||[0,24000])[1]), buf=new ArrayBuffer(44+n), v=new DataView(buf);\n  function w(o,t){for(var q=0;q<t.length;q++)v.setUint8(o+q,t.charCodeAt(q))}\n  w(0,\"RIFF\"); v.setUint32(4,36+n,true); w(8,\"WAVE\"); w(12,\"fmt \"); v.setUint32(16,16,true); v.setUint16(20,1,true); v.setUint16(22,1,true);\n  v.setUint32(24,rate,true); v.setUint32(28,rate*2,true); v.setUint16(32,2,true); v.setUint16(34,16,true); w(36,\"data\"); v.setUint32(40,n,true);\n  u8=new Uint8Array(buf,44); for(var k2=0;k2<n;k2++)u8[k2]=bin.charCodeAt(k2);\n  return URL.createObjectURL(new Blob([buf],{type:\"audio/wav\"}));\n}\nasync function voiceFor(prompt,user){\n  if(!(STAT.voice&&STAT.voice.hasKey&&STAT.voice.usedToday<STAT.voice.dailyLimit)) return null;\n  var r=await call(\"/v1/chat/completions\",{messages:[{role:\"system\",content:\"Write ONE short voice-over sentence (maximum 12 words, it must fit 5 seconds) for a short video. Use the same language and dialect as the user's request (Jordanian-friendly Arabic if they wrote Arabic). No quotes, no emojis, no hashtags. Output only the sentence.\"},{role:\"user\",content:\"User request: \"+user+\"\\nScene: \"+prompt}]});\n  var line=(r.choices&&r.choices[0].message.content||\"\").trim().replace(/^[\"'«]+|[\"'»]+$/g,\"\");\n  if(!line) return null;\n  var a=await call(\"/v1/tts\",{text:line});\n  if(!a.data) return null;\n  return {url:pcmWav(a.data,a.mime),text:line};\n}\nfunction mergeAV(vurl,aurl){\n  return new Promise(function(done){\n    try{\n      var v=document.createElement(\"video\"); v.src=vurl; v.muted=true; v.playsInline=true;\n      var au=new Audio(aurl), cv=document.createElement(\"canvas\"), cx=cv.getContext(\"2d\"), fin=false, rec, chunks=[], ac;\n      var guard=setTimeout(function(){ finish(null) },25000);\n      function finish(u){ if(fin) return; fin=true; clearTimeout(guard); try{v.pause();au.pause();if(ac)ac.close()}catch(e){} done(u) }\n      Promise.all([new Promise(function(r){v.onloadedmetadata=r}),new Promise(function(r){au.onloadedmetadata=r})]).then(function(){\n        cv.width=v.videoWidth||704; cv.height=v.videoHeight||512;\n        ac=new (window.AudioContext||window.webkitAudioContext)(); ac.resume();\n        var dest=ac.createMediaStreamDestination(); ac.createMediaElementSource(au).connect(dest);\n        var st=new MediaStream(cv.captureStream(30).getVideoTracks().concat(dest.stream.getAudioTracks()));\n        var mt=[\"video/webm;codecs=vp9,opus\",\"video/webm;codecs=vp8,opus\",\"video/webm\"].filter(function(t){return window.MediaRecorder&&MediaRecorder.isTypeSupported(t)})[0];\n        rec=new MediaRecorder(st,mt?{mimeType:mt,videoBitsPerSecond:4000000}:undefined);\n        rec.ondataavailable=function(e){ if(e.data&&e.data.size) chunks.push(e.data) };\n        rec.onstop=function(){ finish(chunks.length?URL.createObjectURL(new Blob(chunks,{type:\"video/webm\"})):null) };\n        var len=Math.min(12,Math.max(v.duration||5,au.duration||0)+0.3); v.loop=(au.duration||0)>(v.duration||5);\n        (function draw(){ if(fin) return; try{cx.drawImage(v,0,0,cv.width,cv.height)}catch(e){} requestAnimationFrame(draw) })();\n        rec.start(); v.play(); au.play();\n        setTimeout(function(){ try{rec.stop()}catch(e){finish(null)} },len*1000);\n      }).catch(function(){ finish(null) });\n    }catch(e){ done(null) }\n  });\n}\nasync function grab(url){ try{ var f=await fetch(url); if(!f.ok) return null; return URL.createObjectURL(await f.blob()) }catch(e){ return null } }\nasync function showVideo(m,b,url,prompt,user,voP){\n  var local=await grab(url)||url, vo=null, final=local, voiced=false;\n  try{ vo=await voP }catch(e){}\n  if(vo&&/^blob:/.test(local)){\n    b.innerHTML='<div class=\"vwait\">بضيف التعليق الصوتي…</div>'; setNow(\"adding voice-over with <b>Gemini TTS</b>…\",\"\"); flash(\"gemini-tts\",\"live\");\n    var mu=await mergeAV(local,vo.url); if(mu){ final=mu; voiced=true }\n  }\n  b.innerHTML=(voiced?'<video class=\"gen\" controls playsinline autoplay src=\"'+final+'\"></video>':videoHTML(final,null))+\n    (vo?'<div class=\"vcap\">🎙️ '+esc(vo.text)+'</div>':'')+\n    (/^blob:/.test(final)?'<a class=\"vdl\" href=\"'+final+'\" download=\"bala-code-video.'+(voiced?'webm':'mp4')+'\">تحميل الفيديو</a>':'');\n  vidSaved(user||prompt,final,prompt+(vo?\" | \"+vo.text:\"\"));\n  var d=trace(m,[],\"ltx-video\"); if(voiced) setTimeout(function(){ flash(\"gemini-tts\",\"live\") },700);\n  return d;\n}\nasync function makeVideo(m,b,prompt,user){\n  setNow(\"starting <b>LTX-Video</b>…\",\"\"); flash(\"ltx-video\",\"live\");\n  var voP=voiceFor(prompt,user||prompt).catch(function(){return null});\n  var st=await call(\"/v1/videos/generations\",{prompt:prompt});\n  if(st.url) return await showVideo(m,b,st.url,prompt,user,voP);\n  if(!st.id){ b.textContent=st.error||JSON.stringify(st); return 0 }\n  var t0=Date.now();\n  b.innerHTML='<div class=\"vwait\">عم بولّد الفيديو والتعليق الصوتي… <b id=\"vt\">0:00</b><br><small>بياخذ عادة 20–40 ثانية</small></div>';\n  var tick=setInterval(function(){ var s=Math.floor((Date.now()-t0)/1000), el=b.querySelector(\"#vt\"); if(el) el.textContent=Math.floor(s/60)+\":\"+(\"0\"+s%60).slice(-2); setNow(\"generating video with <b>LTX-Video</b>…\",Math.floor(s/60)+\":\"+(\"0\"+s%60).slice(-2)) },1000);\n  try{\n    for(var i=0;i<72;i++){\n      await sleep(i?4000:6000);\n      var r=await call(\"/v1/videos/\"+encodeURIComponent(st.id),null,\"GET\");\n      if(r.status===\"SUCCESS\"&&r.url){ clearInterval(tick); return await showVideo(m,b,r.url,prompt,user,voP) }\n      if(r.status===\"FAIL\"){ clearInterval(tick); b.textContent=\"فشل توليد الفيديو\"+(r.error?\": \"+r.error:\"\"); return 0 }\n    }\n    clearInterval(tick); b.textContent=\"الفيديو أخذ وقت أطول من المتوقع. جرّب مرة ثانية.\"; return 0;\n  }catch(e){ clearInterval(tick); throw e }\n}\nasync function send(q){\n  q=(q||$(\"q\").value).trim(); if((!q&&!ATT)||busy)return;\n  if(!KEY){gate();return}\n  if(recOn) micStop(); busy=true; $(\"send\").disabled=true; $(\"q\").value=\"\"; grow();\n  if(!session){ try{ var np=await call(\"/v1/projects\",{name:q.replace(/\\s+/g,\" \").slice(0,40)}); if(np.id){session=np.id; try{localStorage.setItem(\"bala_proj\",session)}catch(e){} loadProjects()} }catch(e){} }\n  var _mm=add(\"me\",esc(q));\n  if(ATT){ var _bd=_mm.querySelector(\".body\"); var _chip=document.createElement(\"div\"); _chip.style.cssText=\"font-size:12px;color:var(--muted);margin-top:4px\"; _chip.textContent=\"📎 \"+(ATTNAME||\"ملف مرفق\"); _bd.appendChild(_chip); var _imgs=ATT.kind===\"img\"?[ATT.url]:(ATT.imgs||[]); _imgs.slice(0,2).forEach(function(u){ var _im=document.createElement(\"img\"); _im.className=\"gen\"; _im.src=u; _bd.appendChild(_im) }) }\n  var m=add(\"ai\",'<div class=\"thinking\"><span>●</span> <span>●</span> <span>●</span></div>');\n  var b=m.querySelector(\".body\");\n  $(\"strip\").classList.add(\"busy\"); setNow(\"choosing a model…\",\"\"); scanStart();\n  var delay=0;\n  try{\n    if(videoIntent(q)){\n      attClear(); scanStop();\n      var vr=await call(\"/v1/chat/completions\",{messages:[{role:\"system\",content:\"Convert the user's request into one vivid English text-to-video prompt (subject, action, camera, lighting, style), max 60 words. Output only the prompt.\"},{role:\"user\",content:q}]});\n      var vp=(vr.choices&&vr.choices[0].message.content||q).trim();\n      delay=await makeVideo(m,b,vp,q);\n    }else if(docIntent(q)&&/(صور|صوره|image)/i.test(q)&&localImagesDoc()){\n      scanStop(); logLocal(q,\"جمعت كل الصور بمستند واحد (يظهر بالعارض).\"); var ld=localImagesDoc(); var ix=addArt(\"html\",ld); ARTS[ix].title=\"الصور التي أنشأتها\"; b.innerHTML=render(\"جمعت كل الصور اللي عملتها بمستند واحد:\")+artCard(ix); autoOpen(b.innerHTML);\n    }else if(isImage(q)){\n      attClear(); scanStop();\n      var tr=await call(\"/v1/chat/completions\",{messages:[{role:\"system\",content:\"Turn the user's image request into JSON only, no other words: {\\\"prompt\\\": \\\"one detailed English image-generation prompt describing ONLY the picture, with no text, letters or words in it\\\", \\\"text\\\": \\\"the exact words the user wants written on the image (a name, title or slogan) in the user's language, or empty string if none\\\", \\\"sub\\\": \\\"optional short second line or empty string\\\"}. Only fill text if the user asked for words, a name, a logo name, a title or a poster.\"},{role:\"user\",content:q}]});\n      var raw=(tr.choices&&tr.choices[0].message.content||\"\").trim(), ip=q, itx=\"\", isub=\"\";\n      try{ var jj=JSON.parse(raw.slice(raw.indexOf(\"{\"),raw.lastIndexOf(\"}\")+1)); ip=jj.prompt||q; itx=(jj.text||\"\").trim(); isub=(jj.sub||\"\").trim() }catch(e){ ip=raw||q }\n      delay=await makeImage(m,b,ip,{user:q,text:itx,sub:isub});\n    }else{\n      var dI=docIntent(q); var uq=dI?q+\"\\n\\n[App note: this app shows HTML documents in a viewer with a PDF download button. Reply with the complete document as ONE self-contained HTML page inside a single html code fence, then one short sentence. Do not refuse and do not say you cannot create files.]\":q;\n      var ucontent=uq;\n      if(ATT&&ATT.kind===\"img\") ucontent=[{type:\"text\",text:uq},{type:\"image_url\",image_url:{url:ATT.url}}];\n      else if(ATT&&ATT.kind===\"text\") ucontent=uq+\"\\n\\n[ملف مرفق: \"+ATTNAME+\"]\\n\"+ATT.text;\n      else if(ATT&&ATT.kind===\"mix\"){ ucontent=[{type:\"text\",text:uq+(ATT.text?\"\\n\\n[ملف مرفق: \"+ATTNAME+\"]\\n\"+ATT.text:\"\")}]; ATT.imgs.slice(0,4).forEach(function(u){ ucontent.push({type:\"image_url\",image_url:{url:u}}) }) }\n      var lastPaint=0;\n      var r=await callStream({messages:[{role:\"system\",content:SYS},{role:\"user\",content:ucontent}],session:session,max_tokens:dI?6000:1500,only:(MANUAL&&MAN)?MAN:undefined,deep:DEEP||undefined,search:SRCH||undefined},function(full){\n        var now=Date.now(); if(now-lastPaint<90) return; lastPaint=now;\n        if(/^\\s*\\[\\[/.test(full)) return;\n        scanStop();\n        b.innerHTML=render(full);\n        $(\"chat\").scrollTop=$(\"chat\").scrollHeight;\n      });\n      attClear();\n      scanStop();\n      var mv=r.choices&&r.choices[0].message.content.match(/\\[\\[VIDEO:\\s*([^|\\]]+?)\\]\\]/);\n      if(mv){ session=r.session; delay=await makeVideo(m,b,mv[1].trim(),q); voiceReply(\"تمام، عملت الفيديو\") } else {\n      var mk=r.choices&&r.choices[0].message.content.match(/\\[\\[IMAGE:\\s*([\\s\\S]+?)\\]\\]/);\n      if(mk){session=r.session; var mt=r.choices[0].message.content.match(/\\[\\[TEXT:\\s*([\\s\\S]+?)\\]\\]/), ms=r.choices[0].message.content.match(/\\[\\[SUB:\\s*([\\s\\S]+?)\\]\\]/); delay=await makeImage(m,b,mk[1].trim(),{mid:r.mid,text:mt?mt[1].trim():\"\",sub:ms?ms[1].trim():\"\"}); voiceReply(\"تمام، عملت الصورة\"); }\n      else if(r.choices){session=r.session; var raw=r.choices[0].message.content, html=render(raw); b.innerHTML=html; reveal(b); delay=trace(m,r.tried,r.provider); finishAI(m,raw); autoOpen(html); voiceReply(raw); }\n      else { b.dir=(MANUAL&&MAN)?\"rtl\":\"\"; b.textContent=(MANUAL&&MAN)?(\"النموذج اللي اخترته (\"+nm(MAN)+\") مش متاح هلأ\"+(r.tried&&r.tried[0]?\": \"+(r.tried[0].error||r.tried[0].skipped):\"\")+\". اختار نموذج ثاني أو ارجع Auto.\"):(r.error||JSON.stringify(r)); voiceReply(\"حصلت مشكلة، جرّب تاني\"); }\n      }\n    }\n  }catch(e){ scanStop(); b.textContent=(e&&e.message===\"auth\")?\"أدخل المفتاح الصحيح ثم أعد المحاولة\":\"Network error\" }\n  $(\"strip\").classList.remove(\"busy\");\n  busy=false; $(\"send\").disabled=false;\n  if(VCHAT&&vState===\"thinking\") vListen();\n  setTimeout(async function(){ await refresh(); var last=document.querySelector(\".msg.ai:last-child .hop.ok\"); },delay+200);\n  $(\"chat\").scrollTop=$(\"chat\").scrollHeight;\n}\nfunction grow(){var t=$(\"q\");t.style.height=\"auto\";t.style.height=Math.min(t.scrollHeight,160)+\"px\"}\n$(\"q\").addEventListener(\"input\",grow);\n$(\"q\").addEventListener(\"keydown\",function(e){if(e.key===\"Enter\"&&!e.shiftKey&&window.innerWidth>900){e.preventDefault();send()}});\n$(\"send\").onclick=function(){send()};\n\n/* ---------- voice input: live text while recording ---------- */\nvar SR=window.SpeechRecognition||window.webkitSpeechRecognition;\nvar LANGS=[[\"en-US\",\"EN\"],[\"ar-JO\",\"ع\"]], langI=0;\ntry{ var sl=localStorage.getItem(\"bala_lang\"); if(sl!==null) langI=parseInt(sl,10)||0; else if((navigator.language||\"\").slice(0,2)===\"ar\") langI=1; }catch(e){}\nfunction drawLang(){ $(\"lang\").textContent=LANGS[langI][1]; $(\"rlang\").textContent=LANGS[langI][0] }\ndrawLang();\n$(\"lang\").onclick=function(){ if(recOn) return; langI=(langI+1)%LANGS.length; try{localStorage.setItem(\"bala_lang\",String(langI))}catch(e){} drawLang() };\nvar recOn=false, recBase=\"\", recTick=null, recStart=0, recog=null, denied=false;\nvar rec=null, recChunks=[], recStream=null, wSeq=0, wApplied=0, wTimer=null, wBusy=false, ph0=\"\";\nfunction liveText(t){ var q=$(\"q\"); q.value=(recBase?recBase+\" \":\"\")+t; q.dispatchEvent(new Event(\"input\")); q.scrollTop=q.scrollHeight }\nfunction recUI(on){\n  recOn=on; $(\"box\").classList.toggle(\"rec\",on); $(\"mic\").classList.toggle(\"rec\",on); $(\"lang\").disabled=on; clearInterval(recTick);\n  if(on){ ph0=$(\"q\").placeholder; $(\"q\").placeholder=\"عم أسمعك…\"; drawLang(); recStart=Date.now(); $(\"rtime\").textContent=\"0:00\";\n    recTick=setInterval(function(){ var s=Math.floor((Date.now()-recStart)/1000); $(\"rtime\").textContent=Math.floor(s/60)+\":\"+(\"0\"+s%60).slice(-2) },500) }\n  else if(ph0){ $(\"q\").placeholder=ph0 }\n}\nfunction srJoin(results){\n  var fin=\"\", inter=\"\", prev=\"\";\n  for(var i=0;i<results.length;i++){\n    var t=(results[i][0].transcript||\"\").trim(); if(!t) continue;\n    if(results[i].isFinal){ if(prev&&t.indexOf(prev)===0) fin=fin.slice(0,fin.length-prev.length).trim(); fin+=(fin?\" \":\"\")+t; prev=t }\n    else inter+=(inter?\" \":\"\")+t;\n  }\n  return (fin+(fin&&inter?\" \":\"\")+inter).trim();\n}\nfunction runSR(acc){\n  var r=new SR(), last=\"\"; recog=r; r.lang=LANGS[langI][0]; r.continuous=true; r.interimResults=true; r.maxAlternatives=1;\n  r.onresult=function(e){ last=srJoin(e.results); liveText((acc?acc+\" \":\"\")+last) };\n  r.onerror=function(e){ if(e.error===\"not-allowed\"||e.error===\"service-not-allowed\"){ denied=true; recUI(false); alert(\"اسمح للمتصفح باستخدام المايك\") } };\n  r.onend=function(){ if(recOn&&!denied&&recog===r){ var a=((acc?acc+\" \":\"\")+last).trim(); setTimeout(function(){ if(recOn) runSR(a) },250) } };\n  try{ r.start() }catch(x){ recUI(false) }\n}\nasync function whisper(blob,type){\n  var r=await fetch(\"/v1/audio/transcriptions\",{method:\"POST\",headers:{\"Content-Type\":type,\"Authorization\":\"Bearer \"+KEY},body:blob});\n  if(r.status===401){ KEY=\"\"; try{localStorage.removeItem(\"bala_key\")}catch(e){} gate(\"المفتاح غير صحيح\"); throw new Error(\"auth\") }\n  var d=await r.json(); if(!d.text) throw new Error(d.error||\"no text\"); return d.text.trim();\n}\nasync function wPartial(final){\n  var type=(rec&&rec.mimeType)||\"audio/webm\", blob=new Blob(recChunks,{type:type});\n  if(blob.size<2500) return;\n  if(wBusy&&!final) return;\n  var my=++wSeq; wBusy=true;\n  try{ var t=await whisper(blob,type); if(my>wApplied){ wApplied=my; liveText(t) } }catch(e){ if(final&&String(e.message)!==\"auth\") alert(\"ما قدرت أحول الصوت: \"+e.message) }\n  wBusy=false;\n}\nasync function micToggle(){\n  if(recOn){ micStop(); return }\n  if(!KEY){ gate(); return }\n  recBase=$(\"q\").value.trim(); denied=false;\n  if(SR){ recUI(true); runSR(\"\"); return }\n  if(!navigator.mediaDevices||!window.MediaRecorder){ alert(\"المتصفح ما بيدعم التسجيل\"); return }\n  try{ recStream=await navigator.mediaDevices.getUserMedia({audio:true}); }catch(e){ alert(\"اسمح للمتصفح باستخدام المايك\"); return }\n  var types=[\"audio/webm;codecs=opus\",\"audio/webm\",\"audio/mp4\",\"audio/ogg\"], mt=\"\";\n  for(var i=0;i<types.length;i++){ if(MediaRecorder.isTypeSupported&&MediaRecorder.isTypeSupported(types[i])){mt=types[i];break} }\n  recChunks=[]; wSeq=0; wApplied=0; rec=mt?new MediaRecorder(recStream,{mimeType:mt}):new MediaRecorder(recStream);\n  rec.ondataavailable=function(e){ if(e.data&&e.data.size) recChunks.push(e.data) };\n  rec.onstop=async function(){\n    clearInterval(wTimer); recStream&&recStream.getTracks().forEach(function(t){t.stop()}); recStream=null;\n    recUI(false); $(\"q\").placeholder=\"جاري تحويل الصوت لنص…\";\n    await wPartial(true); $(\"q\").placeholder=ph0||\"اسأل أي إشي…\";\n  };\n  rec.start(1000); recUI(true);\n  wTimer=setInterval(function(){ wPartial(false) },4500);\n  setTimeout(function(){ if(rec&&rec.state===\"recording\") rec.stop() },120000);\n}\nfunction micStop(){\n  if(!recOn) return;\n  if(SR&&recog){ var r=recog; recUI(false); try{ r.stop() }catch(e){} }\n  else if(rec&&rec.state===\"recording\"){ rec.stop() }\n}\n$(\"mic\").onclick=micToggle;\n$(\"mode\").onclick=function(){ if(!imgMode&&!vidMode){imgMode=true}else if(imgMode){imgMode=false;vidMode=!!(STAT.video&&STAT.video.hasKey)}else{vidMode=false} this.textContent=imgMode?\"صورة\":(vidMode?\"فيديو\":\"نص\"); this.classList.toggle(\"img\",imgMode); this.classList.toggle(\"vid\",vidMode) };\n\n/* ---------- attachments ---------- */\nvar ATT=null, ATTNAME=\"\";\nfunction attShow(){ var p=$(\"attprev\"); if(!ATT){ p.style.display=\"none\"; return } p.style.display=\"flex\"; var im=$(\"attimg\"); if(ATT.kind===\"img\"){ im.style.display=\"block\"; im.src=ATT.url } else { im.style.display=\"none\" } $(\"attname\").textContent=ATTNAME+(ATT.kind===\"text\"?\" (نص)\":ATT.kind===\"mix\"?\" (PDF)\":\"\"); $(\"attach\").classList.add(\"img\") }\nfunction attClear(){ ATT=null; ATTNAME=\"\"; var f=$(\"file\"); if(f) f.value=\"\"; $(\"attprev\").style.display=\"none\"; $(\"attach\").classList.remove(\"img\") }\nfunction attTextCap(t){ var M=60000; if(t.length>M) return t.slice(0,M)+\"\\n\\n[تم اقتصاص الملف — أول 60000 حرف فقط]\"; return t }\nfunction attSet(d){ ATT=d; attShow() }\nfunction loadLib(u){ return new Promise(function(res,rej){ if(document.querySelector('script[src=\"'+u+'\"]')) return res(); var s=document.createElement(\"script\"); s.src=u; s.onload=res; s.onerror=function(){ rej(new Error(\"تعذر تحميل مكتبة\")) }; document.head.appendChild(s) }) }\n$(\"attach\").onclick=function(){ $(\"file\").click() };\n$(\"attx\").onclick=attClear;\n$(\"file\").onchange=async function(){\n  var f=this.files&&this.files[0]; if(!f) return;\n  if(f.size>20*1024*1024){ alert(\"الملف كبير أكتر من 20 ميجا\"); this.value=\"\"; return }\n  var name=f.name||\"ملف\", ext=(name.split(\".\").pop()||\"\").toLowerCase(), type=f.type||\"\";\n  ATTNAME=name;\n  try{\n    if(type.indexOf(\"image/\")===0){ var rd=new FileReader(); rd.onload=function(){ var im=new Image(); im.onload=function(){ var mx=1024, w=im.naturalWidth, h=im.naturalHeight, sc=Math.min(1,mx/Math.max(w,h)), cv=document.createElement(\"canvas\"); cv.width=Math.round(w*sc); cv.height=Math.round(h*sc); cv.getContext(\"2d\").drawImage(im,0,0,cv.width,cv.height); attSet({kind:\"img\",url:cv.toDataURL(\"image/jpeg\",0.82)}) }; im.src=rd.result }; rd.readAsDataURL(f); return }\n    if(ext===\"pdf\"){ await loadLib(\"https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js\"); pdfjsLib.GlobalWorkerOptions.workerSrc=\"https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js\"; var buf=await f.arrayBuffer(); var pdf=await pdfjsLib.getDocument({data:buf}).promise; var txt=\"\", imgs=[], np=Math.min(pdf.numPages,8); for(var pg=1; pg<=np; pg++){ var page=await pdf.getPage(pg); var tc=await page.getTextContent(); var pt=tc.items.map(function(it){ return it.str }).join(\" \"); txt+=(\"\\n--- صفحة \"+pg+\" ---\\n\")+pt; if(pt.trim().length<50){ var vp=page.getViewport({scale:1.5}); var cv2=document.createElement(\"canvas\"); cv2.width=Math.min(vp.width,1200); cv2.height=Math.round(cv2.width*vp.height/vp.width); await page.render({canvasContext:cv2.getContext(\"2d\"),viewport:page.getViewport({scale:cv2.width/vp.width})}).promise; imgs.push(cv2.toDataURL(\"image/jpeg\",0.82)) } } attSet({kind:\"mix\",text:attTextCap(txt),imgs:imgs.slice(0,4)}); return }\n    if(ext===\"docx\"){ await loadLib(\"https://cdnjs.cloudflare.com/ajax/libs/mammoth/1.6.0/mammoth.browser.min.js\"); var ab=await f.arrayBuffer(); var res=await mammoth.extractRawText({arrayBuffer:ab}); attSet({kind:\"text\",text:attTextCap(res.value||\"\")}); return }\n    if(ext===\"xlsx\"||ext===\"xls\"){ await loadLib(\"https://cdn.sheetjs.com/xlsx-0.20.2/package/dist/xlsx.full.min.js\"); var ab2=await f.arrayBuffer(); var wb=XLSX.read(ab2,{type:\"array\"}); var out=\"\"; wb.SheetNames.forEach(function(sn){ out+=(\"\\n--- ورقة: \"+sn+\" ---\\n\")+XLSX.utils.sheet_to_csv(wb.Sheets[sn]) }); attSet({kind:\"text\",text:attTextCap(out)}); return }\n    if(ext===\"pptx\"){ await loadLib(\"https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js\"); var ab3=await f.arrayBuffer(); var zip=await JSZip.loadAsync(ab3); var names=Object.keys(zip.files).filter(function(n){ return /^ppt\\/slides\\/slide\\d+\\.xml$/.test(n) }).sort(); var slides=[]; for(var si=0; si<names.length && si<30; si++){ var xml=await zip.files[names[si]].async(\"string\"); var runs=xml.match(/<a:t>([^<]*)<\\/a:t>/g)||[]; var st=runs.map(function(r){ return r.replace(/<\\/?a:t>/g,\"\") }).join(\" \"); slides.push(\"--- شريحة \"+(si+1)+\" ---\\n\"+st) } attSet({kind:\"text\",text:attTextCap(slides.join(\"\\n\"))}); return }\n    var TEXTEXT=[\"txt\",\"md\",\"csv\",\"json\",\"html\",\"htm\",\"css\",\"js\",\"ts\",\"jsx\",\"tsx\",\"xml\",\"log\",\"ini\",\"cfg\",\"yaml\",\"yml\",\"sql\",\"py\",\"java\",\"c\",\"cpp\",\"h\",\"sh\",\"srt\",\"vtt\"];\n    if(TEXTEXT.indexOf(ext)>=0||type.indexOf(\"text/\")===0||!ext){ var rd2=new FileReader(); rd2.onload=function(){ attSet({kind:\"text\",text:attTextCap(String(rd2.result||\"\"))}) }; rd2.readAsText(f); return }\n    alert(\"نوع الملف ده مش مدعوم لسه\");\n  }catch(e){ alert(\"تعذر قراءة الملف: \"+(e&&e.message?e.message:e)); attClear() }\n};\ndocument.querySelectorAll(\".sug\").forEach(function(b){b.onclick=function(){send(b.textContent)}});\n$(\"strip\").onclick=function(){$(\"sheet\").classList.add(\"on\")};\n$(\"sclose\").onclick=function(){$(\"sheet\").classList.remove(\"on\")};\n$(\"sheet\").addEventListener(\"click\",function(e){if(e.target===this)this.classList.remove(\"on\")});\n\n/* ---------- projects (saved chats) ---------- */\nfunction logLocal(u,a){ if(session) call(\"/v1/projects/\"+session+\"/log\",{user:u,assistant:a,provider:\"local\"}).catch(function(){}) }\nfunction msgText(c){ if(typeof c===\"string\") return c; if(Array.isArray(c)) return c.map(function(x){return typeof x===\"string\"?x:(x&&x.text)||\"\"}).join(\" \"); return \"\" }\nfunction plainUser(t){ return t.replace(/\\n\\n\\[App note:[\\s\\S]*$/,\"\") }\nfunction drawProjects(){\n  [\"projs\",\"plist2\"].forEach(function(box){\n    var c=$(box); if(!c) return; c.innerHTML=\"\";\n    if(!PROJ.length){ c.innerHTML='<div style=\"color:var(--muted);font-size:13px;padding:8px\">لا يوجد مشاريع بعد</div>'; return }\n    PROJ.forEach(function(p){\n      var d=document.createElement(\"div\"); d.className=\"prj\"+(p.id===session?\" on\":\"\"); d.dataset.id=p.id;\n      d.innerHTML='<span class=\"pn\">'+esc(p.name)+'</span><button class=\"px\" data-a=\"ren\" title=\"rename\">✎</button><button class=\"px\" data-a=\"del\" title=\"delete\">×</button>';\n      c.appendChild(d);\n    });\n  });\n}\nfunction fmtB(n){ if(n>=1073741824) return (n/1073741824).toFixed(2)+\" GB\"; if(n>=1048576) return (n/1048576).toFixed(n>=104857600?0:1)+\" MB\"; return Math.max(1,Math.round(n/1024))+\" KB\" }\nasync function loadStorage(){\n  if(!KEY||!$(\"stxt\")) return;\n  try{\n    var s=await call(\"/v1/storage\",null,\"GET\"); if(typeof s.used!==\"number\") return;\n    var pct=Math.min(100,s.used/s.limit*100);\n    $(\"stxt\").textContent=fmtB(s.used)+\" / \"+fmtB(s.limit);\n    var b=$(\"sbar\"); b.style.width=Math.max(pct,s.used>0?1.5:0)+\"%\"; b.style.background=pct>=90?\"#ef4444\":pct>=70?\"#f5a524\":\"\";\n    $(\"stor\").title=s.files+\" ملف\";\n    var w=$(\"swarn\"); if(s.full){ w.textContent=\"التخزين ممتلئ. احذف مشاريع قديمة عشان تقدر تحفظ فيديو أو صور جديدة.\"; w.style.display=\"block\" } else if(pct>=80){ w.textContent=\"التخزين قرب يخلص.\"; w.style.display=\"block\" } else w.style.display=\"none\";\n  }catch(e){}\n}\nasync function loadProjects(){\n  if(!KEY) return;\n  try{ var r=await call(\"/v1/projects\",null,\"GET\"); if(r.projects){PROJ=r.projects; drawProjects()} }catch(e){}\n  loadStorage();\n}\nfunction clearChat(){\n  ARTS=[]; closeArt();\n  $(\"log\").innerHTML='<div class=\"empty\" id=\"empty\"><svg><use href=\"#logo\"/></svg><h2>Bala Code <span>AI</span></h2><p>مشروع جديد. اكتب أو سجّل صوتك وبينحفظ كل شي تلقائياً.</p></div>';\n}\nasync function openProject(id){\n  if(busy) return;\n  try{\n    var r=await call(\"/v1/projects/\"+id,null,\"GET\"); if(!r.messages){ return }\n    session=id; try{localStorage.setItem(\"bala_proj\",id)}catch(e){}\n    clearChat(); var e=$(\"empty\"); if(e) e.remove();\n    r.messages.forEach(function(m){\n      var t=msgText(m.content);\n      if(m.role===\"user\"){ add(\"me\",esc(plainUser(t))); return }\n      if(/^\\s*\\[\\[VIDEOFILE:/.test(t)||(m.media&&m.media.type===\"video\")){\n        var va=add(\"ai\",'<div class=\"vwait\">…</div>'), vb=va.querySelector(\".body\");\n        if(m.media) mediaURL(m.media.key).then(function(u){ if(u) vb.innerHTML='<video class=\"gen\" controls playsinline preload=\"metadata\" src=\"'+u+'\"></video><a class=\"vdl\" href=\"'+u+'\" download=\"bala-code-video.mp4\">تحميل الفيديو</a>'; else vb.textContent=\"(الفيديو غير متوفر)\" });\n        else vb.textContent=\"(الفيديو غير محفوظ)\";\n        return;\n      }\n      if(/^\\s*\\[\\[VIDEO:[^|\\]]*\\]\\]\\s*$/.test(t)) return;\n      var vm=t.match(/^\\s*\\[\\[VIDEO:\\s*(\\S+)\\s*\\|\\s*(\\S*)\\s*\\|/);\n      if(vm){ add(\"ai\",videoHTML(vm[1],vm[2])); return }\n      var im=t.match(/^\\s*\\[\\[IMAGE:/);\n      if(im){\n        var a=add(\"ai\",'<img class=\"gen\" alt=\"\">'); var img=a.querySelector(\"img\");\n        if(m.media&&m.media.type===\"image\") mediaURL(m.media.key).then(function(u){ if(u) img.src=u; else a.querySelector(\".body\").textContent=\"(الصورة غير متوفرة)\" });\n        else if(m.blob) call(\"/v1/blobs/\"+m.blob,null,\"GET\").then(function(x){ if(x.data) img.src=\"data:image/jpeg;base64,\"+x.data }).catch(function(){});\n        else a.querySelector(\".body\").textContent=\"(الصورة غير محفوظة)\";\n      }else { var mm=add(\"ai\",render(t)); finishAI(mm,t) }\n    });\n    drawProjects(); $(\"psheet\").classList.remove(\"on\");\n    $(\"chat\").scrollTop=$(\"chat\").scrollHeight;\n  }catch(e){}\n}\nfunction newProject(){ if(busy) return; session=null; try{localStorage.removeItem(\"bala_proj\")}catch(e){} clearChat(); shown=false; refresh(); drawProjects(); $(\"psheet\").classList.remove(\"on\") }\nfunction projClick(e){\n  var row=e.target.closest(\".prj\"); if(!row) return; var id=row.dataset.id, a=e.target.getAttribute(\"data-a\");\n  if(a===\"ren\"){ var p=PROJ.filter(function(x){return x.id===id})[0]; var n=prompt(\"اسم المشروع\",p?p.name:\"\"); if(n&&n.trim()) call(\"/v1/projects/\"+id+\"/rename\",{name:n.trim()}).then(loadProjects); return }\n  if(a===\"del\"){ if(confirm(\"حذف المشروع وكل محادثاته؟\")) call(\"/v1/projects/\"+id+\"/delete\",{}).then(function(){ if(id===session) newProject(); loadProjects() }); return }\n  openProject(id);\n}\n$(\"projs\").addEventListener(\"click\",projClick); $(\"plist2\").addEventListener(\"click\",projClick);\n$(\"newp\").onclick=newProject; $(\"newp2\").onclick=newProject; $(\"nbtn\").onclick=newProject;\n$(\"pbtn\").onclick=function(){$(\"psheet\").classList.add(\"on\")};\n$(\"pclose\").onclick=function(){$(\"psheet\").classList.remove(\"on\")};\n$(\"psheet\").addEventListener(\"click\",function(e){if(e.target===this)this.classList.remove(\"on\")});\n(function(){ var id=\"\"; try{id=localStorage.getItem(\"bala_proj\")||\"\"}catch(e){} if(id&&KEY) openProject(id); loadProjects(); })();\n/* ---------- deep mode, web search, quick actions ---------- */\nvar DEEP=false, SRCH=false;\n$(\"deep\").onclick=function(){ DEEP=!DEEP; this.classList.toggle(\"on\",DEEP) };\n$(\"srch\").onclick=function(){ SRCH=!SRCH; this.classList.toggle(\"on\",SRCH) };\ndocument.querySelectorAll(\".chip[data-q]\").forEach(function(c){ c.onclick=function(){\n  var t=$(\"q\").value.trim();\n  if(!t){ $(\"q\").focus(); $(\"q\").placeholder=\"اكتب أو الصق النص الأول وبعدين دوس الزر\"; return }\n  send(c.getAttribute(\"data-q\")+\":\\n\\n\"+t);\n}});\n\n/* ---------- streaming chat reply (word by word, plain-request fallback) ---------- */\nasync function callStream(payload,onDelta){\n  payload.stream=true;\n  var r;\n  try{\n    r=await fetch(\"/v1/chat/completions\",{method:\"POST\",headers:{\"Content-Type\":\"application/json\",\"Authorization\":\"Bearer \"+KEY},body:JSON.stringify(payload)});\n  }catch(e){ var p0=Object.assign({},payload); delete p0.stream; return call(\"/v1/chat/completions\",p0) }\n  if(r.status===401){ KEY=\"\"; try{localStorage.removeItem(\"bala_key\")}catch(e){} gate(\"المفتاح غير صحيح\"); throw new Error(\"auth\") }\n  var ct=r.headers.get(\"content-type\")||\"\";\n  if(!r.ok||ct.indexOf(\"text/event-stream\")<0||!r.body){ try{ return await r.json() }catch(e){ return {error:\"Network error\"} } }\n  var reader=r.body.getReader(), dec=new TextDecoder(), buf=\"\", full=\"\", meta=null;\n  try{\n    while(true){\n      var part=await reader.read();\n      if(part.done) break;\n      buf+=dec.decode(part.value,{stream:true});\n      var i;\n      while((i=buf.indexOf(\"\\n\"))>=0){\n        var line=buf.slice(0,i).trim(); buf=buf.slice(i+1);\n        if(line.indexOf(\"data:\")!==0) continue;\n        var data=line.slice(5).trim(); if(!data||data===\"[DONE]\") continue;\n        var j; try{ j=JSON.parse(data) }catch(e){ continue }\n        if(j.delta){ full+=j.delta; if(onDelta) onDelta(full) }\n        if(j.done) meta=j;\n      }\n    }\n  }catch(e){ /* connection dropped mid-stream: keep what arrived */ }\n  if(!full.trim()){\n    var p2=Object.assign({},payload); delete p2.stream;\n    return call(\"/v1/chat/completions\",p2);\n  }\n  meta=meta||{};\n  return {choices:[{message:{content:full}}],provider:meta.provider,session:meta.session||payload.session,mid:meta.mid,tried:meta.tried||[],searchUsed:meta.searchUsed};\n}\n\n/* ---------- voice conversation: speak, hear the answer, listen again ---------- */\nvar VCHAT=false, vState=\"idle\", vRecog=null, vSilence=null, vHeard=\"\", vWatch=null;\nfunction voiceReply(raw){ if(VCHAT&&raw) speakReply(raw) }\nfunction cleanForSpeech(t){\n  return t.replace(/```[\\s\\S]*?```/g,\" كود \").replace(/\\[\\[[\\s\\S]*?\\]\\]/g,\"\").replace(/[#>*_`|]/g,\" \").replace(/https?:\\/\\/\\S+/g,\" رابط \").replace(/\\s+/g,\" \").trim().slice(0,900);\n}\nfunction speakReply(raw){\n  var t=cleanForSpeech(raw); if(!t){ vListen(); return }\n  vState=\"speaking\"; drawVChat();\n  try{\n    speechSynthesis.cancel();\n    var u=new SpeechSynthesisUtterance(t);\n    var ar=isAr(t); u.lang=ar?\"ar-EG\":\"en-US\";\n    var vs=speechSynthesis.getVoices()||[];\n    var v=vs.filter(function(x){return x.lang&&x.lang.toLowerCase().indexOf(ar?\"ar\":\"en\")===0})[0];\n    if(v) u.voice=v;\n    u.onend=function(){ if(VCHAT) vListen() };\n    u.onerror=function(){ if(VCHAT) vListen() };\n    speechSynthesis.speak(u);\n  }catch(e){ if(VCHAT) vListen() }\n}\nfunction vListen(){\n  if(!VCHAT||busy) return;\n  vState=\"listening\"; drawVChat(); vHeard=\"\";\n  if(SR){\n    var r=new SR(); vRecog=r; r.lang=LANGS[langI][0]; r.continuous=true; r.interimResults=true;\n    r.onresult=function(e){\n      vHeard=srJoin(e.results);\n      $(\"q\").value=vHeard; grow();\n      clearTimeout(vSilence);\n      vSilence=setTimeout(function(){ vSendHeard() },1800);\n    };\n    r.onerror=function(e){ if(e.error===\"not-allowed\"||e.error===\"service-not-allowed\"){ stopVChat(); alert(\"اسمح للمتصفح باستخدام المايك\") } };\n    r.onend=function(){ if(VCHAT&&vState===\"listening\"&&vRecog===r&&!vHeard) setTimeout(function(){ if(VCHAT&&vState===\"listening\") vListen() },300) };\n    try{ r.start() }catch(e){}\n  }else{\n    if(!recOn) micToggle();\n    clearInterval(vWatch);\n    var waited=0;\n    vWatch=setInterval(function(){\n      waited+=700;\n      if(!VCHAT||vState!==\"listening\"){ clearInterval(vWatch); return }\n      if(recOn&&waited>=20000){ micStop(); return }\n      if(!recOn&&waited>1500){\n        clearInterval(vWatch);\n        var t=$(\"q\").value.trim();\n        if(t){ vState=\"thinking\"; drawVChat(); send() } else vListen();\n      }\n    },700);\n  }\n}\nfunction vSendHeard(){\n  if(!VCHAT) return;\n  var t=vHeard.trim(); vHeard=\"\";\n  if(vRecog){ var r=vRecog; vRecog=null; try{r.stop()}catch(e){} }\n  if(!t){ vListen(); return }\n  vState=\"thinking\"; drawVChat();\n  $(\"q\").value=t; send();\n}\nfunction drawVChat(){\n  var b=$(\"vchat\"); if(!b) return;\n  b.classList.toggle(\"on\",VCHAT);\n  b.textContent=!VCHAT?\"🎙 صوتي\":vState===\"listening\"?\"🎙 بسمعك…\":vState===\"thinking\"?\"⏳ بيفكر…\":vState===\"speaking\"?\"🔊 بيرد…\":\"🎙 صوتي\";\n}\nfunction stopVChat(){\n  VCHAT=false; vState=\"idle\"; clearTimeout(vSilence); clearInterval(vWatch);\n  if(vRecog){ try{vRecog.stop()}catch(e){} vRecog=null }\n  try{ speechSynthesis.cancel() }catch(e){}\n  drawVChat();\n}\n$(\"vchat\").onclick=function(){\n  if(VCHAT){ stopVChat(); return }\n  if(!KEY){ gate(); return }\n  VCHAT=true;\n  try{ var u=new SpeechSynthesisUtterance(\" \"); u.volume=0; speechSynthesis.speak(u) }catch(e){}\n  vListen();\n};\nrefresh(); setInterval(refresh,20000);\n</script>\n</body>\n</html>\n";
