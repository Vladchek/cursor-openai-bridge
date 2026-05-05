import { URL } from "node:url";

function buildUrl(path, baseUrl) {
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return new URL(path, normalizedBase);
}

async function parseFetchResponse(resp) {
  const text = await resp.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // Leave JSON empty when upstream returns plain text.
  }
  return { ok: resp.ok, status: resp.status, text, json };
}

export function createUpstreamClient(config) {
  function summarizePayloadBytes(body) {
    if (body === undefined || body === null) return 0;
    if (typeof body === "string") return Buffer.byteLength(body);
    if (body instanceof ArrayBuffer) return body.byteLength;
    if (Buffer.isBuffer(body)) return body.byteLength;
    return Buffer.byteLength(JSON.stringify(body));
  }

  async function withTimeout(work, timeoutMs) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await work(controller.signal);
    } finally {
      clearTimeout(timeout);
    }
  }

  async function fetchJson(path, { bearer, method = "GET", body } = {}) {
    const headers = { Authorization: `Bearer ${bearer}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";

    const resp = await withTimeout(
      (signal) =>
        fetch(buildUrl(path, config.upstreamBaseUrl), {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal,
        }),
      config.upstreamTimeoutMs,
    );

    return parseFetchResponse(resp);
  }

  async function fetchRaw(path, { bearer, method = "GET", body, headers: extraHeaders } = {}) {
    const headers = { Authorization: `Bearer ${bearer}`, ...(extraHeaders ?? {}) };
    const hasBody = body !== undefined && body !== null;

    if (hasBody && typeof body === "object" && !(body instanceof ArrayBuffer) && !Buffer.isBuffer(body)) {
      headers["Content-Type"] = headers["Content-Type"] ?? "application/json";
    }

    const payload =
      !hasBody
        ? undefined
        : typeof body === "string" || body instanceof ArrayBuffer || Buffer.isBuffer(body)
          ? body
          : JSON.stringify(body);

    return withTimeout(
      (signal) =>
        fetch(buildUrl(path, config.upstreamBaseUrl), {
          method,
          headers,
          body: payload,
          signal,
        }),
      config.upstreamTimeoutMs,
    );
  }

  async function fetchModels(bearer) {
    const resp = await withTimeout(
      (signal) =>
        fetch(buildUrl("v1/models", config.upstreamBaseUrl), {
          method: "GET",
          headers: { Authorization: `Bearer ${bearer}` },
          signal,
        }),
      config.modelsUpstreamTimeoutMs,
    );

    return parseFetchResponse(resp);
  }

  async function fetchEmbeddings(path, body) {
    const baseUrl = config.embeddings.baseUrl;
    if (!baseUrl) {
      return { ok: false, status: 501, text: "Embeddings not configured", json: null };
    }

    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (config.embeddings.apiKey) headers.Authorization = `Bearer ${config.embeddings.apiKey}`;

    const resp = await withTimeout(
      (signal) =>
        fetch(buildUrl(path, baseUrl), {
          method: "POST",
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal,
        }),
      config.upstreamTimeoutMs,
    );

    return parseFetchResponse(resp);
  }

  return {
    fetchEmbeddings,
    fetchJson,
    fetchModels,
    fetchRaw,
    summarizePayloadBytes,
  };
}
