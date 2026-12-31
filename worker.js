const reply = (status, data) => Response.json(data, { status });

async function ai(req, env) {
  if (req.method !== "POST") return reply(405, { error: "Use POST." });
  const origin = req.headers.get("origin");
  if (origin && new URL(origin).host !== new URL(req.url).host) return reply(403, { error: "Not allowed." });
  const key = env.GEMINI_API_KEY;
  if (!key) return reply(500, { error: "The owner has not added the AI key yet." });

  let body;
  try { body = await req.json(); } catch { return reply(400, { error: "Bad request." }); }
  const { messages, image } = body;
  if (!Array.isArray(messages) || !messages.length || JSON.stringify(messages).length > 30000 || (image && image.length > 4e6))
    return reply(400, { error: "That request is too large." });

  const contents = messages.map(m => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: String(m.content) }] }));
  if (image) contents[0].parts.unshift({ inline_data: { mime_type: "image/jpeg", data: image } });

  const models = [env.GEMINI_MODEL, "gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.8-flash"].filter(Boolean);
  const ask = (model, fast) => fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": key.trim(), "content-type": "application/json" },
    signal: AbortSignal.timeout(image ? 45000 : 20000),
    body: JSON.stringify({ contents, generationConfig: {
      maxOutputTokens: 8000,
      ...(fast && { thinkingConfig: { thinkingLevel: model.includes("lite") ? "minimal" : "low" } }),
      ...(image && { responseMimeType: "application/json" }) } })
  });
  let r, why = "";
  for (const model of models) {
    const start = Date.now();
    try {
      r = await ask(model, true);
      if (r.status === 400) r = await ask(model, false);
      if (r.ok) { console.log(model, "ok", Date.now() - start, "ms"); break; }
      const e = await r.json().catch(() => ({}));
      why = `${r.status}: ${String(e.error?.message || "unknown").slice(0, 160)}`;
    } catch { r = null; why = "the model took too long"; }
    console.log(model, why, Date.now() - start, "ms");
  }
  if (!r?.ok) return reply(502, { error: "Google AI error " + why });
  const data = await r.json();
  const text = (data.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || "").join("");
  return text ? reply(200, { text }) : reply(502, { error: "AI could not read that. Please try another photo." });
}

const enc = new TextEncoder();
async function sign(text, secret) {
  const k = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(text)))].slice(0, 8).map(b => b.toString(16).padStart(2, "0")).join("").toUpperCase();
}
// Codes are signed with OWNER_KEY, so no database is needed.
async function plan(req, env) {
  const b = await req.json().catch(() => ({}));
  if (b.action === "info") return reply(200, { upi: env.UPI_ID || "" });
  if (!env.OWNER_KEY) return reply(500, { error: "Owner code is not set up yet." });
  if (b.action === "redeem") {
    const [tag, end, id, sig] = String(b.code || "").trim().toUpperCase().split("-");
    if (tag !== "NS" || sig !== await sign(`${end}-${id}`, env.OWNER_KEY)) return reply(400, { error: "That code is not valid." });
    const until = parseInt(end, 36) * 1000;
    return until > Date.now() ? reply(200, { until }) : reply(400, { error: "That code has expired." });
  }
  if (String(b.owner || "").trim() !== env.OWNER_KEY.trim()) return reply(403, { error: "Wrong owner code." });
  if (b.action !== "make") return reply(200, { ok: true });
  const end = Math.floor(Date.now() / 1000 + (b.days === 365 ? 365 : 30) * 86400).toString(36).toUpperCase();
  const id = crypto.randomUUID().slice(0, 6).toUpperCase();
  return reply(200, { code: `NS-${end}-${id}-${await sign(`${end}-${id}`, env.OWNER_KEY)}` });
}

export default {
  async fetch(req, env) {
    if (new URL(req.url).pathname === "/api/plan") return plan(req, env);
    return new URL(req.url).pathname === "/api/ai" ? ai(req, env) : env.ASSETS.fetch(req);
  }
};
