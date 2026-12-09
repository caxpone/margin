
// Margin AI API
// Uses Gemini when GEMINI_API_KEY is configured.
// Falls back to Claude only when no Gemini key is configured.

const hits = new Map();

const SB = process.env.SUPABASE_URL;
const SBK = process.env.SUPABASE_ANON_KEY;
const GEMINI_KEY = process.env.GEMINI_API_KEY;

// Fixed model: Vercel's GEMINI_MODEL variable cannot override this.
const GEMINI_MODEL = 'gemini-3.5-flash-lite';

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

// Build the Gemini request.
function geminiBody(system, messages, maxTokens) {
  return JSON.stringify({
    systemInstruction: {
      parts: [{ text: system }]
    },
    contents: messages.map(message => ({
      role: message.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: message.content }]
    })),
    generationConfig: {
      maxOutputTokens: maxTokens
    }
  });
}

// Extract generated text from Gemini.
function textOf(data) {
  const parts = data?.candidates?.[0]?.content?.parts || [];

  return parts
    .filter(part => !part.thought)
    .map(part => part.text || '')
    .join('');
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'POST only' });
  }

  // Limit requests per visitor.
  const ip = (req.headers['x-forwarded-for'] || 'unknown')
    .split(',')[0];

  const now = Date.now();

  const recent = (hits.get(ip) || [])
    .filter(time => now - time < 3600000);

  if (recent.length >= 60) {
    return res.status(429).json({ error: 'rate_limited' });
  }

  recent.push(now);
  hits.set(ip, recent);

  const body = req.body || {};

  const messages = (
    Array.isArray(body.messages) ? body.messages : []
  ).slice(-19).map(message => ({
    role: message.role === 'assistant' ? 'assistant' : 'user',
    content: String(message.content || '').slice(0, 8000)
  }));

  if (!messages.length) {
    return res.status(400).json({ error: 'bad request' });
  }

  const system =
    GUARD +
    (typeof body.system === 'string'
      ? '\n\n' + body.system.slice(0, 2000)
      : '');

  const maxTokens = body.kind === 'chat' ? 1000 : 3000;

  try {
    // GEMINI
    if (GEMINI_KEY) {
      const endpoint =
        'https://generativelanguage.googleapis.com/v1beta/models/' +
        GEMINI_MODEL;

      const headers = {
        'Content-Type': 'application/json',
        'x-goog-api-key': GEMINI_KEY
      };

      const payload = geminiBody(system, messages, maxTokens);

      if (body.stream === true) {
        const response = await fetch(
          endpoint + ':streamGenerateContent?alt=sse',
          {
            method: 'POST',
            headers,
            body: payload
          }
        );

        if (!response.ok) {
          const errorText = await response.text();
          return res.status(response.status).json({
            error: errorText.slice(0, 1000)
          });
        }

        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');

        const decoder = new TextDecoder();
        let buffer = '';

        for await (const chunk of response.body) {
          buffer += decoder.decode(chunk, { stream: true });

          const lines = buffer.split('\n');
          buffer = lines.pop();

          for (const line of lines) {
            if (!line.startsWith('data:')) continue;

            try {
              const data = JSON.parse(line.slice(5));
              const text = textOf(data);

              if (text) {
                res.write(
                  'data: ' +
                  JSON.stringify({
                    type: 'content_block_delta',
                    delta: { text }
                  }) +
                  '\n\n'
                );
              }
            } catch (error) {
              // Ignore incomplete streaming chunks.
            }
          }
        }

        return res.end();
      }

      const response = await fetch(
        endpoint + ':generateContent',
        {
          method: 'POST',
          headers,
          body: payload
        }
      );

      const data = await response.json();

      if (!response.ok) {
        return res.status(response.status).json(data);
      }

      return res.status(200).json({
        content: [
          {
            type: 'text',
            text: textOf(data)
          }
        ]
      });
    }

    // CLAUDE FALLBACK (used when no Gemini key is configured)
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
