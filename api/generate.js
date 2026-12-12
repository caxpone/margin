
// Margin AI API
// Uses Claude (Anthropic). Requires ANTHROPIC_API_KEY.

// Daily AI limit per logged-in user, counted in Supabase so it holds across servers.
const DAILY_LIMIT = 60;

const SB = process.env.SUPABASE_URL;
const SBK = process.env.SUPABASE_ANON_KEY;

const GUARD =
  'You are the study helper on Margin, a revision website for AP, GCSE, IGCSE and A Level students. Only help with school study topics and politely decline anything unrelated.';

// Check whether the visitor is logged in.
async function who(req) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');

  if (!token || !SB || !SBK) return null;

  try {
    const response = await fetch(SB + '/auth/v1/user', {
      headers: {
        apikey: SBK,
        Authorization: 'Bearer ' + token
      }
    });

    if (!response.ok) return null;

    return (await response.json()).id || null;
  } catch (error) {
    return null;
  }
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'POST only' });
  }

  // Only logged-in users can use the AI features.
  const uid = await who(req);

  if (!uid) {
    return res.status(401).json({ error: 'login_required' });
  }

  // Daily limit per user, counted in Supabase (see the ai_take function).
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  let allowed = false;
  try {
    const check = await fetch(SB + '/rest/v1/rpc/ai_take', {
      method: 'POST',
      headers: {
        apikey: SBK,
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ daily_limit: DAILY_LIMIT })
    });
    if (!check.ok) return res.status(503).json({ error: 'limit_check_failed' });
    allowed = (await check.json()) === true;
  } catch (error) {
    return res.status(503).json({ error: 'limit_check_failed' });
  }

  if (!allowed) {
    return res.status(429).json({ error: 'rate_limited' });
  }

  const body = req.body || {};

  const messages = (
    Array.isArray(body.messages) ? body.messages : []
  ).slice(-10).map(message => ({
    role: message.role === 'assistant' ? 'assistant' : 'user',
    content: String(message.content || '').slice(0, 2000)
  }));

  if (!messages.length) {
    return res.status(400).json({ error: 'bad request' });
  }

  const system =
    GUARD +
    (typeof body.system === 'string'
      ? '\n\n' + body.system.slice(0, 2000)
      : '');

  // Output caps. Keep these high enough for the visible answer: thinking is turned off below,
  // and a low cap left the reply empty.
  const maxTokens = body.kind === 'chat' ? 1200 : 4000;

  try {
    const response = await fetch(
      'https://api.anthropic.com/v1/messages',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': process.env.ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({
          model: 'claude-haiku-5-5',
          max_tokens: maxTokens,
          thinking: { type: 'disabled' },
          system,
          messages,
          stream: body.stream === true
        })
      }
    );

    if (body.stream === true) {
      if (!response.ok) {
        return res.status(response.status).json(
          await response.json()
        );
      }

      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');

      for await (const chunk of response.body) {
        res.write(chunk);
      }

      return res.end();
    }

    return res.status(response.status).json(
      await response.json()
    );

  } catch (error) {
    console.error('Margin AI error:', error);

    return res.status(502).json({
      error: 'AI provider connection failed'
    });
  }
};
