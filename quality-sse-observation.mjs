/** Ограниченный OpenAI-подобный SSE: только один текстовый choice, без инструментов и сети. */
export function decodeQualitySseBody(bytes) {
  const fail = (reasonCode = 'invalid-stream') => {
    const error = new Error('Поток не соответствует ограниченному контракту');
    error.reasonCode = reasonCode;
    throw error;
  };
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    fail();
  }
  text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!text.endsWith('\n\n')) fail('incomplete-stream');
  const frames = text.split('\n\n');
  if (frames.length > 1024) fail();
  let done = false,
    stopped = false,
    seen = false,
    output = '';
  const models = new Set();
  for (const frame of frames) {
    const data = [];
    for (const line of frame.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      else if (line.startsWith('id:') || line.startsWith('retry:') || line === 'event: message') continue;
      else fail();
    }
    if (!data.length) continue;
    if (done) fail();
    const payload = data.join('\n').trim();
    if (payload === '[DONE]') {
      if (!stopped) fail('incomplete-stream');
      done = true;
      continue;
    }
    let value;
    try {
      value = JSON.parse(payload);
    } catch {
      fail();
    }
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      !Array.isArray(value.choices) ||
      value.choices.length > 1
    )
      fail();
    if (
      typeof value.model === 'string' &&
      value.model.length > 0 &&
      value.model.length <= 512 &&
      !/[\r\n]/.test(value.model)
    )
      models.add(value.model);
    if (!value.choices.length) continue; // usage frame не создаёт текст и физический запрос.
    if (stopped) fail();
    const choice = value.choices[0];
    if (
      !choice ||
      choice.index !== 0 ||
      !choice.delta ||
      typeof choice.delta !== 'object' ||
      Array.isArray(choice.delta) ||
      Object.keys(choice.delta).some((k) => !['role', 'content', 'reasoning_content'].includes(k))
    )
      fail();
    if (choice.delta.role !== undefined && choice.delta.role !== 'assistant') fail();
    if (
      choice.delta.reasoning_content !== undefined &&
      choice.delta.reasoning_content !== null &&
      typeof choice.delta.reasoning_content !== 'string'
    )
      fail();
    if (choice.delta.content !== undefined && choice.delta.content !== null) {
      if (typeof choice.delta.content !== 'string') fail();
      seen = true;
      output += choice.delta.content;
    }
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
      if (choice.finish_reason !== 'stop') fail('truncated-stream');
      stopped = true;
    }
  }
  if (!done || !stopped) fail('incomplete-stream');
  return {
    output: seen ? output : undefined,
    actualModel: models.size === 1 ? [...models][0] : null,
    modelAttributionConflict: models.size > 1,
  };
}
