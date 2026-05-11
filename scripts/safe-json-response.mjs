/**
 * Call API endpoints without opaque "Unexpected token '<'" errors.
 * Use when: skill invoke, chat API, or any JSON-only route returns HTML on errors.
 */

function preview(text, max = 240) {
  if (text == null) return '';
  const s = String(text).replace(/\s+/g, ' ').trim();
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

/**
 * @param {Response} response - fetch() Response (body not yet consumed)
 * @returns {Promise<unknown>} Parsed JSON
 */
export async function readJsonResponse(response) {
  const text = await response.text();
  const trimmed = text.trimStart();
  const contentType = response.headers.get('content-type') || '';

  if (!response.ok) {
    const hint = trimmed.startsWith('<')
      ? ' Body is HTML — usually wrong URL, auth/login redirect, or gateway error page (often tied to FAAS 500 upstream).'
      : '';
    throw new Error(
      `HTTP ${response.status} ${response.statusText}.${hint} ` +
        `Content-Type: ${contentType}. Preview: ${preview(trimmed)}`,
    );
  }

  if (trimmed.startsWith('<')) {
    throw new Error(
      `Expected JSON but got HTML (starts with "<"). Check RESMATE_BASE_URL / API host (not the SPA web origin), ` +
        `Auth headers, and path. Content-Type: ${contentType}. Preview: ${preview(trimmed)}`,
    );
  }

  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(
      `JSON.parse failed: ${e?.message ?? e}. Content-Type: ${contentType}. Preview: ${preview(trimmed)}`,
    );
  }
}

/**
 * @param {string} url
 * @param {RequestInit} [options]
 */
export async function fetchJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      Accept: 'application/json',
      ...(options.headers || {}),
    },
  });
  return readJsonResponse(res);
}
