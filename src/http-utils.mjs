export function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  if (res.headersSent || res.writableEnded) {
    if (!res.writableEnded) res.end();
    return false;
  }
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
  return true;
}

export function sendText(res, status, text) {
  if (res.headersSent || res.writableEnded) {
    if (!res.writableEnded) res.end();
    return false;
  }
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(text);
  return true;
}

function buildBodyTooLargeError(limitBytes) {
  const err = new Error(`Request body too large (limit ${limitBytes} bytes)`);
  err.statusCode = 413;
  return err;
}

export async function readRawBody(req, options = {}) {
  const limitBytes = Number.isFinite(options.limitBytes) ? Number(options.limitBytes) : Number.POSITIVE_INFINITY;
  const chunks = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += piece.length;
    if (totalBytes > limitBytes) throw buildBodyTooLargeError(limitBytes);
    chunks.push(piece);
  }

  return Buffer.concat(chunks);
}

export async function readJsonBody(req, options = {}) {
  const rawBuffer = await readRawBody(req, options);
  const raw = rawBuffer.toString("utf8");
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    const err = new SyntaxError(`Invalid JSON in request body (${raw.length} bytes)`);
    err.statusCode = 400;
    throw err;
  }
}

export function normalizePath(pathname) {
  if (pathname.startsWith("/v1/v1/")) return pathname.slice("/v1".length);
  if (pathname.startsWith("/v1/")) return pathname;
  if (pathname === "/v1") return "/v1";
  if (pathname.startsWith("/models")) return `/v1${pathname}`;
  if (pathname.startsWith("/chat/completions")) return `/v1${pathname}`;
  return pathname;
}

export function writeSse(res, data) {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}
