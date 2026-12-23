const ENDPOINT = 'https://api.openai.com/v1/responses';

export function createResponsesClient({ apiKey, fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = {}) {
  if (typeof apiKey !== 'string' || !apiKey) throw new TypeError('apiKey is required');
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');

  return async function createResponse(body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(ENDPOINT, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      if (!response.ok) throw new Error(`Responses API returned HTTP ${response.status}`);
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  };
}
