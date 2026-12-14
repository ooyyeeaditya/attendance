const crypto = require('crypto');

const SALT = Buffer.from('97d92bb9da38cdce4ffc3095645aebcf', 'hex');
const CHECK = Buffer.from('a1338413a33e9795f2366f0c26b5b62e33c7aeaea64aea27fe224b068ceb93a5', 'hex');

function verifyPassword(pw) {
  if (typeof pw !== 'string' || !pw) return false;
  const derived = crypto.pbkdf2Sync(pw, SALT, 600000, 64, 'sha256').subarray(0, 32);
  return crypto.timingSafeEqual(derived, CHECK);
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return JSON.parse(req.body);
  if (Buffer.isBuffer(req.body)) return JSON.parse(req.body.toString('utf8'));
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

function detectProvider(key, hint) {
  if (hint && hint !== 'auto') return hint;
  if (key.startsWith('sk-ant-')) return 'anthropic';
  if (key.startsWith('AIza') || key.startsWith('AQ.')) return 'gemini';
  if (key.startsWith('sk-')) return 'openai';
  return null;
}

function resolveCredentials(req) {
  const clientKey = String(req.headers['x-ai-key'] || '').trim();
  const hint = String(req.headers['x-ai-provider'] || 'auto').trim().toLowerCase();
  if (clientKey) {
    const provider = detectProvider(clientKey, hint);
    if (!provider) {
      return { error: 'Could not detect AI provider from key. Choose Gemini, Claude, or OpenAI.', code: 'BAD_PROVIDER' };
    }
    return { provider, key: clientKey };
  }
  if (process.env.ANTHROPIC_API_KEY) return { provider: 'anthropic', key: process.env.ANTHROPIC_API_KEY.trim() };
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) {
    return { provider: 'gemini', key: (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY).trim() };
  }
  if (process.env.OPENAI_API_KEY) return { provider: 'openai', key: process.env.OPENAI_API_KEY.trim() };
  return {
    error: 'AI API key not configured. Add GEMINI_API_KEY, ANTHROPIC_API_KEY, or OPENAI_API_KEY in Vercel, or paste your key in Settings.',
    code: 'NO_AI_KEY',
  };
}

function extractJson(text) {
  const trimmed = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1));
    }
    throw new Error('Model did not return valid JSON');
  }
}

async function callAnthropic(key, prompt, images) {
  const content = [
    ...images.map((data) => ({
      type: 'image',
      source: { type: 'base64', media_type: 'image/jpeg', data },
    })),
    { type: 'text', text: prompt },
  ];

  const send = async (model) => {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model, max_tokens: 4096, messages: [{ role: 'user', content }] }),
    });
    const data = await res.json().catch(() => ({}));
    return { res, data };
  };

  let model = process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-6';
  let { res, data } = await send(model);

  if (res.status === 404 && !process.env.ANTHROPIC_MODEL) {
    const listRes = await fetch('https://api.anthropic.com/v1/models', {
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    });
    const listData = await listRes.json().catch(() => ({}));
    const candidate = (listData.data || []).find((m) => /sonnet/i.test(m.id)) || (listData.data || [])[0];
    if (candidate?.id) {
      ({ res, data } = await send(candidate.id));
    }
  }

  if (!res.ok) throw new Error(data.error?.message || `Anthropic error (${res.status})`);
  const text = (data.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  return extractJson(text);
}

function rankGeminiModels(models) {
  const excluded = /-(tts|image|audio|live|embedding|customtools|robotics|computer-use)|native-audio|imagen|veo|lyria|aqa/i;
  const usable = (models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => String(m.name || '').replace(/^models\//, ''))
    .filter((name) => /^gemini-/i.test(name) && !excluded.test(name));

  const score = (n) => {
    let s = 0;
    const ver = /(\d+(?:\.\d+)?)/.exec(n);
    if (ver) s += parseFloat(ver[1]) * 100;
    if (/flash-latest$/i.test(n)) s += 280;
    if (/flash/i.test(n) && !/lite/i.test(n)) s += 60;
    else if (/pro/i.test(n)) s += 40;
    else if (/lite/i.test(n)) s += 20;
    if (!/(preview|exp|-\d{3,})/i.test(n)) s += 15;
    return s;
  };

  return [...new Set(usable)].sort((a, b) => score(b) - score(a));
}

async function callGemini(key, prompt, images) {
  const parts = [
    ...images.map((data) => ({ inlineData: { mimeType: 'image/jpeg', data } })),
    { text: prompt },
  ];

  const send = async (model, tc, withJsonMime = true, timeoutMs = 20000) => {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
    const generationConfig = { temperature: 0.1 };
    if (withJsonMime) generationConfig.responseMimeType = 'application/json';
    if (tc) generationConfig.thinkingConfig = tc;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const data = await res.json().catch(() => ({}));
      return { res, data };
    } catch (err) {
      const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      return {
        res: { ok: false, status: isTimeout ? 504 : 502 },
        data: { error: { message: isTimeout ? `${model} timed out` : (err.message || 'Network error') } },
      };
    }
  };

  const retryableError = (res, data) => {
    const msg = String(data.error?.message || '');
    return [404, 429, 503, 504].includes(res.status) || /not enabled|not supported|modality|not found|high demand|overloaded|timed out/i.test(msg);
  };

  const tryOne = async (model, tc, timeoutMs = 20000) => {
    let { res, data } = await send(model, tc, true, timeoutMs);
    if (res.status === 400 && /thinking|budget|level/i.test(String(data.error?.message || ''))) {
      ({ res, data } = await send(model, null, true, timeoutMs));
    }
    if (res.status === 400 && /json|mime/i.test(String(data.error?.message || ''))) {
      ({ res, data } = await send(model, tc, false, timeoutMs));
    }
    return { res, data };
  };

  let res, data;
  if (process.env.GEMINI_MODEL) {
    ({ res, data } = await tryOne(process.env.GEMINI_MODEL, null, 50000));
  } else {
    const preferred = [
      ['gemini-3.5-flash', { thinkingLevel: 'LOW' }],
      ['gemini-3.6-flash', { thinkingLevel: 'LOW' }],
      ['gemini-3.5-flash-lite', { thinkingLevel: 'MINIMAL' }],
      ['gemini-3.1-flash-lite', { thinkingLevel: 'MINIMAL' }],
      ['gemini-2.5-flash', { thinkingBudget: 0 }],
    ];
    for (const [model, tc] of preferred) {
      ({ res, data } = await tryOne(model, tc, 18000));
      if (res.ok || !retryableError(res, data)) break;
    }
    if (!res.ok && retryableError(res, data)) {
      const listRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`);
      const listData = await listRes.json().catch(() => ({}));
      const tried = new Set(preferred.map(([m]) => m));
      const candidates = rankGeminiModels(listData.models).filter((m) => !tried.has(m));
      for (const candidate of candidates.slice(0, 3)) {
        ({ res, data } = await tryOne(candidate, null, 18000));
        if (res.ok || !retryableError(res, data)) break;
      }
    }
  }

  if (!res.ok) throw new Error(data.error?.message || `Gemini error (${res.status})`);
  const text = (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
  return extractJson(text);
}

async function callOpenAI(key, prompt, images) {
  const content = [
    ...images.map((data) => ({
      type: 'image_url',
      image_url: { url: `data:image/jpeg;base64,${data}`, detail: 'high' },
    })),
    { type: 'text', text: prompt },
  ];

  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL || 'gpt-4o',
      messages: [{ role: 'user', content }],
      response_format: { type: 'json_object' },
      temperature: 0.1,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message || `OpenAI error (${res.status})`);
  return extractJson(data.choices?.[0]?.message?.content);
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  if (!verifyPassword(req.headers['x-app-password'])) {
    return res.status(401).json({ error: 'Invalid app password' });
  }

  const creds = resolveCredentials(req);
  if (creds.error) {
    return res.status(400).json({ error: creds.error, code: creds.code });
  }

  let body;
  try {
    body = await readBody(req);
  } catch {
    return res.status(400).json({ error: 'Invalid JSON request body' });
  }

  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (!prompt) {
    return res.status(400).json({ error: 'Missing prompt' });
  }

  const images = Array.isArray(body.images)
    ? body.images
        .filter((x) => typeof x === 'string' && x.length > 0)
        .map((x) => x.replace(/^data:image\/[^;]+;base64,/, ''))
    : [];

  try {
    let result;
    if (creds.provider === 'anthropic') result = await callAnthropic(creds.key, prompt, images);
    else if (creds.provider === 'gemini') result = await callGemini(creds.key, prompt, images);
    else if (creds.provider === 'openai') result = await callOpenAI(creds.key, prompt, images);
    else return res.status(400).json({ error: 'Unsupported provider: ' + creds.provider, code: 'BAD_PROVIDER' });

    return res.status(200).json(result);
  } catch (err) {
    return res.status(502).json({ error: err.message || 'Failed to read attendance sheet' });
  }
};
