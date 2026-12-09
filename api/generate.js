// Keeps your AI key secret: the website calls this, and this calls the AI provider.
// If GEMINI_API_KEY is set in Vercel it uses Google Gemini; otherwise it uses Anthropic Claude.
const hits = new Map();
const SB = process.env.SUPABASE_URL, SBK = process.env.SUPABASE_ANON_KEY;
const GEMINI_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const GUARD = 'You are the study helper on Margin, a revision website for AP, GCSE, IGCSE and A Level students. Only help with school study topics and politely decline anything unrelated.';

// Checks the visitor is logged in, using the token the website sends
async function who(req) {
  const t = (req.headers.authorization || '').replace('Bearer ', '');
  if (!t || !SB) return null;
  try {
    const r = await fetch(SB + '/auth/v1/user', { headers: { apikey: SBK, Authorization: 'Bearer ' + t } });
    if (!r.ok) return null;
    return (await r.json()).id || null;
  } catch (e) { return null; }
}

function geminiBody(system, messages, maxTokens) {
  const generationConfig = { maxOutputTokens: maxTokens };
  if (/2\.5-flash/.test(GEMINI_MODEL)) generationConfig.thinkingConfig = { thinkingBudget: 0 };
  return JSON.stringify({
    systemInstruction: { parts: [{ text: system }] },
    contents: messages.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
    generationConfig
  });
}
const textOf = j => (((j.candidates || [])[0] || {}).content || {}).parts
  ? j.candidates[0].content.parts.filter(p => !p.thought).map(p => p.text || '').join('') : '';

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  // Simple limit: 60 requests per visitor per hour
  const ip = (req.headers['x-forwarded-for'] || 'unknown').split(',')[0];
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter(t => now - t < 3600000);
  if (recent.length >= 60) return res.status(429).json({ error: 'rate_limited' });
  recent.push(now); hits.set(ip, recent);

  const body = req.body || {};
  const messages = (Array.isArray(body.messages) ? body.messages : []).slice(-19).map(m => ({
    role: m.role === 'assistant' ? 'assistant' : 'user',
    content: String(m.content || '').slice(0, 8000)
  }));
  if (!messages.length) return res.status(400).json({ error: 'bad request' });

  const system = GUARD + (typeof body.system === 'string' ? '\n\n' + body.system.slice(0, 2000) : '');
  const maxTokens = body.kind === 'chat' ? 1000 : 3000;

  try {
    if (GEMINI_KEY) {
      const base = 'https://generativelanguage.googleapis.com/v1beta/models/' + GEMINI_MODEL;
      const headers = { 'content-type': 'application/json', 'x-goog-api-key': GEMINI_KEY };
      const payload = geminiBody(system, messages, maxTokens);
      if (body.stream) {
        const r = await fetch(base + ':streamGenerateContent?alt=sse', { method: 'POST', headers, body: payload });
        if (!r.ok) return res.status(r.status).json({ error: (await r.text()).slice(0, 300) });
        res.status(200);
        res.setHeader('content-type', 'text/event-stream');
        res.setHeader('cache-control', 'no-cache');
        const dec = new TextDecoder();
        let buf = '';
        for await (const chunk of r.body) {
          buf += dec.decode(chunk, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop();
          for (const ln of lines) {
            if (!ln.startsWith('data:')) continue;
            try {
              const t = textOf(JSON.parse(ln.slice(5)));
              if (t) res.write('data: ' + JSON.stringify({ type: 'content_block_delta', delta: { text: t } }) + '\n\n');
            } catch (e) {}
          }
        }
        return res.end();
      }
      const r = await fetch(base + ':generateContent', { method: 'POST', headers, body: payload });
      const j = await r.json();
      if (!r.ok) return res.status(r.status).json(j);
      return res.status(200).json({ content: [{ type: 'text', text: textOf(j) }] });
    }

    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-haiku-5-5',
        max_tokens: maxTokens,
        system,
        messages,
        stream: body.stream === true
      })
    });
    if (body.stream) {
      if (!r.ok) return res.status(r.status).json(await r.json());
      res.status(200);
      res.setHeader('content-type', 'text/event-stream');
      res.setHeader('cache-control', 'no-cache');
      for await (const chunk of r.body) res.write(chunk);
      return res.end();
    }
    res.status(r.status).json(await r.json());
  } catch (e) {
    res.status(502).json({ error: 'upstream' });
  }
};
