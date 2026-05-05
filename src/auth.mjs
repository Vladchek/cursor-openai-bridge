function getHeaderValue(req, name) {
  const header = req.headers[name];
  if (typeof header === "string") return header.trim();
  if (Array.isArray(header)) return typeof header[0] === "string" ? header[0].trim() : "";
  return "";
}

function getEnvUpstreamKey() {
  const envKey = process.env.UPSTREAM_API_KEY ?? process.env.OPENAI_API_KEY;
  return envKey ? String(envKey).trim() : null;
}

export function getBearer(req) {
  const header = getHeaderValue(req, "authorization");
  if (header.toLowerCase().startsWith("bearer ")) {
    return header.slice("bearer ".length).trim();
  }
  return getEnvUpstreamKey();
}

function getUpstreamKeyFromHeaders(req) {
  const explicitKey = getHeaderValue(req, "x-upstream-api-key") || getHeaderValue(req, "x-openai-api-key");
  if (explicitKey) return explicitKey;
  const bearer = getHeaderValue(req, "authorization");
  if (bearer.toLowerCase().startsWith("bearer ")) {
    return bearer.slice("bearer ".length).trim();
  }
  return "";
}

export function getUpstreamBearer(req) {
  const envKey = getEnvUpstreamKey();
  if (envKey) return envKey;
  const fromReq = getUpstreamKeyFromHeaders(req);
  return fromReq && String(fromReq).trim() ? String(fromReq).trim() : null;
}

export function isRequestAuthorized(req, config) {
  if (!config.bridgeAuthToken) return true;
  const got = getHeaderValue(req, "authorization");
  if (!got.toLowerCase().startsWith("bearer ")) return false;
  return got.slice("bearer ".length).trim() === config.bridgeAuthToken;
}
