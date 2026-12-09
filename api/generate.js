// Keeps your Anthropic key secret: the website calls this, and this calls Anthropic.
const hits = new Map();
const SB = process.env.SUPABASE_URL, SBK = process.env.SUPABASE_ANON_KEY;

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
const GUARD = 'You are the study helper on Margin, a revision website for AP and GCSE students. Only help with school study topics and politely decline anything unrelated.';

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
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-haiku-5-5',
        max_tokens: body.kind === 'chat' ? 1000 : 3000,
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
