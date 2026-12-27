// Catalog costs are USD per million tokens. Only the public index is fetched;
// account, model IDs, usage records and the bridge URL never leave the app.
import { billingRoute, rateKey } from "./usage-data.mjs";

const providers = new Map([
  ["openai-api", "openai"], ["openai-codex", "openai"],
  ["gemini", "google"], ["google-ai-studio", "google"], ["google-gemini", "google"],
  ["vertex", "google-vertex"], ["vertex-ai", "google-vertex"], ["bedrock", "amazon-bedrock"],
  ["opencode-zen", "opencode"], ["fireworks", "fireworks-ai"], ["together", "togetherai"],
]);
const fields = { input: "input", output: "output", read: "cache_read", write: "cache_write" };

function catalogEntry(row, catalog) {
  const route = billingRoute(row.provider);
  const provider = providers.get(route) ?? route;
  if (!provider || !row.model || !Object.hasOwn(catalog, provider)) return;
  const models = catalog[provider]?.models;
  if (!models) return;
  let id = row.model.trim();
  if (Object.hasOwn(models, id)) return models[id];
  // Do not collapse vendor/model routes to a bare name on aggregators.
  if (["openai", "anthropic", "google"].includes(provider) && id.startsWith(`${provider}/`)) {
    id = id.slice(provider.length + 1);
  }
  // Hermes' extended context picker suffix is not part of the API model ID.
  if (provider === "openai") id = id.replace(/-900k$/, "");
  if (Object.hasOwn(models, id)) return models[id];
}

export function matchRates(rows, catalog) {
  const rates = {};
  for (const row of rows) {
    const cost = catalogEntry(row, catalog)?.cost;
    if (!cost) continue;
    const match = {};
    for (const [field, name] of Object.entries(fields)) {
      if (Number.isFinite(cost[name]) && cost[name] >= 0) match[field] = cost[name];
    }
    if (Object.keys(match).length) rates[rateKey(row)] = match;
  }
  return rates;
}

export async function discoverRates(rows, request = fetch) {
  const response = await request("https://models.dev/api.json", {
    credentials: "omit", referrerPolicy: "no-referrer", redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error("Price catalog unavailable");
  const catalog = await response.json();
  if (!catalog?.openai?.models || typeof catalog.openai.models !== "object") {
    throw new Error("Invalid price catalog");
  }
  return matchRates(rows, catalog);
}
