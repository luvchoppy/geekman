/**
 * 模型客户端：初筛（screen.mjs）与终审（review.mjs）共用一份供应商解析逻辑。
 *
 * 默认走 OpenAI 兼容口的自建中转（REVIEW_BASE_URL + REVIEW_API_KEY），
 * 没配 base url 时回落到 GitHub Models（用 Actions 内置 GITHUB_TOKEN，不额外花钱）。
 * 供应商只是配置，不影响上层提示词。
 */

export function resolveProvider() {
  const name = process.env.REVIEW_PROVIDER
    ?? (process.env.REVIEW_BASE_URL ? 'openai-compatible' : 'github-models');

  if (name === 'openai-compatible') {
    const base = process.env.REVIEW_BASE_URL;
    if (!base) throw new Error('REVIEW_BASE_URL 未配置');
    const key = process.env.REVIEW_API_KEY ?? process.env.OPENAI_API_KEY ?? '';
    if (!key) throw new Error('REVIEW_API_KEY 未配置');
    return {
      kind: 'openai',
      url: base.replace(/\/+$/, '') + '/chat/completions',
      model: process.env.REVIEW_MODEL ?? 'deepseek-v4.1-flash-1017',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    };
  }

  if (name === 'gemini') {
    const model = process.env.REVIEW_MODEL ?? 'gemini-2.5-flash';
    return {
      kind: 'gemini',
      url: `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      headers: { 'content-type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY ?? '' },
      model,
    };
  }

  const presets = {
    'github-models': {
      url: 'https://models.github.ai/inference/chat/completions',
      token: process.env.GITHUB_MODELS_TOKEN ?? process.env.GITHUB_TOKEN,
      model: process.env.REVIEW_MODEL ?? 'openai/gpt-4.1-mini',
    },
    deepseek: {
      url: 'https://api.deepseek.com/chat/completions',
      token: process.env.DEEPSEEK_API_KEY,
      model: process.env.REVIEW_MODEL ?? 'deepseek-chat',
    },
    openai: {
      url: (process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1') + '/chat/completions',
      token: process.env.OPENAI_API_KEY,
      model: process.env.REVIEW_MODEL ?? 'gpt-4o-mini',
    },
  };
  const p = presets[name];
  if (!p) throw new Error(`unknown REVIEW_PROVIDER: ${name}`);
  return {
    kind: 'openai',
    url: p.url,
    model: p.model,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${p.token ?? ''}` },
  };
}

/**
 * 单轮对话。messages 为 [{role, content}]，content 可以是字符串或多模态数组。
 * @returns {Promise<{content: string, finishReason: string}>}
 */
export async function chat(messages, { timeout = 180000, model, temperature = 0.2, maxTokens } = {}) {
  const cfg = resolveProvider();
  const body = cfg.kind === 'gemini'
    ? {
        contents: [{ role: 'user', parts: [{ text: messages.map((m) => m.content).join('\n\n') }] }],
        generationConfig: { temperature, responseMimeType: 'application/json' },
      }
    : {
        model: model ?? cfg.model,
        messages,
        temperature,
        // 该模型带长思维链（reasoning_content），max_tokens 给小了 JSON 会被截断，
        // 表现为整批解析失败、全部条目丢失。
        max_tokens: Number(maxTokens ?? process.env.REVIEW_MAX_TOKENS ?? 16000),
        // 部分托管模型不支持 response_format，硬带会整批 400；靠提示词 + 解析容错兜住
        ...(process.env.REVIEW_JSON_MODE === '1' ? { response_format: { type: 'json_object' } } : {}),
      };

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeout);
  try {
    const res = await fetch(cfg.url, {
      method: 'POST',
      headers: cfg.headers,
      body: JSON.stringify(body),
      signal: ac.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`review provider ${res.status}: ${text.slice(0, 300)}`);
    const data = JSON.parse(text);
    if (cfg.kind === 'gemini') {
      return {
        content: (data.candidates?.[0]?.content?.parts ?? []).map((p) => p.text).join(''),
        finishReason: data.candidates?.[0]?.finishReason ?? '',
      };
    }
    return {
      content: data.choices?.[0]?.message?.content ?? '',
      // length 表示被 max_tokens 截断：该模型思维链很长，JSON 会写一半就断
      finishReason: data.choices?.[0]?.finish_reason ?? '',
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 模型爱在 JSON 前后加解释文字或 markdown 围栏，这里统一剥掉再解析 */
export function parseJsonLoose(raw) {
  if (!raw) throw new Error('empty model output');
  const clean = String(raw).replace(/^```(?:json)?/gm, '').replace(/```$/gm, '').trim();
  try {
    return JSON.parse(clean);
  } catch {
    const objStart = clean.indexOf('{');
    const arrStart = clean.indexOf('[');
    const start = arrStart >= 0 && (objStart < 0 || arrStart < objStart) ? arrStart : objStart;
    const end = Math.max(clean.lastIndexOf('}'), clean.lastIndexOf(']'));
    if (start < 0 || end <= start) throw new Error('model output is not JSON');
    return JSON.parse(clean.slice(start, end + 1));
  }
}