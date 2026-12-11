import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export function registerRequestyProvider(pi: ExtensionAPI): void {
  pi.registerProvider("requesty", {
    name: "Requesty",
    baseUrl: "https://router.requesty.ai/v1",
    apiKey: "$REQUESTY_API_KEY",
    api: "openai-completions",
    authHeader: true,
    models: [
      {
        id: "nvidia/nemotron-3-ultra-550b-a55b",
        name: "Requesty: Nemotron 3 Ultra 550B (free)",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1048576,
        maxTokens: 32768,
        compat: { supportsStrictMode: true },
      },
      {
        id: "nvidia/nemotron-3.5-lightning-30b-a3b",
        name: "Requesty: Nemotron 3.5 Lightning (free)",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1048576,
        maxTokens: 32768,
      },
    ],
  });
}

export default function (pi: ExtensionAPI) {
  registerRequestyProvider(pi);
}
