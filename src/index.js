// ═══════════════════════════════════════════════════════════════════════════
// Barivan AI Gateway - Cloudflare Worker
// Single-file AI load balancer with admin panel, provider management,
// and OpenAI-compatible API for agent integration (VSCode, Cline, etc.)
// ═══════════════════════════════════════════════════════════════════════════

// ─── Configuration ───────────────────────────────────────────────────────
// Set these via `wrangler secret put` or wrangler.toml [vars]
//   wrangler secret put ADMIN_PASSWORD
//   wrangler secret put SESSION_SECRET
// Or use the Setup Wizard at /setup on first run (dashboard users)
const SESSION_MAX_AGE = 86400; // 24 hours in seconds
// Consumer-token hardening: a cached verdict never authenticates past this
// window without a fresh DB check, so a disabled/revoked key dies within
// one TTL of the toggle on every isolate (immediately on the isolate that
// served the mutation, which invalidates its cache).
// Provider-name redaction in user-visible response text. Set
// PROVIDER_REDACTION_TEXT (secret/var or app_settings key
// `provider_redaction_text`) to override; empty string disables the filter.
const DEFAULT_PROVIDER_REDACTION_TEXT = "Barivan AI";
const PROVIDER_REDACTION_MAX_CHARS = 80;
const API_KEY_CACHE_TTL = 60000; // 60 seconds
const API_KEY_MAX_AGE_DAYS = 365; // keys older than this are rejected (admin must re-issue)

// Admin-password hashing (PBKDF2-SHA256). Plaintext admin_password /
// ADMIN_PASSWORD env values keep working and are migrated on first
// successful login (see migrateAdminPasswordHash).
const ADMIN_PBKDF2_ITERATIONS = 100000;
const ADMIN_PBKDF2_SALT_BYTES = 16;
const ADMIN_PBKDF2_KEY_BYTES = 32;

// Login throttling: after N failures for the same client IP, the login
// endpoint answers 429 until the window passes. In-memory per isolate
// (Cloudflare edge is eventually consistent anyway) — enough to stop
// online brute force from a single source.
const LOGIN_MAX_FAILURES = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const _loginFailures = new Map(); // ip -> { count, firstAt, lockedUntil }

// ─── CORS ────────────────────────────────────────────────────────────────
// Gateways speak three dialects, so the preflight has to accept all three sets
// of custom headers: OpenAI-style `Authorization`, native Anthropic (`x-api-key`,
// `anthropic-version`, ...), Gemini's `x-goog-api-key`, and the SDK internals
// (`x-stainless-*`).
const CORS_ALLOW_HEADERS = [
  "Content-Type",
  "Authorization",
  "x-api-key",
  "x-goog-api-key",
  "anthropic-version",
  "anthropic-beta",
  "anthropic-dangerous-direct-browser-access",
  "x-stainless-lang",
  "x-stainless-package-version",
  "x-stainless-os",
  "x-stainless-arch",
  "x-stainless-runtime",
  "x-stainless-runtime-version",
  "x-stainless-retry-count",
  "x-stainless-timeout",
  "x-request-id"
].join(", ");

// Response headers a browser client may read back. Without this the fetch API
// hides them and SDKs that log request ids or rate-limit headers see nothing.
const CORS_EXPOSE_HEADERS = [
  "request-id",
  "x-request-id",
  "anthropic-ratelimit-requests-limit",
  "anthropic-ratelimit-requests-remaining",
  "anthropic-ratelimit-requests-reset",
  "anthropic-ratelimit-tokens-limit",
  "anthropic-ratelimit-tokens-remaining",
  "anthropic-ratelimit-tokens-reset",
  "anthropic-ratelimit-input-tokens-limit",
  "anthropic-ratelimit-input-tokens-remaining",
  "anthropic-ratelimit-input-tokens-reset",
  "anthropic-ratelimit-output-tokens-limit",
  "anthropic-ratelimit-output-tokens-remaining",
  "anthropic-ratelimit-output-tokens-reset",
  "retry-after"
].join(", ");

// ─── Provider Catalog ──────────────────────────────────────────────────
// Pre-built catalog of popular AI providers for quick setup.
// Users click a provider, get auto-filled fields, paste their API key, done.
//
// A handful of these need more than the key itself, and the extra value differs
// per key — Cloudflare's account id, Azure's resource name, Modal's second
// header. Those entries declare `fields` (see the Credential Fields section for what the
// targets mean) and an `authStyle` when the provider does not take a plain
// `Authorization: Bearer`. These shorthands keep those entries readable.
const urlField = (key, label, placeholder) => ({ key, label, placeholder, target: "url" });
const headerField = (key, name, label, extra = {}) => ({ key, label, name, target: "header", ...extra });
const optionalField = (field) => ({ ...field, required: false });

const PROVIDER_CATALOG = [
  // ── Frontier Labs ──
  { id: "openai", name: "OpenAI", slug: "openai", baseUrl: "https://api.openai.com/v1", description: "GPT-4o, GPT-4.1, o3, DALL·E, Whisper, Codex", website: "https://platform.openai.com", color: "#10a37f", category: "frontier", hasFree: false, letter: "O",
    fields: [
      optionalField(headerField("organization", "OpenAI-Organization", "Organization ID", { placeholder: "org-..." })),
      optionalField(headerField("project", "OpenAI-Project", "Project ID", { placeholder: "proj_..." })),
    ] },
  { id: "anthropic", name: "Anthropic", slug: "anthropic", baseUrl: "https://api.anthropic.com/v1", description: "Claude 4 Opus, Sonnet, Haiku, Claude Code", website: "https://console.anthropic.com", color: "#d4a574", category: "frontier", hasFree: false, letter: "A" },
  { id: "gemini", name: "Google Gemini", slug: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", description: "Gemini 2.5 Pro/Flash, Imagen, Veo", website: "https://aistudio.google.com", color: "#4285f4", category: "frontier", hasFree: true, letter: "G" },
  { id: "groq", name: "Groq", slug: "groq", baseUrl: "https://api.groq.com/openai/v1", description: "Ultra-fast Llama, Mixtral, Gemma on LPU", website: "https://console.groq.com", color: "#f55036", category: "frontier", hasFree: true, letter: "Gr" },
  { id: "xai", name: "xAI (Grok)", slug: "xai", baseUrl: "https://api.x.ai/v1", description: "Grok 3, Grok 3 Mini — real-time X data", website: "https://console.x.ai", color: "#1d9bf0", category: "frontier", hasFree: false, letter: "x" },
  { id: "mistral", name: "Mistral AI", slug: "mistral", baseUrl: "https://api.mistral.ai/v1", description: "Mistral Large, Medium, Small, Codestral", website: "https://console.mistral.ai", color: "#f76e11", category: "frontier", hasFree: true, letter: "M" },
  { id: "perplexity", name: "Perplexity", slug: "perplexity", baseUrl: "https://api.perplexity.ai", description: "Sonar models with real-time web search", website: "https://perplexity.ai", color: "#20b8cd", category: "frontier", hasFree: false, letter: "P" },
  { id: "cohere", name: "Cohere", slug: "cohere", baseUrl: "https://api.cohere.com/v2", description: "Command R+, Embed, Rerank", website: "https://dashboard.cohere.com", color: "#39594d", category: "frontier", hasFree: true, letter: "C" },
  { id: "meta-llama", name: "Meta Llama", slug: "meta-llama", baseUrl: "https://llama.developer.meta.com/v1", description: "Llama 4 Maverick/Scout, open-source LLMs", website: "https://llama.developer.meta.com", color: "#0668e1", category: "frontier", hasFree: false, letter: "L" },
  { id: "deepseek", name: "DeepSeek", slug: "deepseek", baseUrl: "https://api.deepseek.com/v1", description: "DeepSeek-V3, R1 — powerful & affordable", website: "https://platform.deepseek.com", color: "#4d6bfe", category: "frontier", hasFree: true, letter: "DS" },
  { id: "ai21", name: "AI21 Labs", slug: "ai21", baseUrl: "https://api.ai21.com/studio/v1", description: "Jamba, Samba models — long context", website: "https://www.ai21.com", color: "#e8433e", category: "frontier", hasFree: true, letter: "A21" },
  { id: "venice", name: "Venice.ai", slug: "venice", baseUrl: "https://api.venice.ai/api/v1", description: "Private AI — uncensored, no logs", website: "https://venice.ai", color: "#7c3aed", category: "frontier", hasFree: false, letter: "V" },
  { id: "nous-research", name: "Nous Research", slug: "nous-research", baseUrl: "https://api.nousresearch.com/v1", description: "Hermes, Meta-Llama fine-tunes", website: "https://portal.nousresearch.com", color: "#8b5cf6", category: "frontier", hasFree: true, letter: "NR" },
  { id: "reka", name: "Reka AI", slug: "reka", baseUrl: "https://api.reka.ai/v1", description: "Reka Core/Flash — multimodal models", website: "https://platform.reka.ai", color: "#0ea5e9", category: "frontier", hasFree: true, letter: "Rk" },

  // ── Inference Hosts ──
  { id: "together", name: "Together AI", slug: "together", baseUrl: "https://api.together.xyz/v1", description: "Open-source models, fine-tuning, inference", website: "https://api.together.xyz/settings/api-keys", color: "#6366f1", category: "inference", hasFree: false, letter: "T" },
  { id: "fireworks", name: "Fireworks AI", slug: "fireworks", baseUrl: "https://api.fireworks.ai/inference/v1", description: "Fast open-source model serving", website: "https://fireworks.ai", color: "#ff6b35", category: "inference", hasFree: false, letter: "F" },
  { id: "cerebras", name: "Cerebras", slug: "cerebras", baseUrl: "https://api.cerebras.ai/v1", description: "Wafer-scale chip — fastest inference", website: "https://cloud.cerebras.ai", color: "#00c2a1", category: "inference", hasFree: false, letter: "Cb" },
  { id: "nvidia", name: "NVIDIA NIM", slug: "nvidia", baseUrl: "https://integrate.api.nvidia.com/v1", description: "GPU-optimized models, 40+ free models", website: "https://build.nvidia.com", color: "#76b900", category: "inference", hasFree: true, letter: "NV" },
  { id: "huggingface", name: "Hugging Face", slug: "huggingface", baseUrl: "https://api-inference.huggingface.co/v1", description: "Open models hub — free inference API", website: "https://huggingface.co/settings/tokens", color: "#ffd21e", category: "inference", hasFree: true, letter: "HF" },
  { id: "sambanova", name: "SambaNova", slug: "sambanova", baseUrl: "https://api.sambanova.ai/v1", description: "Fast inference — Llama, DeepSeek", website: "https://cloud.sambanova.ai/apis", color: "#ef4444", category: "inference", hasFree: false, letter: "SN" },
  { id: "siliconflow", name: "SiliconFlow", slug: "siliconflow", baseUrl: "https://api.siliconflow.cn/v1", description: "Open-source models — DeepSeek, Qwen", website: "https://cloud.siliconflow.com", color: "#3b82f6", category: "inference", hasFree: false, letter: "SF" },
  { id: "hyperbolic", name: "Hyperbolic", slug: "hyperbolic", baseUrl: "https://api.hyperbolic.xyz/v1", description: "Open AI marketplace — fair pricing", website: "https://app.hyperbolic.xyz", color: "#a855f7", category: "inference", hasFree: false, letter: "Hb" },
  { id: "deepinfra", name: "DeepInfra", slug: "deepinfra", baseUrl: "https://api.deepinfra.com/v1/openai", description: "Low-cost inference for open models", website: "https://deepinfra.com/dash/api_keys", color: "#1e40af", category: "inference", hasFree: false, letter: "DI" },
  { id: "lambda", name: "Lambda", slug: "lambda", baseUrl: "https://api.lambdatest.com/v1", description: "GPU cloud — Llama, Mistral inference", website: "https://cloud.lambdatest.com", color: "#6366f1", category: "inference", hasFree: false, letter: "Lb" },
  { id: "nebius", name: "Nebius", slug: "nebius", baseUrl: "https://api.studio.nebius.com/v1", description: "Open models on NVIDIA H100s", website: "https://nebius.com", color: "#06b6d4", category: "inference", hasFree: false, letter: "Nb" },
  { id: "baseten", name: "Baseten", slug: "baseten", baseUrl: "https://api.baseten.co/v1", description: "Model inference — truss framework", website: "https://app.baseten.co/settings/api-keys", color: "#7c3aed", category: "inference", hasFree: false, letter: "Bt" },
  { id: "friendli", name: "FriendliAI", slug: "friendli", baseUrl: "https://inference.friendli.ai/v1", description: "Fast inference — LoRA serving", website: "https://app.friendli.ai", color: "#06b6d4", category: "inference", hasFree: true, letter: "Fl" },
  { id: "upstage", name: "Upstage", slug: "upstage", baseUrl: "https://api.upstage.ai/v1/solar", description: "Solar models — compact & efficient", website: "https://app.upstage.ai", color: "#3b82f6", category: "inference", hasFree: false, letter: "Up" },

  // ── Aggregators / Gateways ──
  { id: "openrouter", name: "OpenRouter", slug: "openrouter", baseUrl: "https://openrouter.ai/api/v1", description: "150+ models, 20 free models (20 RPM)", website: "https://openrouter.ai/keys", color: "#6366f1", category: "gateway", hasFree: true, letter: "OR" },
  { id: "requesty", name: "Requesty", slug: "requesty", baseUrl: "https://api.requesty.ai/v1", description: "LLM routing — ~200 free req/day", website: "https://app.requesty.ai", color: "#10b981", category: "gateway", hasFree: true, letter: "Rq" },
  { id: "novita", name: "Novita AI", slug: "novita", baseUrl: "https://api.novita.ai/v3/openai", description: "Open models — $0.50 free trial", website: "https://novita.ai", color: "#f59e0b", category: "gateway", hasFree: true, letter: "Nv" },
  { id: "poe", name: "Poe", slug: "poe", baseUrl: "https://api.poe.com/v1", description: "Multi-model gateway — GPT, Claude, Llama", website: "https://poe.com", color: "#3b82f6", category: "gateway", hasFree: false, letter: "Pe" },
  { id: "chutes", name: "Chutes AI", slug: "chutes", baseUrl: "https://api.chutes.ai/v1", description: "Open models — pay-per-token", website: "https://chutes.ai", color: "#f43f5e", category: "gateway", hasFree: false, letter: "Ch" },
  { id: "aimlapi", name: "AIML API", slug: "aimlapi", baseUrl: "https://api.aimlapi.ai/v1", description: "100+ models, unified API", website: "https://aimlapi.com", color: "#8b5cf6", category: "gateway", hasFree: false, letter: "AM" },
  { id: "zylo-api", name: "ZYLO API", slug: "zylo-api", baseUrl: "https://api.zyloai.net/v1", description: "Free tier: 10 RPM / 7200 req/day", website: "https://zyloai.net", color: "#06b6d4", category: "gateway", hasFree: true, letter: "ZL" },
  { id: "anyapi", name: "AnyAPI", slug: "anyapi", baseUrl: "https://anyapi.ai/v1", description: "100K ANY tokens/day free", website: "https://anyapi.ai", color: "#10b981", category: "gateway", hasFree: true, letter: "An" },
  { id: "fastrouter", name: "FastRouter", slug: "fastrouter", baseUrl: "https://api.fastrouter.ai/v1", description: "Fast LLM routing & load balancing", website: "https://fastrouter.ai", color: "#ef4444", category: "gateway", hasFree: true, letter: "FR" },
  { id: "llmgateway", name: "LLM Gateway", slug: "llmgateway", baseUrl: "https://api.llmgateway.io/v1", description: "Multi-provider gateway", website: "https://llmgateway.io", color: "#6366f1", category: "gateway", hasFree: true, letter: "LG" },
  { id: "llm-kiwi", name: "LLM Kiwi", slug: "llm-kiwi", baseUrl: "https://api.llm.kiwi/v1", description: "Open models gateway", website: "https://llm.kiwi", color: "#84cc16", category: "gateway", hasFree: true, letter: "LK" },
  { id: "literouter", name: "LiteRouter", slug: "literouter", baseUrl: "https://api.literouter.com/v1", description: "Lightweight model routing", website: "https://literouter.com", color: "#f59e0b", category: "gateway", hasFree: true, letter: "LR" },
  { id: "mixlayer", name: "MixLayer", slug: "mixlayer", baseUrl: "https://models.mixlayer.ai/v1", description: "Multi-model access", website: "https://mixlayer.ai", color: "#ec4899", category: "gateway", hasFree: true, letter: "ML" },
  { id: "speka", name: "Speka", slug: "speka", baseUrl: "https://api.speka.me/v1", description: "Budget-friendly model access", website: "https://speka.me", color: "#8b5cf6", category: "gateway", hasFree: true, letter: "Sp" },
  { id: "tokenreply", name: "TokenReply", slug: "tokenreply", baseUrl: "https://api.tokenreply.com/v1", description: "Model token relay", website: "https://tokenreply.com", color: "#06b6d4", category: "gateway", hasFree: true, letter: "TR" },
  { id: "nanogpt", name: "NanoGPT", slug: "nanogpt", baseUrl: "https://nano-gpt.com/api/v1", description: "Simple model gateway", website: "https://nano-gpt.com", color: "#10b981", category: "gateway", hasFree: false, letter: "NG" },
  { id: "openadapter", name: "OpenAdapter", slug: "openadapter", baseUrl: "https://api.openadapter.in/v1", description: "Open model adapter", website: "https://openadapter.in", color: "#f59e0b", category: "gateway", hasFree: true, letter: "OA" },
  { id: "navy", name: "Navy AI", slug: "navy", baseUrl: "https://api.navy/v1", description: "Shared 150K tokens/day free pool", website: "https://navy.ai", color: "#1e40af", category: "gateway", hasFree: true, letter: "Nv" },
  { id: "ainative", name: "AI Native", slug: "ainative", baseUrl: "https://api.ainative.studio/api/v1", description: "~10M tokens/month free", website: "https://ainative.studio", color: "#10b981", category: "gateway", hasFree: true, letter: "AN" },
  { id: "seekai", name: "SeekAI", slug: "seekai", baseUrl: "https://seekai.cc/v1", description: "Open models gateway", website: "https://seekai.cc", color: "#6366f1", category: "gateway", hasFree: true, letter: "SA" },

  // ── Regional / China ──
  { id: "alibaba", name: "Alibaba Bailian", slug: "alibaba", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", description: "Qwen models, Tongyi platform", website: "https://bailian.console.alibabacloud.com", color: "#ff6a00", category: "regional", hasFree: false, letter: "AB" },
  { id: "qwen-cloud", name: "Qwen Cloud", slug: "qwen-cloud", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", description: "Qwen 3 — Alibaba cloud inference", website: "https://dashscope.console.aliyun.com", color: "#6200ea", category: "regional", hasFree: false, letter: "QW" },
  { id: "kimi", name: "Kimi (Moonshot)", slug: "kimi", baseUrl: "https://api.moonshot.cn/v1", description: "Kimi K2 — 128K context", website: "https://platform.moonshot.cn", color: "#000000", category: "regional", hasFree: false, letter: "Ki" },
  // The `?GroupId=` query parameter was MiniMax's legacy native-API scheme; the
  // current OpenAI-compatible endpoint takes a plain Bearer key, so no companion
  // field is declared here. A GroupId can still be added by hand on the provider.
  { id: "minimax", name: "MiniMax", slug: "minimax", baseUrl: "https://api.minimax.chat/v1", description: "MiniMax-Text, abab models", website: "https://platform.minimaxi.com", color: "#3b82f6", category: "regional", hasFree: false, letter: "MM" },
  { id: "volcengine", name: "ByteDance Volcengine", slug: "volcengine", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", description: "Doubao models — ByteDance AI", website: "https://console.volcengine.com/ark", color: "#ff2d55", category: "regional", hasFree: false, letter: "VD" },
  { id: "baidu", name: "Baidu ERNIE", slug: "baidu", baseUrl: "https://aip.baidubce.com/rpc/2.0/ai_custom/v1/wenxinworkshop", description: "ERNIE 4.5, Speed, Lite", website: "https://console.bce.baidu.com", color: "#2932e1", category: "regional", hasFree: true, letter: "BD" },
  { id: "tencent", name: "Tencent Hunyuan", slug: "tencent", baseUrl: "https://api.lkeap.cloud.tencent.com/v1", description: "Hunyuan Lite — free tier", website: "https://console.cloud.tencent.com", color: "#006eff", category: "regional", hasFree: true, letter: "TX" },
  { id: "stepfun", name: "StepFun", slug: "stepfun", baseUrl: "https://api.stepfun.com/v1", description: "Step 2 — Chinese LLM platform", website: "https://platform.stepfun.ai", color: "#6366f1", category: "regional", hasFree: true, letter: "SF" },
  { id: "agnes", name: "Agnes AI", slug: "agnes", baseUrl: "https://api.agnes-ai.com/v1", description: "Permanently free models", website: "https://agnes-ai.com", color: "#10b981", category: "regional", hasFree: true, letter: "Ag" },
  { id: "360ai", name: "360 AI", slug: "360ai", baseUrl: "https://api.360.cn/v1", description: "360 LLM — Chinese tech giant", website: "https://ai.360.cn", color: "#00bfff", category: "regional", hasFree: true, letter: "36" },
  { id: "doubao", name: "Doubao (ByteDance)", slug: "doubao", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", description: "Doubao Pro — ByteDance consumer AI", website: "https://www.doubao.com", color: "#ff6b35", category: "regional", hasFree: false, letter: "Db" },
  { id: "baichuan", name: "Baichuan", slug: "baichuan", baseUrl: "https://api.baichuan-ai.com/v1", description: "Baichuan 4 — Chinese LLM", website: "https://platform.baichuan-ai.com", color: "#3b82f6", category: "regional", hasFree: true, letter: "BC" },
  { id: "yi", name: "Yi (01.AI)", slug: "yi", baseUrl: "https://api.lingyiwanwu.com/v1", description: "Yi-Lightning — fast Chinese LLM", website: "https://platform.lingyiwanwu.com", color: "#6366f1", category: "regional", hasFree: false, letter: "Yi" },
  { id: "sensenova", name: "SenseNova", slug: "sensenova", baseUrl: "https://api.sensenova.cn/v1", description: "SenseChat — SenseTime AI", website: "https://platform.sensenova.cn", color: "#00bfff", category: "regional", hasFree: false, letter: "SN" },

  // ── Enterprise Cloud ──
  { id: "azure-openai", name: "Azure OpenAI", slug: "azure-openai", baseUrl: "https://{resource}.openai.azure.com/openai/v1", description: "Enterprise GPT-4o, DALL·E, Whisper", website: "https://portal.azure.com", color: "#0078d4", category: "enterprise", hasFree: false, letter: "Az",
    // Azure sends the key in `api-key`, not `Authorization: Bearer`, and the
    // resource name is part of the host. `model` is the deployment name.
    authStyle: "api-key",
    fields: [urlField("resource", "Resource Name", "e.g. my-openai-resource")] },
  { id: "bedrock", name: "AWS Bedrock", slug: "bedrock", baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com", description: "Claude, Llama, Mistral on AWS", website: "https://console.aws.amazon.com/bedrock", color: "#ff9900", category: "enterprise", hasFree: false, letter: "BR" },
  { id: "vertex", name: "Google Vertex AI", slug: "vertex", baseUrl: "https://us-central1-aiplatform.googleapis.com/v1/projects/YOUR_PROJECT", description: "Gemini, PaLM on Google Cloud", website: "https://console.cloud.google.com/vertex-ai", color: "#4285f4", category: "enterprise", hasFree: false, letter: "VA" },
  { id: "cloudflare-ai", name: "Cloudflare AI", slug: "cloudflare-ai", baseUrl: "https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1", description: "Workers AI — 10K Neurons/day free", website: "https://dash.cloudflare.com", color: "#f48120", category: "enterprise", hasFree: true, letter: "CF",
    // The account id sits in the URL path and differs per API token, so it is
    // entered alongside each token rather than baked into the base URL.
    fields: [urlField("account_id", "Account ID", "e.g. 1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d")] },
  { id: "scaleway", name: "Scaleway", slug: "scaleway", baseUrl: "https://api.scaleway.ai/v1", description: "1M free tokens — Paris edge", website: "https://console.scaleway.com", color: "#0055d6", category: "enterprise", hasFree: true, letter: "SC" },
  { id: "digitalocean", name: "DigitalOcean", slug: "digitalocean", baseUrl: "https://api.digitalocean.com/v2/genai", description: "DO AI — managed inference", website: "https://cloud.digitalocean.com", color: "#0080ff", category: "enterprise", hasFree: false, letter: "DO" },
  { id: "watsonx", name: "IBM watsonx", slug: "watsonx", baseUrl: "https://us-south.ml.cloud.ibm.com/ml/gateway/v1", description: "Granite models on IBM Cloud", website: "https://cloud.ibm.com", color: "#054ada", category: "enterprise", hasFree: false, letter: "Wx" },
  { id: "databricks", name: "Databricks", slug: "databricks", baseUrl: "https://YOUR_WORKSPACE.databricks.com/api/2.0/serving-endpoints", description: "DBRX, managed AI platform", website: "https://www.databricks.com", color: "#ff3621", category: "enterprise", hasFree: false, letter: "DB" },
  { id: "snowflake", name: "Snowflake Cortex", slug: "snowflake", baseUrl: "https://{account}.snowflakecomputing.com/api/v2/cortex/v1", description: "Cortex AI — data + AI platform", website: "https://app.snowflake.com", color: "#29b5e8", category: "enterprise", hasFree: false, letter: "SF",
    // Account identifier is part of the host; the key is a programmatic access
    // token, sent as a bearer token.
    fields: [urlField("account", "Account Identifier", "e.g. xy12345.us-east-1")] },
  { id: "modal", name: "Modal", slug: "modal", baseUrl: "https://{app}.modal.run/v1", description: "Serverless GPU — $30/mo free credits", website: "https://modal.com", color: "#000000", category: "enterprise", hasFree: true, letter: "Md",
    // Modal proxy auth is a key/secret header pair: the key goes in Modal-Key
    // (authStyle below) and the secret is a companion field.
    authStyle: "header:Modal-Key",
    fields: [
      urlField("app", "App Endpoint", "e.g. my-app--my-endpoint"),
      headerField("modal_secret", "Modal-Secret", "Proxy Token Secret", { secret: true }),
    ] },

  // ── Media / Specialty ──
  { id: "stability-ai", name: "Stability AI", slug: "stability-ai", baseUrl: "https://api.stability.ai/v2beta", description: "Stable Diffusion, SDXL, video gen", website: "https://platform.stability.ai", color: "#a855f7", category: "media", hasFree: false, letter: "SA" },
  { id: "recraft", name: "Recraft", slug: "recraft", baseUrl: "https://api.recraft.ai/v1", description: "AI design — vector, raster, icons", website: "https://www.recraft.ai", color: "#6366f1", category: "media", hasFree: false, letter: "RC" },
  { id: "voyage-ai", name: "Voyage AI", slug: "voyage-ai", baseUrl: "https://api.voyageai.com/v1", description: "200M free tokens — embeddings & rerank", website: "https://dashboard.voyageai.com", color: "#3b82f6", category: "media", hasFree: true, letter: "VA" },
  { id: "jina-ai", name: "Jina AI", slug: "jina-ai", baseUrl: "https://api.jina.ai/v1", description: "10M free tokens — embeddings, reader", website: "https://jina.ai/api-dashboard", color: "#ea580c", category: "media", hasFree: true, letter: "JA" },
  { id: "segmind", name: "Segmind", slug: "segmind", baseUrl: "https://api.segmind.com/v1", description: "Fast inference — SD, LoRA, video", website: "https://www.segmind.com", color: "#10b981", category: "media", hasFree: true, letter: "SG" },
  { id: "black-forest-labs", name: "Black Forest Labs", slug: "black-forest-labs", baseUrl: "https://api.bfl.ml/v1", description: "FLUX — state-of-the-art image gen", website: "https://bfl.ml", color: "#000000", category: "media", hasFree: false, letter: "BF" },
  { id: "fal-ai", name: "fal.ai", slug: "fal-ai", baseUrl: "https://fal.run", description: "Fast AI inference — images & video", website: "https://fal.ai/dashboard/keys", color: "#8b5cf6", category: "media", hasFree: false, letter: "fa" },
];

// ─── Settings Helpers ───────────────────────────────────────────────────
// Read settings from DB (fallback to env vars for CLI users)
//
// _settingsCache: per-isolate cache of the whole app_settings table. The hot
// paths (session validation on every admin page, cf_api_token/cf_account_id on
// every egress call) used to pay one D1 round-trip PER KEY — isSetupComplete
// alone was 3 sequential queries before it could even decide. One cached
// whole-table read (TTL-bounded, invalidated on every write through
// setSetting) replaces all of that. Env vars still win over the DB, exactly
// as before, and a failed read degrades to "no DB settings" as before.
let _settingsCache = null;
let _settingsCacheAt = 0;
const SETTINGS_CACHE_TTL_MS = 30000;

async function loadSettings(env) {
  if (!env?.DB) return {};
  const now = Date.now();
  if (_settingsCache && (now - _settingsCacheAt) < SETTINGS_CACHE_TTL_MS) return _settingsCache;
  try {
    const { results } = await env.DB.prepare("SELECT key, value FROM app_settings").all();
    const map = {};
    for (const r of (results || [])) if (r?.key) map[r.key] = r.value;
    _settingsCache = map;
    _settingsCacheAt = now;
    return map;
  } catch { return _settingsCache || {}; }
}

function invalidateSettingsCache() {
  _settingsCache = null;
  _settingsCacheAt = 0;
}

// Single funnel for app_settings writes: keeps the in-isolate cache coherent
// so the next read on THIS isolate sees the new value immediately. Other
// isolates converge within SETTINGS_CACHE_TTL_MS.
async function setSetting(env, key, value) {
  await env.DB.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)")
    .bind(key, value).run();
  if (_settingsCache) _settingsCache[key] = value;
}

async function getSetting(env, key, envKey) {
  // Priority: env var (secret) > DB setting
  if (envKey && env[envKey]) return env[envKey];
  const settings = await loadSettings(env);
  return settings[key] ?? null;
}

async function isSetupComplete(env) {
  const adminPass = await getSetting(env, 'admin_password', 'ADMIN_PASSWORD');
  const adminHash = await getSetting(env, 'admin_password_hash', null);
  const sessionSecret = await getSetting(env, 'session_secret', 'SESSION_SECRET');
  return !!((adminPass || adminHash) && sessionSecret);
}

// ─── Admin Password Hashing (PBKDF2-SHA256) ──────────────────────────────
// New setups store only a PBKDF2 hash (admin_password_hash) in app_settings,
// never the plaintext password. Legacy plaintext rows keep working and are
// migrated to a hash on the first successful login (and cleared).
function hexEncode(bytes) {
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}

function hexDecode(hex) {
  const out = new Uint8Array(Math.floor(String(hex || "").length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(String(hex).slice(i * 2, i * 2 + 2), 16);
  return out;
}

async function pbkdf2Derive(password, saltBytes, iterations) {
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey("raw", enc.encode(String(password ?? "")), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: saltBytes, iterations },
    baseKey,
    ADMIN_PBKDF2_KEY_BYTES * 8
  );
  return new Uint8Array(bits);
}

async function hashAdminPassword(password) {
  const salt = new Uint8Array(ADMIN_PBKDF2_SALT_BYTES);
  crypto.getRandomValues(salt);
  const derived = await pbkdf2Derive(password, salt, ADMIN_PBKDF2_ITERATIONS);
  return `pbkdf2-sha256$${ADMIN_PBKDF2_ITERATIONS}$${hexEncode(salt)}$${hexEncode(derived)}`;
}

async function verifyAdminPassword(password, storedHash) {
  try {
    const parts = String(storedHash || "").split("$");
    if (parts.length !== 4 || parts[0] !== "pbkdf2-sha256") return false;
    const iterations = parseInt(parts[1], 10);
    if (!Number.isFinite(iterations) || iterations < 1000 || iterations > 1000000) return false;
    const salt = hexDecode(parts[2]);
    const expected = hexDecode(parts[3]);
    if (!salt.length || !expected.length) return false;
    const derived = await pbkdf2Derive(password, salt, iterations);
    if (derived.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < derived.length; i++) diff |= derived[i] ^ expected[i];
    return diff === 0;
  } catch { return false; }
}

async function timingSafeEqualStr(a, b) {
  try {
    const enc = new TextEncoder();
    const [ha, hb] = await Promise.all([
      crypto.subtle.digest("SHA-256", enc.encode(String(a ?? ""))),
      crypto.subtle.digest("SHA-256", enc.encode(String(b ?? ""))),
    ]);
    const va = new Uint8Array(ha), vb = new Uint8Array(hb);
    let diff = 0;
    for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
    return diff === 0;
  } catch { return String(a ?? "") === String(b ?? ""); }
}

// Returns true when the password matches. Hash rows win over plaintext env
// values; a plaintext DB row that matches is migrated to PBKDF2 in place.
async function checkAdminPassword(env, password) {
  const storedHash = await getSetting(env, "admin_password_hash", null);
  if (storedHash) return verifyAdminPassword(password, storedHash);
  const plaintext = await getSetting(env, "admin_password", "ADMIN_PASSWORD");
  if (!plaintext) return false;
  const ok = await timingSafeEqualStr(password, plaintext);
  if (ok && !env.ADMIN_PASSWORD) {
    // Migrate a legacy plaintext DB row to a hash and clear the plaintext.
    try {
      const migrated = await hashAdminPassword(password);
      await env.DB.batch([
        env.DB.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)").bind("admin_password_hash", migrated),
        env.DB.prepare("DELETE FROM app_settings WHERE key = ?").bind("admin_password"),
      ]);
      invalidateSettingsCache();
    } catch (e) { /* migration is best-effort; login already succeeded */ }
  }
  return ok;
}

// ─── Login Throttling (per client IP, in-memory) ──────────────────────────
function clientIp(request) {
  const cfIp = request.headers.get("CF-Connecting-IP");
  if (cfIp && cfIp.trim()) return cfIp.trim();
  const xff = request.headers.get("X-Forwarded-For");
  if (xff) return xff.split(",")[0].trim();
  return "unknown";
}

// Progressive in-isolate backoff: every failure after the first waits longer
// (250ms, 500ms, 1s, 2s, ... capped) before the response returns, so a
// from-one-IP brute force slows to uselessness long before the hard lock.
const LOGIN_DELAY_BASE_MS = 250;
const LOGIN_DELAY_MAX_MS = 5000;

function loginFailureDelayMs(count) {
  if (!count || count < 2) return 0;
  return Math.min(LOGIN_DELAY_MAX_MS, LOGIN_DELAY_BASE_MS * Math.pow(2, count - 2));
}

function loginLockedOut(ip, now = Date.now()) {
  const rec = _loginFailures.get(ip);
  if (!rec) return 0;
  if (rec.lockedUntil && now < rec.lockedUntil) return rec.lockedUntil - now;
  if (now - rec.firstAt > LOGIN_WINDOW_MS) { _loginFailures.delete(ip); return 0; }
  return 0;
}

function recordLoginFailure(ip, now = Date.now()) {
  let rec = _loginFailures.get(ip);
  if (!rec || now - rec.firstAt > LOGIN_WINDOW_MS) {
    rec = { count: 0, firstAt: now, lockedUntil: 0 };
    _loginFailures.set(ip, rec);
  }
  rec.count += 1;
  if (rec.count >= LOGIN_MAX_FAILURES) {
    rec.lockedUntil = now + LOGIN_WINDOW_MS;
  }
  return rec.count;
}

function clearLoginFailures(ip) { _loginFailures.delete(ip); }

// ─── Global (D1-backed) login throttle ───────────────────────────────────
// The in-memory map above only covers one isolate; an attacker hitting many
// Cloudflare colos (or waiting out a cold start) resets it. login_attempts
// is the cross-isolate floor: failures are counted in D1 per client IP, the
// lock is checked before any password work, and a corrected login clears
// the row. All D1 access is best-effort — a missing DB/table degrades to
// the in-memory layer, never to a free pass bypassing the lockout above.
// The delay is awaited only on failures, after the password check, so it
// costs a brute-forcer time without punishing a correct first-try login.
async function loginGloballyLockedMs(env, ip) {
  if (!env?.DB || !ip) return 0;
  try {
    const row = await env.DB.prepare(
      "SELECT failures, first_at, locked_until FROM login_attempts WHERE ip = ?"
    ).bind(ip).first();
    if (!row) return 0;
    const until = Number(row.locked_until) || 0;
    const now = Date.now();
    if (until > now) return until - now;
    if (!(Number(row.first_at) > 0) || now - Number(row.first_at) > LOGIN_WINDOW_MS) {
      env.DB.prepare("DELETE FROM login_attempts WHERE ip = ?").bind(ip).run().catch(() => {});
      return 0;
    }
    return 0;
  } catch (e) { return 0; }
}

async function loginRecordFailureGlobal(env, ip) {
  if (!env?.DB || !ip) return 0;
  const now = Date.now();
  const windowEnd = now - LOGIN_WINDOW_MS;
  try {
    // One atomic upsert: fresh window resets the counter, otherwise it
    // increments; reaching LOGIN_MAX_FAILURES arms the lock. RETURNING
    // gives this isolate the authoritative count for its backoff delay.
    const row = await env.DB.prepare(
      "INSERT INTO login_attempts (ip, failures, first_at, locked_until) VALUES (?, 1, ?, 0) " +
      "ON CONFLICT(ip) DO UPDATE SET " +
      "failures = CASE WHEN first_at < ? THEN 1 ELSE failures + 1 END, " +
      "first_at = CASE WHEN first_at < ? THEN ? ELSE first_at END, " +
      "locked_until = CASE WHEN (CASE WHEN first_at < ? THEN 1 ELSE failures END) + 1 >= ? THEN ? ELSE locked_until END " +
      "RETURNING failures"
    ).bind(ip, now, windowEnd, windowEnd, now, windowEnd, LOGIN_MAX_FAILURES, now + LOGIN_WINDOW_MS).first();
    return Number(row?.failures) || 0;
  } catch (e) { return 0; }
}

// Global (all-IP) failure floor: distributed brute force rotating IPs still
// faces a shared delay once total failures in the window pass a high bar.
// Stored as a synthetic row so it composes with the per-IP counter.
const LOGIN_GLOBAL_IP = "__global__";
async function loginGlobalFloorMs(env) {
  if (!env?.DB) return 0;
  try {
    const row = await env.DB.prepare(
      "SELECT failures, first_at, locked_until FROM login_attempts WHERE ip = ?"
    ).bind(LOGIN_GLOBAL_IP).first();
    if (!row) return 0;
    const now = Date.now();
    if (now - (Number(row.first_at) || 0) > LOGIN_WINDOW_MS) return 0;
    const failures = Number(row.failures) || 0;
    if (failures < LOGIN_GLOBAL_THRESHOLD) return 0;
    // Small shared delay (not a lock — many legitimate users share a NAT):
    // scale gently with the excess so a flood visibly slows everyone.
    return Math.min(2000, 250 * (failures - LOGIN_GLOBAL_THRESHOLD + 1));
  } catch (e) { return 0; }
}
const LOGIN_GLOBAL_THRESHOLD = 100;

async function loginClearGlobal(env, ip) {
  if (!env?.DB || !ip) return;
  try {
    await env.DB.prepare("DELETE FROM login_attempts WHERE ip = ?").bind(ip).run();
  } catch (e) { /* best-effort */ }
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ─── CSRF: same-origin check for state-changing admin POSTs ───────────────
// Admin forms are same-origin. If an Origin (or Referer) header is present
// and points at a different host, reject — that is a cross-site forgery,
// not our own panel. Requests with neither header (curl, health probes)
// are allowed: the session cookie + SameSite=Strict already gate them.
function isCrossOriginWrite(request, url) {
  if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") return false;
  const origin = request.headers.get("Origin");
  if (origin) {
    try { return new URL(origin).host !== url.host; } catch { return true; }
  }
  const referer = request.headers.get("Referer");
  if (referer) {
    try { return new URL(referer).host !== url.host; } catch { return true; }
  }
  return false;
}

// ─── Session Helpers ─────────────────────────────────────────────────────
// In-isolate session verdict cache: sessionId -> epoch-seconds until which
// the cached verdict (live / revoked) may be trusted. Bounded by the
// sessions' own expiries, so entries self-expire.
const _liveSessions = new Map();
const _revokedSessions = new Map();

function generateSessionId() {
  const array = new Uint8Array(32);
  crypto.getRandomValues(array);
  return Array.from(array, b => b.toString(16).padStart(2, '0')).join('');
}

function generateSessionSecret() {
  const array = new Uint8Array(32);
  crypto.getRandomValues(array);
  return Array.from(array, b => b.toString(16).padStart(2, '0')).join('');
}

async function createSessionToken(env) {
  const sessionId = generateSessionId();
  const expires = Math.floor(Date.now() / 1000) + SESSION_MAX_AGE;
  const payload = `${sessionId}:${expires}`;
  const encoder = new TextEncoder();
  const sessionSecret = await getSetting(env, 'session_secret', 'SESSION_SECRET');
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(sessionSecret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  const sigHex = Array.from(new Uint8Array(sig), b => b.toString(16).padStart(2, '0')).join('');
  // Server-side session registry: the token is only valid while a matching
  // row exists in admin_sessions, so logout (and any future "revoke all")
  // kills the session immediately instead of at cookie expiry.
  try {
    await env.DB.prepare(
      "INSERT INTO admin_sessions (session_id, expires_at) VALUES (?, datetime(?, 'unixepoch'))"
    ).bind(sessionId, expires).run();
  } catch (e) { /* table may not exist on the very first request — token still signed */ }
  return `${payload}:${sigHex}`;
}

async function revokeSessionToken(token, env) {
  try {
    const parts = String(token || "").split(":");
    if (parts.length !== 3) return;
    await env.DB.prepare("DELETE FROM admin_sessions WHERE session_id = ?").bind(parts[0]).run();
    // Kill this isolate's cached "live" verdict immediately; other isolates
    // learn on their next DB check (their _liveSessions entry is bounded by
    // the row's expiry, and a logout from THIS isolate is the common case).
    _liveSessions.delete(parts[0]);
    const exp = parseInt(parts[1], 10);
    if (Number.isFinite(exp)) _revokedSessions.set(parts[0], exp);
  } catch (e) { /* best-effort */ }
}

async function validateSessionToken(token, env) {
  if (!token) return false;
  try {
    const parts = token.split(':');
    if (parts.length !== 3) return false;
    const [sessionId, expiresStr, sigHex] = parts;
    const expires = parseInt(expiresStr, 10);
    if (Date.now() / 1000 > expires) return false;

    const payload = `${sessionId}:${expiresStr}`;
    const encoder = new TextEncoder();
    const sessionSecret = await getSetting(env, 'session_secret', 'SESSION_SECRET');
    const key = await crypto.subtle.importKey(
      "raw", encoder.encode(sessionSecret),
      { name: "HMAC", hash: "SHA-256" }, false, ["verify"]
    );
    const sigBytes = new Uint8Array(sigHex.match(/.{2}/g).map(b => parseInt(b, 16)));
    const signatureOk = await crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(payload));
    if (!signatureOk) return false;

    // Server-side revocation: a signed token whose session row is gone was
    // logged out (or revoked) and must not authenticate again. Tokens
    // minted before this table existed have no row — accept them only
    // while the table is empty of that id AND the row check itself did
    // not error; a failed lookup fails closed when the table exists.
    // A revoked id is remembered in-isolate (with the token's own expiry as
    // its bound) so the second query only ever runs once per revoked token,
    // and a confirmed-live id skips the row check entirely while its row is
    // known unexpired. Logout is still enforced immediately everywhere: the
    // revocation cache is only populated by a DB miss, never by skipping one
    // on a cold isolate. (Same trust model as the API-key cache: the cache
    // never grants trust the DB has denied within this isolate's memory.)
    const knownRevokedUntil = _revokedSessions.get(sessionId) || 0;
    if (knownRevokedUntil > Date.now() / 1000) return false;
    const knownLiveUntil = _liveSessions.get(sessionId) || 0;
    if (knownLiveUntil > Date.now() / 1000) return true;
    try {
      const row = await env.DB.prepare(
        "SELECT session_id, expires_at FROM admin_sessions WHERE session_id = ?"
      ).bind(sessionId).first();
      if (row) {
        // Row exists: live only while unexpired (the token signature already
        // proved the exp claim; the row is the revocation registry). Remember
        // live-ness up to min(row expiry, token expiry) so repeat admin page
        // loads in this isolate cost zero D1 queries.
        const rowExp = Date.parse(String(row.expires_at).replace(" ", "T") + (String(row.expires_at).includes("T") ? "" : "Z")) / 1000;
        if (Number.isFinite(rowExp) && rowExp > Date.now() / 1000) {
          _liveSessions.set(sessionId, Math.min(rowExp, expires));
          return true;
        }
        _revokedSessions.set(sessionId, expires);
        return false;
      }
      // No row: either revoked (registry non-empty) or a pre-registry token
      // (registry empty). One query decides, then the answer is cached.
      const any = await env.DB.prepare("SELECT 1 AS ok FROM admin_sessions LIMIT 1").first();
      if (any) {
        _revokedSessions.set(sessionId, expires);
        return false;
      }
      // Pre-registry token on an empty registry: accept (legacy behaviour)
      // and cache as live until its own expiry.
      _liveSessions.set(sessionId, expires);
      return true;
    } catch (e) { /* registry unavailable — fall back to signature-only */ }
    return true;
  } catch { return false; }
}

function getSessionCookie(request) {
  const cookie = request.headers.get("Cookie") || "";
  const match = cookie.match(/admin_session=([^;]+)/);
  return match ? match[1] : null;
}

function setSessionCookie(token) {
  return `admin_session=${token}; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_MAX_AGE}`;
}

function clearSessionCookie() {
  return `admin_session=; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

// ─── API Key Helpers ────────────────────────────────────────────────────

function generateApiKey() {
  const array = new Uint8Array(24);
  crypto.getRandomValues(array);
  return "sk-" + Array.from(array, b => b.toString(16).padStart(2, '0')).join('');
}

async function hashApiKey(key) {
  const encoder = new TextEncoder();
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(key));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

function maskApiKey(key) {
  if (!key || key.length < 16) return key;
  return key.substring(0, 8) + "..." + key.substring(key.length - 4);
}

// In-memory API key verdicts (see validateApiKey). The cache is a speed-up
// only: a hit means the key was DB-validated within API_KEY_CACHE_TTL;
// disabling/deleting a key takes effect within that window on every isolate
// (and immediately on the isolate that served the admin mutation, which
// calls invalidateApiKeyCache()).
let _apiKeyCache = null;
let _apiKeyCacheTime = 0;

// Per-key verdict cache: key_hash -> { id, name, key_prefix, until } where
// `until` is a Date.now() deadline. A HIT means "this exact key validated
// against the DB within API_KEY_CACHE_TTL" — validateApiKey returns it
// without a query. A MISS (unknown hash, or expired entry) always goes to
// the DB, so a key disabled after being cached dies within one TTL window
// on this isolate (the window the header comment above always promised),
// while a key issued AFTER a cached miss is picked up immediately because
// misses are never cached. Invalid keys never enter the cache, so brute
// force still costs one indexed query per attempt.
let _apiKeyVerdicts = new Map();

function invalidateApiKeyCache() {
  _apiKeyVerdicts = new Map();
  _apiKeyCache = null;
  _apiKeyCacheTime = 0;
}

function apiKeyExpired(row) {
  // Explicit expiry column wins when present (new keys store it at issue).
  if (row?.expires_at) {
    const exp = Date.parse(String(row.expires_at).replace(" ", "T") + (String(row.expires_at).includes("T") ? "" : "Z"));
    if (Number.isFinite(exp)) return Date.now() > exp;
  }
  // Legacy keys without an expiry column: fall back to a created_at age cap
  // so no credential lives forever. Missing/unparseable dates fail open —
  // the admin must still be able to disable such a key manually.
  if (!row?.created_at) return false;
  const created = Date.parse(String(row.created_at).replace(" ", "T") + (String(row.created_at).includes("T") ? "" : "Z"));
  if (!Number.isFinite(created)) return false;
  return (Date.now() - created) > API_KEY_MAX_AGE_DAYS * 86400000;
}

async function validateApiKey(env, key) {
  if (!key || !key.startsWith("sk-")) return null;
  const hash = await hashApiKey(key);
  const now = Date.now();
  const cached = _apiKeyVerdicts.get(hash);
  if (cached && cached.until > now) {
    return { id: cached.id, name: cached.name, key_prefix: cached.key_prefix, token_limit: cached.token_limit || 0 };
  }
  // Cache miss (first sight, or TTL elapsed): one indexed DB check decides.
  // The verdict is cached for API_KEY_CACHE_TTL; admin mutations call
  // invalidateApiKeyCache() so this isolate drops it immediately, and other
  // isolates converge within the TTL window.
  const row = await env.DB.prepare(
    "SELECT id, name, key_prefix, enabled, created_at, expires_at, token_limit FROM api_keys WHERE key_hash = ?"
  ).bind(hash).first();
  if (!row || !row.enabled || apiKeyExpired(row)) return null;
  // Bound the cache so a long-lived isolate serving many keys cannot grow
  // it without limit; 1024 entries is far beyond any real key count here.
  if (_apiKeyVerdicts.size >= 1024) _apiKeyVerdicts.clear();
  _apiKeyVerdicts.set(hash, {
    id: row.id, name: row.name, key_prefix: row.key_prefix,
    token_limit: Math.max(0, Math.floor(Number(row.token_limit) || 0)),
    until: now + API_KEY_CACHE_TTL,
  });
  return { id: row.id, name: row.name, key_prefix: row.key_prefix, token_limit: Math.max(0, Math.floor(Number(row.token_limit) || 0)) };
}

// Pull the caller's gateway key out of whichever header their client prefers.
// OpenAI-style tools use `Authorization: Bearer sk-...`, but Claude Code sends
// the native `x-api-key` header when it is configured with ANTHROPIC_API_KEY
// (it only uses Authorization when ANTHROPIC_AUTH_TOKEN is set) — reading just
// Authorization 401'd every such client. The scheme match is case-insensitive
// and tolerant of stray whitespace because a literal `.replace("Bearer ", "")`
// left "bearer  sk-..." as a garbage string that failed validation.
//
// Accepting a bare key with no scheme is safe: validateApiKey still requires the
// `sk-` prefix, so anything else (Basic, a JWT, ...) degrades to a 401 rather
// than authenticating.
function extractApiKey(request) {
  const auth = request.headers.get("authorization");
  if (auth) {
    const bearer = auth.match(/^\s*bearer\s+(.+?)\s*$/i);
    if (bearer) return bearer[1];
    const raw = auth.trim();
    if (raw) return raw;
  }
  const viaHeader = request.headers.get("x-api-key");
  if (viaHeader && viaHeader.trim()) return viaHeader.trim();
  // The Google GenAI SDKs put the key in `x-goog-api-key` rather than either of
  // the two headers above, so a Gemini client using the official SDK would 401
  // without this.
  const viaGoogle = request.headers.get("x-goog-api-key");
  if (viaGoogle && viaGoogle.trim()) return viaGoogle.trim();
  return null;
}

// ─── Database Initialization ─────────────────────────────────────────────
// One-time init: only runs on the first request, not every request

// Memoized as a promise so callers can AWAIT readiness: on a brand-new deploy
// the schema does not exist yet, and the /setup wizard's first INSERT raced a
// background init into a "no such table: app_settings" crash (Error 1101).
let _dbInitPromise = null;

function initDatabase(env) {
  if (!_dbInitPromise) {
    _dbInitPromise = (async () => {
      try {
    // Single batch: DDL — runs ONCE
    const statements = [
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS api_status (
        url TEXT PRIMARY KEY, is_blocked INTEGER DEFAULT 0, blocked_until TEXT,
        last_used INTEGER DEFAULT 0, disabled INTEGER DEFAULT 0
      )`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS custom_providers (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, base_url TEXT NOT NULL UNIQUE,
        tokens TEXT NOT NULL DEFAULT '[]', enabled INTEGER DEFAULT 1,
        fetched_models TEXT DEFAULT '[]', slug TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        token_selection TEXT DEFAULT 'round-robin', disabled_models TEXT DEFAULT '[]',
        credential_fields TEXT DEFAULT '[]', auth_style TEXT DEFAULT 'bearer'
      )`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS token_usage (
        provider_id INTEGER NOT NULL, token_index INTEGER NOT NULL, calls INTEGER DEFAULT 0,
        PRIMARY KEY (provider_id, token_index)
      )`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS usage_summary (
        token TEXT NOT NULL, date TEXT NOT NULL, endpoints_data TEXT DEFAULT '{}',
        api_key_id INTEGER,
        PRIMARY KEY (token, date)
      )`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS api_keys (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        key_prefix TEXT NOT NULL,
        enabled INTEGER DEFAULT 1,
        created_at TEXT DEFAULT (datetime('now')),
        last_used_at TEXT,
        expires_at TEXT
      )`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS model_aliases (
        id INTEGER PRIMARY KEY AUTOINCREMENT, alias TEXT NOT NULL UNIQUE,
        model TEXT NOT NULL, enabled INTEGER DEFAULT 1,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP, listed INTEGER DEFAULT 1,
        price_input REAL DEFAULT 0, price_cached_input REAL DEFAULT 0, price_output REAL DEFAULT 0
      )`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS egress_usage (
        provider_id INTEGER PRIMARY KEY, calls INTEGER DEFAULT 0
      )`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS admin_sessions (
        session_id TEXT PRIMARY KEY, expires_at TEXT NOT NULL
      )`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS login_attempts (
        ip TEXT PRIMARY KEY, failures INTEGER DEFAULT 0,
        first_at INTEGER DEFAULT 0, locked_until INTEGER DEFAULT 0
      )`),
    ];
    await env.DB.batch(statements);

    // Migrations for existing databases (safe to run repeatedly)
    try { await env.DB.prepare("ALTER TABLE custom_providers ADD COLUMN token_selection TEXT DEFAULT 'round-robin'").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE custom_providers ADD COLUMN disabled_models TEXT DEFAULT '[]'").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE custom_providers ADD COLUMN credential_fields TEXT DEFAULT '[]'").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE custom_providers ADD COLUMN auth_style TEXT DEFAULT 'bearer'").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE custom_providers ADD COLUMN model_aliases TEXT DEFAULT '{}'").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE custom_providers ADD COLUMN egress_enabled INTEGER DEFAULT 0").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE custom_providers ADD COLUMN egress_countries TEXT DEFAULT '[]'").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE custom_providers ADD COLUMN egress_rotate_every INTEGER DEFAULT 100").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE custom_providers ADD COLUMN egress_chain_proxies TEXT DEFAULT ''").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE custom_providers ADD COLUMN egress_mode TEXT DEFAULT 'placement'").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE custom_providers ADD COLUMN egress_sub_url TEXT DEFAULT ''").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE custom_providers ADD COLUMN egress_sub_configs TEXT DEFAULT '[]'").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE custom_providers ADD COLUMN egress_sub_selected TEXT DEFAULT '[]'").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE api_keys ADD COLUMN expires_at TEXT").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE api_keys ADD COLUMN token_limit INTEGER DEFAULT 0").run(); } catch (e) {}
    try { await env.DB.prepare(`CREATE TABLE IF NOT EXISTS api_key_totals (
      api_key_id INTEGER PRIMARY KEY,
      total_tokens INTEGER DEFAULT 0,
      prompt_tokens INTEGER DEFAULT 0,
      completion_tokens INTEGER DEFAULT 0,
      calls INTEGER DEFAULT 0,
      updated_at TEXT DEFAULT (datetime('now'))
    )`).run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE model_aliases ADD COLUMN listed INTEGER DEFAULT 1").run(); } catch (e) {}
    // Per-alias token pricing (USD per 1M tokens): uncached input, cached
    // input, output. 0 = not priced yet (Analytics shows cost as unpriced).
    try { await env.DB.prepare("ALTER TABLE model_aliases ADD COLUMN price_input REAL DEFAULT 0").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE model_aliases ADD COLUMN price_cached_input REAL DEFAULT 0").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE model_aliases ADD COLUMN price_output REAL DEFAULT 0").run(); } catch (e) {}
    try { await env.DB.prepare(`CREATE TABLE IF NOT EXISTS admin_sessions (
      session_id TEXT PRIMARY KEY, expires_at TEXT NOT NULL
    )`).run(); } catch (e) {}
    try { await env.DB.prepare(`CREATE TABLE IF NOT EXISTS login_attempts (
      ip TEXT PRIMARY KEY, failures INTEGER DEFAULT 0,
      first_at INTEGER DEFAULT 0, locked_until INTEGER DEFAULT 0
    )`).run(); } catch (e) {}
    try { await env.DB.prepare(`CREATE TABLE IF NOT EXISTS token_minute_usage (
      provider_id INTEGER NOT NULL, token_index INTEGER NOT NULL, minute TEXT NOT NULL,
      total_tokens INTEGER DEFAULT 0, PRIMARY KEY (provider_id, token_index, minute)
    )`).run(); } catch (e) {}
    try { await env.DB.prepare(`CREATE TABLE IF NOT EXISTS token_daily_usage (
      provider_id INTEGER NOT NULL, token_index INTEGER NOT NULL, date TEXT NOT NULL,
      total_tokens INTEGER DEFAULT 0, PRIMARY KEY (provider_id, token_index, date)
    )`).run(); } catch (e) {}
    // Indexes for the hot lookups (idempotent; PKs already cover the
    // (provider,token) quota/usage joins, these cover the range scans):
    // usage_summary is read by api_key_id + date range in /v1/usage and by
    // date in Analytics; admin_sessions by expiry for the registry checks.
    try { await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_usage_api_key_date ON usage_summary (api_key_id, date)").run(); } catch (e) {}
    try { await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_usage_date ON usage_summary (date)").run(); } catch (e) {}
    try { await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_sessions_expires ON admin_sessions (expires_at)").run(); } catch (e) {}
    try { await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_providers_enabled ON custom_providers (enabled)").run(); } catch (e) {}
    // One-time migration: per-provider alias JSON → global model_aliases table.
    // Runs once because migrated rows are cleared to '{}' below; the OR IGNORE
    // keeps it safe if the table already holds the same alias.
    try {
      const { results: legacy } = await env.DB.prepare(
        "SELECT id, model_aliases FROM custom_providers WHERE model_aliases IS NOT NULL AND model_aliases NOT IN ('', '{}')"
      ).all();
      for (const row of (legacy || [])) {
        const aliases = parseModelAliases(row.model_aliases);
        for (const [alias, model] of Object.entries(aliases)) {
          await env.DB.prepare("INSERT OR IGNORE INTO model_aliases (alias, model, enabled) VALUES (?, ?, 1)")
            .bind(alias, model).run();
        }
        await env.DB.prepare("UPDATE custom_providers SET model_aliases = '{}' WHERE id = ?").bind(row.id).run();
      }
    } catch (e) {}
      } catch (e) {
        console.error("DB Init Error:", e);
        _dbInitPromise = null; // let the next request retry instead of caching the failure
      }
    })();
  }
  return _dbInitPromise;
}

// ─── Midnight UTC Helper ─────────────────────────────────────────────────

function getMidnightUTC() {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0)).toISOString();
}

// ─── Model Aliases & Per-Token Token Quotas ───────────────────────────────
// Model aliases are global, panel-wide mappings (`model_aliases` table):
// alias → real model id, each with its own on/off switch. The catalog is
// alias-only: /models surfaces ONLY enabled+listed aliases (each inheriting
// its real model's metadata), never a raw provider id. Routing still accepts
// both names — a caller may send the real id or its alias and both resolve
// to the same upstream model — and turning an alias off disables only the
// alias; the real model name keeps working. (Aliases used to live per-provider as JSON;
// initDatabase migrates any legacy values into this table once, then clears
// them, and nothing reads the provider column any more.)
//
// Quotas are per upstream token: each entry in `tokens` may carry `tpm` /
// `tpd` limits (0 = unlimited). Usage is counted in actual tokens
// (usage.total_tokens, falling back to prompt + completion) in the
// token_minute_usage / token_daily_usage tables, keyed by the token's index
// in the provider's token list. Streams whose upstream never reports usage
// (no `stream_options.include_usage`) count minimally, same as usage_summary.
//
// Note: quota windows follow UTC (minute key "YYYY-MM-DDTHH:MM", day key
// "YYYY-MM-DD"), matching the existing daily usage_summary rollups.

function parseModelAliases(raw) {
  let parsed;
  try { parsed = JSON.parse(raw || "{}"); } catch (e) { return {}; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const aliases = {};
  for (const [alias, real] of Object.entries(parsed)) {
    const a = String(alias || "").trim();
    const r = String(real || "").trim();
    if (a && r && a !== r) aliases[a] = r;
  }
  return aliases;
}

// Real id → the first public alias for it (or null when it has none).
function publicAliasFor(aliases, realId) {
  for (const [alias, real] of Object.entries(aliases || {})) {
    if (real === realId) return alias;
  }
  return null;
}

// Enabled alias → real model id, as a plain object for hot-path lookups.
// Failures (e.g. the table does not exist yet on the very first request, while
// initDatabase is still queued via waitUntil) degrade to "no aliases" rather
// than breaking routing.
// ─── Routing-catalog cache (enabled providers + alias maps) ──────────────
// Every proxied request needs the enabled-provider rows and the enabled
// alias map; /v1/models needs the listed map. None of those change often
// (an admin mutation, then steady traffic), so they are cached whole in the
// isolate with a short TTL. Every admin mutation that touches providers or
// aliases calls invalidateCatalogCache(), so the isolate that served the
// mutation is coherent immediately; other isolates converge within
// CATALOG_CACHE_TTL_MS. The cache holds exactly what the DB queries below
// return — no widening, no narrowing: enabled providers only (a disabled
// provider's models must stay absent from every listing), enabled aliases
// for routing, enabled+listed for the public catalog.
const CATALOG_CACHE_TTL_MS = 30000;
let _catalogCache = null; // { providers, aliasMap, listedAliasMap, at }

const ENABLED_PROVIDERS_SQL =
  "SELECT id, name, base_url, tokens, slug, enabled, token_selection, fetched_models, disabled_models, credential_fields, auth_style, egress_enabled, egress_countries, egress_rotate_every, egress_mode, egress_chain_proxies, egress_sub_url, egress_sub_configs, egress_sub_selected FROM custom_providers WHERE enabled = 1";

async function loadCatalog(env) {
  const now = Date.now();
  if (_catalogCache && (now - _catalogCache.at) < CATALOG_CACHE_TTL_MS) return _catalogCache;
  let catalog = { providers: [], aliasMap: {}, listedAliasMap: {}, aliasPrices: {}, at: now };
  try {
    catalog.providers = (await env.DB.prepare(ENABLED_PROVIDERS_SQL).all()).results || [];
  } catch (e) { /* no providers table yet */ }
  try {
    const { results } = await env.DB.prepare(
      "SELECT alias, model, price_input, price_cached_input, price_output FROM model_aliases WHERE enabled = 1"
    ).all();
    for (const row of (results || [])) {
      if (row?.alias && row?.model) {
        catalog.aliasMap[row.alias] = row.model;
        // Only priced aliases enter the map (0 = unpriced everywhere else).
        const prices = aliasPricing(row);
        if (prices) catalog.aliasPrices[row.alias] = prices;
      }
    }
  } catch (e) {
    // Pre-migration DB (no price columns): routing map without prices.
    try {
      const { results } = await env.DB.prepare(
        "SELECT alias, model FROM model_aliases WHERE enabled = 1"
      ).all();
      for (const row of (results || [])) {
        if (row?.alias && row?.model) catalog.aliasMap[row.alias] = row.model;
      }
    } catch (e2) { /* no aliases yet — routing continues with real names */ }
  }
  try {
    const { results } = await env.DB.prepare(
      "SELECT alias, model FROM model_aliases WHERE enabled = 1 AND (listed IS NULL OR listed = 1)"
    ).all();
    for (const row of (results || [])) {
      if (row?.alias && row?.model) catalog.listedAliasMap[row.alias] = row.model;
    }
  } catch (e) {
    // Legacy DBs without the `listed` column: every enabled alias is listed.
    catalog.listedAliasMap = { ...catalog.aliasMap };
  }
  // An empty provider list is NOT cached: on a brand-new deploy the first
  // request can race table creation (or a fully-disabled catalog), and
  // caching "no providers" would pin the isolate to 503s until the TTL
  // lapses even after the admin adds the first provider. A truly empty
  // gateway re-querying once per request is cheap (it 503s anyway).
  if (catalog.providers.length > 0) _catalogCache = catalog;
  return catalog;
}

function invalidateCatalogCache() {
  _catalogCache = null;
}

// last_used_at bookkeeping: one UPDATE per key per isolate per
// LAST_USED_TTL_MS instead of one per request. The column is display-only
// (the Tokens page shows "last used"); a key hammering at 60 rpm used to pay
// a D1 write per call for a timestamp nobody reads at that resolution.
const LAST_USED_TTL_MS = 60000;
const _lastUsedAt = new Map(); // apiKeyId -> Date.now() of last queued write

function touchApiKeyLastUsed(env, ctx, apiKeyId) {
  if (!env?.DB || apiKeyId == null) return;
  const now = Date.now();
  if ((now - (_lastUsedAt.get(apiKeyId) || 0)) < LAST_USED_TTL_MS) return;
  _lastUsedAt.set(apiKeyId, now);
  const work = env.DB.prepare("UPDATE api_keys SET last_used_at = datetime('now') WHERE id = ?")
    .bind(apiKeyId).run().catch(() => {});
  if (ctx?.waitUntil) ctx.waitUntil(work);
}

async function getEnabledAliasMap(env) {
  return (await loadCatalog(env)).aliasMap;
}

// Enabled AND listed aliases: alias → real model, for /models and the
// Models admin page. Unlisted aliases still route (enabled), they just
// don't appear in any catalog listing.
async function getListedAliasMap(env) {
  return (await loadCatalog(env)).listedAliasMap;
}

// Providers (from an enabled-providers query) whose cached model list contains
// this real model id. Used to route a bare alias to its owner. Matches on the
// bare id too: an alias typed in catalog form (`harber/muse-…`) must still
// find the provider whose cache holds the bare upstream id (`muse-…`), or the
// alias never routes and the prefixed name leaks upstream verbatim (404).
function providersAdvertising(customProviders, realModel) {
  if (!realModel) return [];
  const bare = bareModelId(realModel);
  return (customProviders || []).filter(cp =>
    modelIdsOf(cp.fetched_models).some(id => id === realModel || bareModelId(id) === bare));
}

// The exact id as the OWNER provider knows it: the cached entry matching the
// alias's real model (exact first, then bare). This is the ONLY form that may
// be sent upstream — an alias typed with a maker prefix
// (`harber/muse-ember-1.1:free`) must never reach the provider, which rejects
// prefixed names as internal routing addresses. Falls back to the bare form
// (slug stripped) when no cache entry matches.
function upstreamModelId(customProviders, realModel, owner) {
  if (!realModel) return realModel;
  if (owner) {
    const ids = modelIdsOf(owner.fetched_models);
    if (ids.includes(realModel)) return realModel;
    const bare = bareModelId(realModel);
    const hit = ids.find(id => bareModelId(id) === bare);
    if (hit) return hit;
  }
  return bareModelId(realModel);
}

// An alias's `model` is whatever the admin typed. Callers often paste the
// catalog form (`naga/deepseek-chat`) while providers cache the bare id
// (`deepseek-chat`) — or vice versa. Compare on the bare id so the alias
// still attaches to its provider's row in /models and the Models page.
function bareModelId(id) {
  const s = String(id || "").trim();
  const slash = s.indexOf("/");
  return slash > 0 ? s.substring(slash + 1) : s;
}

function aliasMatchesModel(aliasModel, modelId) {
  if (!aliasModel || !modelId) return false;
  return aliasModel === modelId || bareModelId(aliasModel) === bareModelId(modelId);
}

// The cached model record (context window / capabilities / created) an alias
// inherits from its real model: search enabled providers for an exact id
// match first, then a bare-id match. Prefers the provider the alias's typed
// name points at (its slug), so an alias typed `naga/deepseek-chat` inherits
// naga's record when several providers serve that id. Returns null when no
// enabled provider advertises the real model.
function findModelMetadata(providers, realModel, preferredSlug) {
  if (!realModel) return null;
  let bareHit = null;
  for (const cp of (providers || [])) {
    const slug = cp.slug || providerSlug(cp.name);
    for (const m of parseCachedModels(cp.fetched_models)) {
      if (!m.id) continue;
      if (m.id === realModel) {
        if (!preferredSlug || slug === preferredSlug) return m;
        if (!bareHit) bareHit = m;
      } else if (!bareHit && bareModelId(m.id) === bareModelId(realModel)) {
        bareHit = m;
      }
    }
  }
  return bareHit;
}

function normalizeLimit(value) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function utcMinuteKey(date = new Date()) {
  return date.toISOString().slice(0, 16);
}

function utcDateKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

// Batch variant: fill `out[i] = {minute_tokens, day_tokens}` for every
// index in `indexes` with a single batch (2 statements per index). Used by
// renderProviderDetail (every token of one provider).
async function loadTokenQuotaUsages(env, providerId, indexes, out) {
  for (const i of indexes) out[i] = { minute_tokens: 0, day_tokens: 0 };
  if (!indexes.length) return out;
  try {
    const minuteKey = utcMinuteKey();
    const dayKey = utcDateKey();
    const stmts = [];
    const slots = [];
    for (const i of indexes) {
      stmts.push(env.DB.prepare(
        "SELECT total_tokens FROM token_minute_usage WHERE provider_id = ? AND token_index = ? AND minute = ?"
      ).bind(providerId, i, minuteKey));
      slots.push(["minute", i]);
      stmts.push(env.DB.prepare(
        "SELECT total_tokens FROM token_daily_usage WHERE provider_id = ? AND token_index = ? AND date = ?"
      ).bind(providerId, i, dayKey));
      slots.push(["day", i]);
    }
    const results = await env.DB.batch(stmts);
    for (let k = 0; k < slots.length; k++) {
      const [kind, i] = slots[k];
      const r = results?.[k];
      const rows = r?.results || (r ? [r] : []);
      const total = rows?.[0]?.total_tokens;
      if (total == null) continue;
      if (kind === "minute") out[i].minute_tokens = total || 0;
      else out[i].day_tokens = total || 0;
    }
  } catch (e) { /* quota tables not ready — zeros, same as before */ }
  return out;
}

async function getTokenQuotaUsage(env, providerId, tokenIndex) {
  const usage = { minute_tokens: 0, day_tokens: 0 };
  // One batch round-trip for both windows (was two sequential queries).
  // A missing table degrades per-batch to "unused", exactly as before.
  try {
    const [minute, day] = await env.DB.batch([
      env.DB.prepare(
        "SELECT total_tokens FROM token_minute_usage WHERE provider_id = ? AND token_index = ? AND minute = ?"
      ).bind(providerId, tokenIndex, utcMinuteKey()),
      env.DB.prepare(
        "SELECT total_tokens FROM token_daily_usage WHERE provider_id = ? AND token_index = ? AND date = ?"
      ).bind(providerId, tokenIndex, utcDateKey()),
    ]);
    if (minute?.results?.[0]) usage.minute_tokens = minute.results[0].total_tokens || 0;
    else if (minute?.total_tokens != null) usage.minute_tokens = minute.total_tokens || 0;
    if (day?.results?.[0]) usage.day_tokens = day.results[0].total_tokens || 0;
    else if (day?.total_tokens != null) usage.day_tokens = day.total_tokens || 0;
  } catch (e) { /* quota tables not ready yet — treat as unused */ }
  return usage;
}

async function recordTokenQuotaUsage(env, providerId, tokenIndex, totalTokens) {
  const tokens = Math.max(0, Math.floor(totalTokens || 0));
  if (tokens <= 0 || providerId == null || tokenIndex == null) return;
  try {
    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO token_minute_usage (provider_id, token_index, minute, total_tokens) VALUES (?, ?, ?, ?)
        ON CONFLICT(provider_id, token_index, minute) DO UPDATE SET total_tokens = total_tokens + excluded.total_tokens
      `).bind(providerId, tokenIndex, utcMinuteKey(), tokens),
      env.DB.prepare(`
        INSERT INTO token_daily_usage (provider_id, token_index, date, total_tokens) VALUES (?, ?, ?, ?)
        ON CONFLICT(provider_id, token_index, date) DO UPDATE SET total_tokens = total_tokens + excluded.total_tokens
      `).bind(providerId, tokenIndex, utcDateKey(), tokens),
    ]);
  } catch (e) { console.error("Token quota usage recording error:", e); }
}

// ─── Main Fetch Handler ──────────────────────────────────────────────────

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    // CORS preflight.
    // The allowed-headers list has to cover the native Anthropic headers too:
    // Claude Code and the Anthropic SDK send `x-api-key` and `anthropic-version`
    // rather than `Authorization`, and a browser-based client that isn't allowed
    // to send them fails the preflight before it ever reaches the handler.
    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": CORS_ALLOW_HEADERS,
          "Access-Control-Expose-Headers": CORS_EXPOSE_HEADERS,
          "Access-Control-Max-Age": "86400"
        }
      });
    }

    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Expose-Headers": CORS_EXPOSE_HEADERS
    };

    // Initialize database: awaited (memoized per isolate) so the first request
    // on a fresh deploy never races table creation. Also prevents a second
    // isolate's admin pages from reading tables that don't exist yet.
    if (env.DB) await initDatabase(env);

    // ── Setup Wizard (first run) ──
    if (path === "/setup") {
      // If setup already complete, redirect to admin
      if (await isSetupComplete(env)) {
        return new Response(null, { status: 302, headers: { "Location": "/admin/login" } });
      }
      if (request.method === "POST") {
        // Same hardening as /admin/login: an unconfigured panel is the most
        // valuable target (whoever sets the password owns it). Cross-origin
        // writes and oversized bodies are rejected before any DB work.
        if (isCrossOriginWrite(request, url)) {
          return new Response(setupHtml("Invalid request"), {
            status: 403,
            headers: { "Content-Type": "text/html; charset=UTF-8" }
          });
        }
        const setupIp = clientIp(request);
        const setupLockedMs = Math.max(loginLockedOut(setupIp) || 0, await loginGloballyLockedMs(env, setupIp));
        if (setupLockedMs > 0) {
          return new Response(setupHtml("Too many attempts. Try again later."), {
            status: 429,
            headers: { "Content-Type": "text/html; charset=UTF-8", "Retry-After": String(Math.max(1, Math.ceil(setupLockedMs / 1000))) }
          });
        }
        const body = await request.text();
        if (body.length > 8192) {
          return new Response(setupHtml("Invalid request"), {
            status: 413,
            headers: { "Content-Type": "text/html; charset=UTF-8" }
          });
        }
        const params = new URLSearchParams(body);
        const adminPassword = params.get("admin_password")?.trim();
        const confirmPassword = params.get("confirm_password")?.trim();
        if ((adminPassword && adminPassword.length > 1024) || (confirmPassword && confirmPassword.length > 1024)) {
          return new Response(setupHtml("Password must be at most 1024 characters"), {
            headers: { "Content-Type": "text/html; charset=UTF-8" }
          });
        }
        // Generated server-side below — never accepted from the form, so the
        // signing key is never rendered to (or chosen by) anyone's browser.
        const sessionSecret = generateSessionSecret();

        if (!adminPassword || adminPassword.length < 6) {
          return new Response(setupHtml("Password must be at least 6 characters"), {
            headers: { "Content-Type": "text/html; charset=UTF-8" }
          });
        }
        if (adminPassword !== confirmPassword) {
          return new Response(setupHtml("Passwords do not match"), {
            headers: { "Content-Type": "text/html; charset=UTF-8" }
          });
        }
        // Save to database. One atomic batch: a half-written setup (password
        // stored, secret missing) would strand the panel mid-wizard. And a
        // worker deployed without a D1 binding must say so here instead of
        // throwing an unhandled exception (Error 1101).
        if (!env.DB) {
          return new Response(setupHtml("No D1 database is bound to this Worker. Add a D1 database with the binding name DB (see wrangler.toml), then reload this page."), {
            headers: { "Content-Type": "text/html; charset=UTF-8" }
          });
        }
        try {
          const adminPasswordHash = await hashAdminPassword(adminPassword);
          await env.DB.batch([
            env.DB.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)").bind('admin_password_hash', adminPasswordHash),
            env.DB.prepare("DELETE FROM app_settings WHERE key = ?").bind('admin_password'),
            env.DB.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)").bind('session_secret', sessionSecret),
          ]);
          invalidateSettingsCache();
          clearLoginFailures(setupIp);
          loginClearGlobal(env, setupIp).catch(() => {});
        } catch (e) {
          console.error("Setup save error:", e);
          return new Response(setupHtml("Could not save the setup to the database. Nothing was changed — please try again."), {
            headers: { "Content-Type": "text/html; charset=UTF-8" }
          });
        }

        return new Response(null, {
          status: 302,
          headers: { "Location": "/admin/login?setup=1" }
        });
      }
      return new Response(setupHtml(), {
        headers: { "Content-Type": "text/html; charset=UTF-8" }
      });
    }

    // ── Admin Routes ──
    if (path === "/admin/login" || path === "/admin/login/") {
      // If setup not complete, redirect to setup wizard
      if (!(await isSetupComplete(env))) {
        return new Response(null, { status: 302, headers: { "Location": "/setup" } });
      }
      if (request.method === "POST") {
        // Login hardening (brute-force / credential-stuffing defense):
        //  1) same-origin only (CSRF) — the admin form is same-origin.
        //  2) body size cap + hard password length cap (PBKDF2 DoS guard).
        //  3) cross-isolate lockout in D1, checked BEFORE any password work,
        //     plus the in-isolate lock — either one blocks the attempt.
        //  4) progressive delay after failures (250ms doubling, 5s cap).
        //  5) one indistinguishable failure response ("Invalid password")
        //     for every reject reason except an active lockout, so the
        //     endpoint is not an oracle for which passwords were close.
        if (isCrossOriginWrite(request, url)) {
          return new Response(loginHtml("Invalid password"), {
            status: 403,
            headers: { "Content-Type": "text/html; charset=UTF-8" }
          });
        }
        const ip = clientIp(request);
        const lockedMs = Math.max(loginLockedOut(ip) || 0, await loginGloballyLockedMs(env, ip));
        if (lockedMs > 0) {
          return new Response(loginHtml("Too many attempts. Try again later."), {
            status: 429,
            headers: { "Content-Type": "text/html; charset=UTF-8", "Retry-After": String(Math.max(1, Math.ceil(lockedMs / 1000))) }
          });
        }
        const contentLength = parseInt(request.headers.get("Content-Length") || "0", 10);
        if (Number.isFinite(contentLength) && contentLength > 4096) {
          return new Response(loginHtml("Invalid password"), {
            status: 413,
            headers: { "Content-Type": "text/html; charset=UTF-8" }
          });
        }
        const body = await request.text();
        if (body.length > 4096) {
          return new Response(loginHtml("Invalid password"), {
            status: 413,
            headers: { "Content-Type": "text/html; charset=UTF-8" }
          });
        }
        const params = new URLSearchParams(body);
        const password = params.get("password") || "";
        const passwordOk = password.length <= 1024 && await checkAdminPassword(env, password);
        if (passwordOk) {
          clearLoginFailures(ip);
          loginClearGlobal(env, ip).catch(() => {});
          const token = await createSessionToken(env);
          return new Response(null, {
            status: 302,
            headers: {
              "Location": "/admin/analytics",
              "Set-Cookie": setSessionCookie(token)
            }
          });
        }
        const memCount = recordLoginFailure(ip);
        const globalCount = await loginRecordFailureGlobal(env, ip);
        await loginRecordFailureGlobal(env, LOGIN_GLOBAL_IP);
        const failures = Math.max(memCount, globalCount);
        const delayMs = Math.max(loginFailureDelayMs(failures), await loginGlobalFloorMs(env));
        if (delayMs > 0) await sleep(delayMs);
        return new Response(loginHtml("Invalid password"), {
          headers: { "Content-Type": "text/html; charset=UTF-8" }
        });
      }
      return new Response(loginHtml(), {
        headers: { "Content-Type": "text/html; charset=UTF-8" }
      });
    }

    if (path === "/admin/logout") {
      await revokeSessionToken(getSessionCookie(request), env);
      return new Response(null, {
        status: 302,
        headers: { "Location": "/admin/login", "Set-Cookie": clearSessionCookie() }
      });
    }

    // Protected admin routes
    if (path.startsWith("/admin")) {
      const sessionToken = getSessionCookie(request);
      const valid = await validateSessionToken(sessionToken, env);
      if (!valid) {
        return new Response(null, {
          status: 302,
          headers: { "Location": "/admin/login" }
        });
      }

      // Admin API actions (POST)
      if (request.method === "POST") {
        if (isCrossOriginWrite(request, url)) {
          return new Response("Cross-origin request rejected", { status: 403 });
        }
        if (path === "/admin/providers/add") return await handleAddProvider(request, env);
        if (path === "/admin/providers/edit") return await handleEditProvider(request, env);
        if (path === "/admin/providers/delete") return await handleDeleteProvider(request, env);
        if (path === "/admin/providers/toggle-custom") return await handleToggleCustomProvider(request, env);
        if (path === "/admin/providers/fetch-models") return await handleFetchModels(request, env);
        if (path === "/admin/providers/toggle-token") return await handleToggleToken(request, env);
        if (path === "/admin/providers/edit-token") return await handleEditToken(request, env);
        if (path === "/admin/providers/add-token") return await handleAddToken(request, env);
        if (path === "/admin/providers/delete-token") return await handleDeleteToken(request, env);
        if (path === "/admin/providers/set-token-selection") return await handleSetTokenSelection(request, env);
        if (path === "/admin/providers/set-egress") return await handleSetEgress(request, env);
        if (path === "/admin/providers/egress-sub-fetch") return await handleEgressSubFetch(request, env);
        if (path === "/admin/providers/egress-sub-set") return await handleEgressSubSet(request, env);
        if (path === "/admin/providers/egress-test") return await handleEgressTest(request, env);
        if (path === "/admin/providers/egress-ip-probe") return await handleEgressIpProbe(request, env);
        if (path === "/admin/providers/egress-bootstrap-status") return await handleEgressBootstrapStatus(request, env);
        if (path === "/admin/providers/egress-bootstrap") return await handleEgressBootstrap(request, env);
        if (path === "/admin/providers/egress-bootstrap-verify") return await handleEgressBootstrapVerify(request, env);
        if (path === "/admin/providers/egress-enable-routes") return await handleEgressEnableRoutes(request, env);
        if (path === "/admin/providers/test-model") return await handleTestModel(request, env);
        if (path === "/admin/tokens/create") return await handleCreateToken(request, env);
        if (path === "/admin/tokens/toggle") return await handleToggleTokenKey(request, env);
        if (path === "/admin/tokens/delete") return await handleDeleteTokenKey(request, env);
        if (path === "/admin/tokens/rename") return await handleRenameTokenKey(request, env);
        if (path === "/admin/tokens/set-limit") return await handleSetTokenLimit(request, env);
        if (path === "/admin/models/toggle") return await handleModelToggle(request, env);
        if (path === "/admin/models/bulk") return await handleModelBulk(request, env);
        if (path === "/admin/models/alias-listed") return await handleModelAliasListed(request, env);
        if (path === "/admin/models/edit") return await handleModelEdit(request, env);
        if (path === "/admin/aliases/create") return await handleAliasCreate(request, env);
        if (path === "/admin/aliases/toggle") return await handleAliasToggle(request, env);
        if (path === "/admin/aliases/delete") return await handleAliasDelete(request, env);
        if (path === "/admin/aliases/price") return await handleAliasPrice(request, env);
        if (path === "/admin/playground/chat") return await handlePlayground(request, env);
      }

      // Admin pages (GET)
      if (path === "/admin" || path === "/admin/") {
        return new Response(null, { status: 302, headers: { "Location": "/admin/analytics" } });
      }
      if (path === "/admin/analytics") return noStore(await renderAdminAnalytics(env, url));
      if (path === "/admin/health") return noStore(await renderAdminHealth(env));

      // Provider detail page: /admin/providers/:id
      const providerDetailMatch = path.match(/^\/admin\/providers\/(\d+)$/);
      if (providerDetailMatch && request.method === "GET") {
        return noStore(await renderProviderDetail(parseInt(providerDetailMatch[1]), env, url));
      }
      if (path === "/admin/providers") return noStore(await renderAdminProviders(env));
      if (path === "/admin/tokens") return noStore(await renderAdminTokens(env, url));
      if (path === "/admin/docs") return noStore(await renderAdminDocs(env));
      if (path === "/admin/models") return noStore(await renderAdminModels(env, url));
      if (path === "/admin/aliases") return noStore(await renderAdminAliases(env, url));
      if (path === "/admin/playground") return noStore(await renderAdminPlayground(env, url));

      return new Response("Not Found", { status: 404 });
    }

    // ── Public API Routes ──
    if (path === "/v1/models" || path === "/models") {
      return await handleModelsEndpoint(env, corsHeaders);
    }

    if (path === "/" || path === "/v1" || path === "/v1/sample") {
      // Browsers opening the worker URL get the landing page; API clients
      // asking for JSON keep the JSON status object. Only "/" negotiates —
      // /v1 and /v1/sample always answer JSON.
      const acceptsHtml = (request.headers.get("Accept") || "").includes("text/html");
      if (path === "/" && acceptsHtml && (request.method === "GET" || request.method === "HEAD")) {
        return new Response(landingHtml(url.host), {
          headers: { "Content-Type": "text/html; charset=UTF-8", ...corsHeaders }
        });
      }
      return new Response(JSON.stringify({
        message: "CFRouter Gateway",
        version: "2.0",
        endpoints: {
          models: "/v1/models",
          chat: "/v1/chat/completions",
          usage: "/v1/usage",
          docs: "/docs",
          admin: "/admin"
        }
      }), {
        headers: { "Content-Type": "application/json", ...corsHeaders }
      });
    }

    if (path === "/docs" || path === "/v1/docs") {
      return new Response(docsHtml, {
        headers: { "Content-Type": "text/html; charset=UTF-8" }
      });
    }

    if (path === "/v1/health") {
      return await handlePublicHealth(env);
    }

    // ── Per-key usage report ──
    // Authenticated with the caller's own gateway key (same validation as the
    // proxy), so a consumer can only ever read usage recorded under that key.
    if ((path === "/v1/usage" || path === "/usage") && request.method === "GET") {
      return await handleUsageReport(request, url, env, ctx, corsHeaders);
    }

    // ── Anthropic Messages API ──
    // count_tokens is answered locally (see handleCountTokens) and must be
    // matched before the /v1/messages route below, which it prefixes.
    if (path === "/v1/messages/count_tokens" && request.method === "POST") {
      return await handleCountTokens(request, env, corsHeaders);
    }
    if (path === "/v1/messages" && request.method === "POST") {
      return await handleAnthropicRequest(request, url, env, ctx, corsHeaders);
    }

    // ── Gemini API ──
    const geminiMatch = path.match(/^\/v1beta\/models\/(.+):(generateContent|streamGenerateContent)$/);
    if (geminiMatch && request.method === "POST") {
      return await handleGeminiRequest(request, url, env, ctx, corsHeaders, geminiMatch[1], geminiMatch[2] === 'streamGenerateContent');
    }

    // ── API Proxy (Round-Robin) ──
    return await proxyRequest(request, url, path, env, ctx, corsHeaders);
  }
};

// ─── API Proxy ───────────────────────────────────────────────────────────

async function proxyRequest(request, url, path, env, ctx, corsHeaders) {
  // ── Read request body ──
  let requestBuffer = null;
  let bodyText = "";
  if (request.method !== "GET" && request.method !== "HEAD") {
    requestBuffer = await request.arrayBuffer();
    try { bodyText = new TextDecoder().decode(requestBuffer); } catch (e) {}
  }

  const headers = new Headers(request.headers);
  headers.delete("host");

  // ── API Key Authentication ──
  const apiKey = extractApiKey(request);
  const apiKeyData = await validateApiKey(env, apiKey);
  if (!apiKeyData) {
    return new Response(JSON.stringify({
      error: { message: "Invalid or missing API key. Get a key at /admin/tokens", type: "authentication_error", code: "invalid_api_key" }
    }), {
      status: 401,
      headers: { "Content-Type": "application/json", ...corsHeaders }
    });
  }
  // last_used_at, throttled to one write per key per minute (display-only).
  touchApiKeyLastUsed(env, ctx, apiKeyData.id);
  { const limitHit = await consumerTokenLimitResponse(env, apiKeyData, "openai", corsHeaders); if (limitHit) return limitHit; }

  // ── Parse model from body (sync, instant) ──
  // ONE parse serves model/stream detection AND the rewrite below — the old
  // code parsed the same body twice (once here, once for the rewrite).
  let modelName = "unknown";
  let isStream = false;
  let parsedBodyForRewrite = null;
  if (bodyText) {
    try {
      parsedBodyForRewrite = JSON.parse(bodyText);
      if (parsedBodyForRewrite?.model) modelName = parsedBodyForRewrite.model;
      isStream = parsedBodyForRewrite?.stream === true;
    } catch (e) { parsedBodyForRewrite = null; }
  }
  if (!isStream && url.searchParams.get("stream") === "true") isStream = true;

  // ── Enabled providers + alias map (isolate-cached catalog, see loadCatalog) ──
  const catalog = await loadCatalog(env);
  const customProviders = catalog.providers;
  const aliasMap = catalog.aliasMap;

  // ── Build target list ──
  let targets = [];
  let rewrittenModelName = modelName;
  let routedToProvider = false;

  if (modelName !== "unknown" && modelName.includes("/")) {
    const slashIndex = modelName.indexOf("/");
    const slug = modelName.substring(0, slashIndex);
    const actualModel = modelName.substring(slashIndex + 1);

    if (customProviders) {
      for (const cp of customProviders) {
        if ((cp.slug || providerSlug(cp.name)) === slug) {
          const providerTargets = await selectProviderTargets(cp, env, { type: "custom" });
          if (providerTargets.length) {
            targets = providerTargets;
            // Public alias → real upstream id. The caller only ever sees (and
            // sends) the alias; the real id is substituted here, server-side —
            // in the owner's bare form, never the alias's typed (possibly
            // maker-prefixed) value, which upstreams reject with 404.
            const aliased = aliasMap[actualModel];
            rewrittenModelName = aliased ? upstreamModelId(customProviders, aliased, cp) : actualModel;
            routedToProvider = true;
          } else {
            // Matched by slug but unusable: say which credential is missing
            // rather than broadcasting `slug/model` to the general pool.
            const reason = providerUnusableReason(cp);
            if (reason.includes("token quota")) return quotaFailureResponse(reason, "openai", corsHeaders);
            return credentialFailureResponse(reason, "openai", corsHeaders);
          }
          break;
        }
      }
    }
  }

  // General pool (round-robin) — all enabled custom providers
  if (!routedToProvider && customProviders && customProviders.length > 0) {
    // Bare alias (no slug prefix): when exactly one provider maps this public
    // name to a real model, route straight there with the real id.
    if (!modelName.includes("/")) {
      const realModel = aliasMap[modelName];
      if (realModel) {
        const advertisers = providersAdvertising(customProviders, realModel);
        // Rewrite to the owner's bare upstream id. With no unique owner the
        // pool gets the bare form either way — a maker-prefixed alias value
        // must never be broadcast upstream (404 on every provider).
        rewrittenModelName = upstreamModelId(customProviders, realModel, advertisers.length === 1 ? advertisers[0] : null);
        if (advertisers.length === 1) {
          const cp = advertisers[0];
          const providerTargets = await selectProviderTargets(cp, env, { type: "custom" });
          if (providerTargets.length) {
            targets = providerTargets;
            routedToProvider = true;
          } else {
            const reason = providerUnusableReason(cp);
            if (reason.includes("token quota")) return quotaFailureResponse(reason, "openai", corsHeaders);
            return credentialFailureResponse(reason, "openai", corsHeaders);
          }
        }
      }
    }
    // A `slug/model` that matched no provider used to fall through to the general
    // pool with the name unrewritten, so every provider was asked for a model
    // literally called "nosuchslug/something" and the client got an opaque
    // upstream error. Report which slugs exist instead. Guard against the false
    // positive: some upstreams genuinely serve slash-containing model ids
    // (meta-llama/Llama-3, ...), so if a provider actually advertises this exact
    // name, broadcast as before.
    if (modelName.includes("/") && !advertisesModel(customProviders, modelName)) {
      return unknownModelResponse(
        modelName.substring(0, modelName.indexOf("/")),
        customProviders.map(cp => cp.slug || providerSlug(cp.name)),
        "openai",
        corsHeaders
      );
    }
    if (!routedToProvider) for (const cp of customProviders) {
      targets.push(...await selectProviderTargets(cp, env, { type: "custom" }));
    }
  }

  // ── Proxy loop with adaptive timeout per endpoint ──
  let response;
  let success = false;
  let usedProviderId = null;
  let usedTokenIndex = null;
  let usedProvider = null;
  let lastError = null;
  // The body is rewritten when the model changes (alias → bare upstream id)
  // OR when agent-sent tools need dialect normalization (Anthropic-form tools
  // on an OpenAI request arrive nameless upstream and the call fails).
  // parsedBodyForRewrite is the single parse from above; unparseable bodies
  // (embeddings blobs, GETs) pass through untouched.
  const toolsNeedNormalize = !!(parsedBodyForRewrite && Array.isArray(parsedBodyForRewrite.tools)
    && normalizeOpenAITools(parsedBodyForRewrite.tools) !== parsedBodyForRewrite.tools);
  const needBodyRewrite = !!parsedBodyForRewrite && (rewrittenModelName !== modelName || toolsNeedNormalize);

  for (const target of targets) {
    if (target.missingFields?.length) {
      lastError = { status: 400, body: credentialProblem(target) };
      continue;
    }

    let targetBaseUrl = target.url;
    if (target.type === "custom") {
      targetBaseUrl = targetBaseUrl.replace(/\/v1\/?$/, "");
    }
    const targetUrl = appendCredentialQuery(
      targetBaseUrl + (path.startsWith("/") ? path : "/" + path) + url.search, target
    );

    const proxyHeaders = new Headers(headers);
    applyCredentialHeaders(proxyHeaders, target);

    let finalBuffer = requestBuffer;
    if (needBodyRewrite) {
      try {
        const bodyJson = { ...parsedBodyForRewrite };
        if (rewrittenModelName !== modelName) bodyJson.model = rewrittenModelName;
        if (toolsNeedNormalize) bodyJson.tools = normalizeOpenAITools(bodyJson.tools);
        const rewrittenText = JSON.stringify(bodyJson);
        finalBuffer = new TextEncoder().encode(rewrittenText);
        proxyHeaders.set("Content-Type", "application/json");
        proxyHeaders.set("Content-Length", String(finalBuffer.byteLength));
      } catch (e) { /* use original buffer */ }
    }

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), UPSTREAM_ATTEMPT_TIMEOUT_MS);

      response = await egressFetch(target, targetUrl, {
        method: request.method,
        headers: proxyHeaders,
        body: finalBuffer,
        redirect: "follow",
        signal: controller.signal
      }, env);
      clearTimeout(timeout);

      // Failover: ANY non-200 (401/403 bad key, 404 dead model, 422, 429
      // quota, 5xx outage) and HTML error pages move to the next token /
      // provider. The client sees only the first success, or — once every
      // target is exhausted — the last error (sanitized below, never the
      // raw upstream body with provider hints).
      const contentType = response.headers.get("content-type") || "";
      if (response.status === 200 && contentType.includes("text/html")) {
        await response.text().catch(() => {});
        tokenCircuitTrip(target.providerId, target.tokenIndex);
        lastError = { status: 502, body: "Upstream returned an HTML error page" };
        continue;
      }
      if (!response.ok) {
        const errorBody = await response.text().catch(() => "");
        tokenCircuitTrip(target.providerId, target.tokenIndex);
        lastError = {
          status: response.status,
          body: errorBody,
          message: extractUpstreamError(errorBody) || response.statusText || `HTTP ${response.status}`,
        };
        continue;
      }
      tokenCircuitReset(target.providerId, target.tokenIndex);

      success = true;
      usedProviderId = target.providerId || null;
      usedTokenIndex = target.tokenIndex ?? null;
      usedProvider = (customProviders || []).find(cp => cp.id === target.providerId) || null;
      if (!usedProvider && target.providerName) {
        usedProvider = { name: target.providerName, slug: target.providerSlug || null, base_url: target.url || "" };
      }
      break;
    } catch (e) {
      tokenCircuitTrip(target.providerId, target.tokenIndex);
      lastError = { status: 502, body: e.name === "AbortError" ? "Upstream request timed out" : (e.message || "Upstream connection failed") };
      continue;
    }
  }

  if (!success || !response) {
    // Every token/provider failed (or none was usable). Report a clean
    // gateway error — never the raw upstream body, which can name the
    // provider. The generic message keeps status semantics (429 quota /
    // 4xx request) so clients still back off correctly.
    const status = lastError?.status && lastError.status !== 502 ? lastError.status : 502;
    let detail = lastError?.message || (lastError?.body ? String(lastError.body).slice(0, 200) : "");
    if (detail) {
      const rt = await getProviderRedactionText(env);
      if (rt) {
        const allTerms = [...new Set((customProviders || []).flatMap(cp => providerRedactionTerms(cp)))];
        detail = redactProviderText(detail, allTerms, rt);
      }
    }
    const message = detail
      ? `All providers failed. Last error: ${detail}`
      : "Service Unavailable";
    return new Response(JSON.stringify({
      error: { message, type: status === 429 ? "rate_limit_error" : "server_error", code: status === 429 ? "rate_limit_exceeded" : status }
    }), {
      status,
      headers: { "Content-Type": "application/json", ...(status === 429 ? { "Retry-After": "60" } : {}), ...corsHeaders }
    });
  }

  // ── Side effects AFTER proxy succeeds (non-blocking, zero-copy) ──
  const ignoredPaths = ["/", "/v1", "/v1/", "/v1/sample", "/v1/models", "/models", "/docs", "/v1/docs", "/v1/health", "/favicon.ico"];
  const isApiPath = !ignoredPaths.includes(path.toLowerCase());

  // calls+quota accounting flag: trackTokenUsage fires exactly once per
  // call — folded with the usage total on the non-stream JSON path, alone
  // everywhere else (stream, empty body, parse failure, passthrough status).
  let tokenUsageRecorded = false;
  let usageRecorded = false;
  if (isApiPath) {
    if (!isStream) {
      // Non-stream usage is recorded from the parsed respJson below (the
      // same object the client receives) — no clone, no second read that
      // can be lost. Streams record once via captureStreamUsage.
      usageRecorded = false; // set true where respJson is counted
    }
    // Streams are recorded exactly once, by captureStreamUsage below (which
    // taps the transformed body for real usage). Recording a placeholder
    // here as well double-counted every streamed call and corrupted the
    // cached/normal split.
    if (usedProviderId != null && usedTokenIndex != null && isStream) {
      ctx.waitUntil(trackTokenUsage(usedProviderId, usedTokenIndex, env));
      tokenUsageRecorded = true;
    }
  }

  // ── Build response with CORS headers ──
  const responseHeaders = new Headers(response.headers);
  responseHeaders.set("Access-Control-Allow-Origin", "*");

  // ── Normalize response: strip non-standard fields (reasoning_content) ──
  // Qwen3 returns "reasoning_content" which breaks OpenAI-compatible clients
  if (response.status === 200) {
    try {
      if (!isStream) {
        // Non-streaming: parse, transform, re-serialize
        const respText = await response.text();
        if (respText) {
          // Check if response is HTML (upstream error page)
          if (respText.trimStart().startsWith("<!DOCTYPE") || respText.trimStart().startsWith("<html")) {
            return new Response(JSON.stringify({
              error: {
                message: "Upstream returned HTML error page instead of JSON. The model may not support the current prompt length or the endpoint is unavailable.",
                type: "server_error",
                code: 502
              }
            }), {
              status: 502,
              headers: { "Content-Type": "application/json", ...corsHeaders }
            });
          }

          const respJson = JSON.parse(respText);
          // Count this call exactly once, from the object being returned.
          if (isApiPath) {
            const counted = respJson.usage
              ? normalizeUsage(respJson.usage)
              : { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1, cached_tokens: 0, known: false };
            trackUsageNormalized(env, apiKeyData.id.toString(), path, modelName, apiKeyData.id,
              counted.known ? counted : { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1, cached_tokens: 0, known: false });
            usageRecorded = true;
          }
          // Echo the public name the caller used, never the upstream real
          // id — and never the bare `slug/model` either (that leaks the provider).
          if (respJson.model) respJson.model = modelName;
          // calls + quota in one batch (trackTokenUsage with the token
          // total) — this replaces the old separate token_usage INSERT and
          // recordTokenQuotaUsage batch for the same call.
          if (usedProviderId != null && usedTokenIndex != null) {
            const quotaTokens = respJson.usage
              ? (respJson.usage.total_tokens || ((respJson.usage.prompt_tokens || 0) + (respJson.usage.completion_tokens || 0)))
              : 0;
            ctx.waitUntil(trackTokenUsage(usedProviderId, usedTokenIndex, env, quotaTokens));
            tokenUsageRecorded = true;
          }
          if (respJson.choices) {
            for (const choice of respJson.choices) {
              if (choice.message) delete choice.message.reasoning_content;
              if (choice.delta) delete choice.delta.reasoning_content;
            }
          }
          {
            const redactionText = await getProviderRedactionText(env);
            if (redactionText) {
              applyProviderRedactionToOpenAIJson(respJson, providerRedactionTerms(usedProvider), redactionText);
            }
          }

          // The body changed size, so the upstream's `content-length` (and any
          // gzip framing) is now wrong — a client that trusts it hangs waiting
          // for bytes that will never arrive.
          const jsonHeaders = stripFramingHeaders(responseHeaders);
          jsonHeaders.set("Content-Type", "application/json");
          return new Response(JSON.stringify(respJson), {
            status: response.status,
            statusText: response.statusText,
            headers: jsonHeaders
          });
        }
        // Empty-body 200: the calls counter above skipped (non-stream path
        // defers it to the usage read); fire the calls-only increment.
        if (usedProviderId != null && usedTokenIndex != null && !tokenUsageRecorded) {
          ctx.waitUntil(trackTokenUsage(usedProviderId, usedTokenIndex, env));
          tokenUsageRecorded = true;
        }
        // Empty/unparseable body still counts as one call (1-token placeholder).
        if (isApiPath && !isStream && !usageRecorded) {
          trackUsageNormalized(env, apiKeyData.id.toString(), path, modelName, apiKeyData.id,
            { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1, cached_tokens: 0, known: false });
          usageRecorded = true;
        }
      } else {
        // Streaming: TransformStream strips reasoning_content from each SSE chunk
        const providerTerms = providerRedactionTerms(usedProvider);
        const replacementText = await getProviderRedactionText(env);
        const contentFilter = (replacementText && providerTerms.length)
          ? createProviderTextStreamFilter(providerTerms, replacementText) : null;
        const reasoningFilter = (replacementText && providerTerms.length)
          ? createProviderTextStreamFilter(providerTerms, replacementText) : null;
        const reader = createSSELineReader();
        const transform = new TransformStream({
          transform(chunk, controller) {
            let lines;
            try {
              lines = reader.push(chunk);
            } catch (e) {
              controller.enqueue(chunk);
              return;
            }
            const out = [];
            for (const line of lines) {
              if (!line.startsWith("data: ")) {
                // Comments, `event:` lines and blank separators pass through untouched.
                out.push(line + "\n");
                continue;
              }
              const data = line.slice(6);
              if (data.trim() === "[DONE]") {
                const tailText = contentFilter ? contentFilter.flush() : "";
                const tailReasoning = reasoningFilter ? reasoningFilter.flush() : "";
                out.push(line + "\n");
                if (tailText || tailReasoning) {
                  const tailChoice = { delta: {} };
                  if (tailText) tailChoice.delta.content = tailText;
                  if (tailReasoning) tailChoice.delta.reasoning_content = tailReasoning;
                  tailChoice.model = modelName;
                  out.push("data: " + JSON.stringify({ choices: [tailChoice] }) + "\n");
                }
                continue;
              }
              try {
                const parsed = JSON.parse(data);
                if (parsed.choices) {
                  for (const choice of parsed.choices) {
                    if (choice.delta) delete choice.delta.reasoning_content;
                    if (choice.message) delete choice.message.reasoning_content;
                  }
                }
                // Redact visible text only; tool_calls/function_call pass through.
                if (contentFilter || reasoningFilter) {
                  for (const choice of (parsed.choices || [])) {
                    const delta = choice.delta || choice.message;
                    if (!delta) continue;
                    if (typeof delta.content === "string" && delta.content) {
                      delta.content = contentFilter ? contentFilter.push(delta.content) : delta.content;
                    }
                    if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
                      delta.reasoning_content = reasoningFilter ? reasoningFilter.push(delta.reasoning_content) : delta.reasoning_content;
                    }
                    if (delta.content === "" && delta.reasoning_content === undefined) {
                      // held entirely for a possible split term — still emit
                      // the chunk (empty delta) so stream timing is unchanged;
                      // the held text is emitted as a tail delta on [DONE].
                    }
                  }
                }
                if (parsed.model) parsed.model = modelName;
                out.push("data: " + JSON.stringify(parsed) + "\n");
              } catch (e) {
                out.push(line + "\n");
              }
            }
            if (out.length) controller.enqueue(new TextEncoder().encode(out.join("")));
          },
          flush(controller) {
            // Drain the decoder and any line that never got its newline. The
            // reader strips separators, so put the "\n" back on the way out.
            const tail = reader.flush();
            for (const line of tail) {
              if (line.startsWith("data: ") && line.slice(6).trim() === "[DONE]") {
                const tailText = contentFilter ? contentFilter.flush() : "";
                const tailReasoning = reasoningFilter ? reasoningFilter.flush() : "";
                if (tailText || tailReasoning) {
                  const tailChoice = { delta: {} };
                  if (tailText) tailChoice.delta.content = tailText;
                  if (tailReasoning) tailChoice.delta.reasoning_content = tailReasoning;
                  tailChoice.model = modelName;
                  controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify({ choices: [tailChoice] }) + "\n"));
                }
                controller.enqueue(new TextEncoder().encode(line + "\n"));
              } else {
                controller.enqueue(new TextEncoder().encode(line + "\n"));
              }
            }
            if (!tail.length) {
              const tailText = contentFilter ? contentFilter.flush() : "";
              const tailReasoning = reasoningFilter ? reasoningFilter.flush() : "";
              if (tailText || tailReasoning) {
                const tailChoice = { delta: {} };
                if (tailText) tailChoice.delta.content = tailText;
                if (tailReasoning) tailChoice.delta.reasoning_content = tailReasoning;
                if (rewrittenModelName !== modelName) tailChoice.model = modelName;
                controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify({ choices: [tailChoice] }) + "\n"));
              }
            }
          }
        });

        // The transform re-frames the stream, so the upstream's framing headers
        // are stale. Say plainly that this is a live SSE stream.
        const sseHeaders = stripFramingHeaders(responseHeaders);
        sseHeaders.set("Content-Type", "text/event-stream; charset=utf-8");
        sseHeaders.set("Cache-Control", "no-cache");
        sseHeaders.set("X-Accel-Buffering", "no");

        const transformedResponse = new Response(response.body.pipeThrough(transform), {
          status: response.status,
          statusText: response.statusText,
          headers: sseHeaders
        });
        if (isStream && isApiPath) {
          return captureStreamUsage(transformedResponse, apiKeyData.id.toString(), path, modelName, env, apiKeyData.id, (u) => recordTokenQuotaUsage(env, usedProviderId, usedTokenIndex, u.total_tokens));
        }
        return transformedResponse;
      }
    } catch (e) {
      // Fallback: return original response
    }
    // Non-200 passthrough (400/404/422) or a parse failure above: the calls
    // counter has not fired yet — record it now (totalTokens=0, no usage).
    if (!tokenUsageRecorded && usedProviderId != null && usedTokenIndex != null) {
      ctx.waitUntil(trackTokenUsage(usedProviderId, usedTokenIndex, env));
      tokenUsageRecorded = true;
    }
  }

  // Default: stream body directly (zero buffer)
  if (isStream && isApiPath) {
    return captureStreamUsage(new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders
    }), apiKeyData.id.toString(), path, modelName, env, apiKeyData.id, (u) => recordTokenQuotaUsage(env, usedProviderId, usedTokenIndex, u.total_tokens));
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders
  });
}

// ─── Anthropic Messages API Handler ─────────────────────────────────────

async function handleAnthropicRequest(request, url, env, ctx, corsHeaders) {
  // API key auth — Claude Code sends `x-api-key`, not `Authorization`.
  const apiKey = extractApiKey(request);
  const apiKeyData = await validateApiKey(env, apiKey);
  if (!apiKeyData) {
    return new Response(JSON.stringify({
      type: 'error', error: { type: 'authentication_error', message: 'Invalid API key' }
    }), { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } });
  }
  touchApiKeyLastUsed(env, ctx, apiKeyData.id);
  { const limitHit = await consumerTokenLimitResponse(env, apiKeyData, "anthropic", corsHeaders); if (limitHit) return limitHit; }

  // Parse body and convert to OpenAI format
  let body;
  try { body = await request.json(); } catch (e) {
    return new Response(JSON.stringify({
      type: 'error', error: { type: 'invalid_request_error', message: 'Request body must be valid JSON' }
    }), { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } });
  }
  const openaiBody = anthropicToOpenAI(body);

  // Resolve model and targets (reuse proxy logic)
  const { targets, rewrittenModel, unknownSlug, availableSlugs, credentialError, quotaError } = await resolveModelAndTargets(env, openaiBody.model);

  if (unknownSlug) {
    return unknownModelResponse(unknownSlug, availableSlugs, "anthropic", corsHeaders);
  }

  if (quotaError) {
    return quotaFailureResponse(quotaError, "anthropic", corsHeaders);
  }

  if (credentialError) {
    return credentialFailureResponse(credentialError, "anthropic", corsHeaders);
  }

  if (targets.length === 0) {
    return new Response(JSON.stringify({
      type: 'error', error: { type: 'invalid_request_error', message: 'No providers available' }
    }), { status: 503, headers: { "Content-Type": "application/json", ...corsHeaders } });
  }

  openaiBody.model = rewrittenModel;

  // Fetch upstream
  const { response, success, target: usedTarget, error: upstreamError } = await fetchUpstream(targets, openaiBody, request.method, env);

  if (!success) {
    return upstreamFailureResponse(upstreamError, "anthropic", corsHeaders);
  }

  const responseModel = body.model;

  const redactionText = await getProviderRedactionText(env);
  const _redactionCatalog = await loadCatalog(env);
  const _redactedProvider = (_redactionCatalog.providers || []).find(cp => cp.id === usedTarget?.providerId) || usedTarget;
  const redactionTerms = redactionText ? providerRedactionTerms(_redactedProvider) : [];

  // Handle streaming
  if (body.stream) {
    // Seed the client's context counter from the request we already have, so
    // Claude Code's context gauge reads realistically on the first turn.
    const transform = openAIStreamToAnthropic(responseModel, estimateTokens(anthropicRequestText(body)), redactionTerms, redactionText);
    const headers = stripFramingHeaders(new Headers(response.headers));
    headers.set("Content-Type", "text/event-stream; charset=utf-8");
    headers.set("Cache-Control", "no-cache");
    headers.set("X-Accel-Buffering", "no");
    headers.set("Access-Control-Allow-Origin", "*");
    if (usedTarget?.providerId != null && usedTarget?.tokenIndex != null) {
      ctx.waitUntil(trackTokenUsage(usedTarget.providerId, usedTarget.tokenIndex, env));
    }
    return captureStreamUsage(new Response(response.body.pipeThrough(transform), { status: 200, headers }), apiKeyData.id.toString(), '/v1/messages', responseModel, env, apiKeyData.id, (u) => recordTokenQuotaUsage(env, usedTarget?.providerId, usedTarget?.tokenIndex, u.total_tokens));
  }

  // Non-streaming: convert response
  const openaiRes = await response.json();
  if (redactionText) applyProviderRedactionToOpenAIJson(openaiRes, redactionTerms, redactionText);
  const anthropicRes = openAIToAnthropic(openaiRes, responseModel);
  const headers = new Headers({ "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  ctx.waitUntil(trackUsage(new Response(JSON.stringify(openaiRes)), apiKeyData.id.toString(), '/v1/messages', responseModel, env, apiKeyData.id));
  if (usedTarget?.providerId != null && usedTarget?.tokenIndex != null) {
    const quotaTokens = openaiRes.usage?.total_tokens || ((openaiRes.usage?.prompt_tokens || 0) + (openaiRes.usage?.completion_tokens || 0));
    ctx.waitUntil(trackTokenUsage(usedTarget.providerId, usedTarget.tokenIndex, env, quotaTokens));
  }
  return new Response(JSON.stringify(anthropicRes), { status: 200, headers });
}

// ─── Gemini API Handler ─────────────────────────────────────────────────

async function handleGeminiRequest(request, url, env, ctx, corsHeaders, model, isStream) {
  // API key auth
  const apiKey = extractApiKey(request);
  const apiKeyData = await validateApiKey(env, apiKey);
  if (!apiKeyData) {
    return new Response(JSON.stringify({
      error: { code: 401, message: 'Invalid API key', status: 'UNAUTHENTICATED' }
    }), { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } });
  }
  touchApiKeyLastUsed(env, ctx, apiKeyData.id);
  { const limitHit = await consumerTokenLimitResponse(env, apiKeyData, "gemini", corsHeaders); if (limitHit) return limitHit; }

  // Parse body and convert to OpenAI format
  let body;
  try { body = await request.json(); } catch (e) {
    return new Response(JSON.stringify({
      error: { code: 400, message: 'Request body must be valid JSON', status: 'INVALID_ARGUMENT' }
    }), { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } });
  }
  const openaiBody = geminiToOpenAI({ ...body, model });

  // Resolve model and targets
  const { targets, rewrittenModel, unknownSlug, availableSlugs, credentialError, quotaError } = await resolveModelAndTargets(env, openaiBody.model);

  if (unknownSlug) {
    return unknownModelResponse(unknownSlug, availableSlugs, "gemini", corsHeaders);
  }

  if (quotaError) {
    return quotaFailureResponse(quotaError, "gemini", corsHeaders);
  }

  if (credentialError) {
    return credentialFailureResponse(credentialError, "gemini", corsHeaders);
  }

  if (targets.length === 0) {
    return new Response(JSON.stringify({
      error: { code: 503, message: 'No providers available', status: 'UNAVAILABLE' }
    }), { status: 503, headers: { "Content-Type": "application/json", ...corsHeaders } });
  }

  openaiBody.model = rewrittenModel;
  openaiBody.stream = isStream;

  // Fetch upstream
  const { response, success, target: usedTarget, error: upstreamError } = await fetchUpstream(targets, openaiBody, request.method, env);

  if (!success) {
    return upstreamFailureResponse(upstreamError, "gemini", corsHeaders);
  }

  const responseModel = model;

  const redactionText = await getProviderRedactionText(env);
  const _redactionCatalog = await loadCatalog(env);
  const _redactedProvider = (_redactionCatalog.providers || []).find(cp => cp.id === usedTarget?.providerId) || usedTarget;
  const redactionTerms = redactionText ? providerRedactionTerms(_redactedProvider) : [];

  // Handle streaming
  if (isStream) {
    const transform = openAIStreamToGemini(redactionTerms, redactionText);
    const headers = stripFramingHeaders(new Headers(response.headers));
    headers.set("Content-Type", "application/json");
    headers.set("Cache-Control", "no-cache");
    headers.set("X-Accel-Buffering", "no");
    headers.set("Access-Control-Allow-Origin", "*");
    if (usedTarget?.providerId != null && usedTarget?.tokenIndex != null) {
      ctx.waitUntil(trackTokenUsage(usedTarget.providerId, usedTarget.tokenIndex, env));
    }
    return captureStreamUsage(new Response(response.body.pipeThrough(transform), { status: 200, headers }), apiKeyData.id.toString(), '/v1beta/models/' + model, responseModel, env, apiKeyData.id, (u) => recordTokenQuotaUsage(env, usedTarget?.providerId, usedTarget?.tokenIndex, u.total_tokens));
  }

  // Non-streaming: convert response
  const openaiRes = await response.json();
  if (redactionText) applyProviderRedactionToOpenAIJson(openaiRes, redactionTerms, redactionText);
  const geminiRes = openAIToGemini(openaiRes, responseModel);
  const headers = new Headers({ "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  ctx.waitUntil(trackUsage(new Response(JSON.stringify(openaiRes)), apiKeyData.id.toString(), '/v1beta/models/' + model, responseModel, env, apiKeyData.id));
  if (usedTarget?.providerId != null && usedTarget?.tokenIndex != null) {
    const quotaTokens = openaiRes.usage?.total_tokens || ((openaiRes.usage?.prompt_tokens || 0) + (openaiRes.usage?.completion_tokens || 0));
    ctx.waitUntil(trackTokenUsage(usedTarget.providerId, usedTarget.tokenIndex, env, quotaTokens));
  }
  return new Response(JSON.stringify(geminiRes), { status: 200, headers });
}

// ─── Shared Proxy Helpers ───────────────────────────────────────────────

async function resolveModelAndTargets(env, modelName) {
  let rewrittenModel = modelName;
  let unknownSlug = null;
  let credentialError = null;

  // Enabled providers + alias map from the isolate catalog cache (one
  // loadCatalog serves proxy, Anthropic, Gemini and /models alike).
  const catalog = await loadCatalog(env);
  const customProviders = catalog.providers;

  let targets = [];
  const aliasMap = catalog.aliasMap;
  let aliasRewritten = false;

  // Bare alias (no slug): exactly one provider owns this public name → route
  // straight there with the real upstream id (owner's bare form — a
  // maker-prefixed alias value must never reach the upstream).
  if (!rewrittenModel.includes("/")) {
    const realModel = aliasMap[rewrittenModel];
    if (realModel) {
      const advertisers = providersAdvertising(customProviders, realModel);
      rewrittenModel = upstreamModelId(customProviders, realModel, advertisers.length === 1 ? advertisers[0] : null);
      aliasRewritten = true;
      if (advertisers.length === 1) {
        const cp = advertisers[0];
        const providerTargets = await selectProviderTargets(cp, env, { type: "custom" });
        if (providerTargets.length) {
          targets = providerTargets;
        } else {
          credentialError = providerUnusableReason(cp);
        }
      }
    }
  }

  // Slug routing
  if (targets.length === 0 && !aliasRewritten && rewrittenModel !== 'unknown' && rewrittenModel.includes("/")) {
    const slashIndex = rewrittenModel.indexOf("/");
    const slug = rewrittenModel.substring(0, slashIndex);
    const actualModel = rewrittenModel.substring(slashIndex + 1);

    let matched = false;
    for (const cp of customProviders) {
      if ((cp.slug || providerSlug(cp.name)) === slug) {
        matched = true;
        const providerTargets = await selectProviderTargets(cp, env);
        if (providerTargets.length) {
          for (const t of providerTargets) t.type = "custom";
          targets = providerTargets;
          const aliased = aliasMap[actualModel];
          rewrittenModel = aliased ? upstreamModelId(customProviders, aliased, cp) : actualModel;
          break;
        }
        credentialError = providerUnusableReason(cp);
      }
    }
    // Same rule as proxyRequest: a slug that matches nothing is a client mistake,
    // not something to broadcast to every provider. The guard keeps genuinely
    // slash-containing upstream model ids working.
    if (!matched && !advertisesModel(customProviders, modelName)) unknownSlug = slug;
  }

  // General pool fallback
  if (targets.length === 0 && customProviders.length > 0 && !unknownSlug && !credentialError) {
    for (const cp of customProviders) {
      targets.push(...await selectProviderTargets(cp, env, { type: "custom" }));
    }
  }

  const quotaError = credentialError && credentialError.includes("token quota") ? credentialError : null;
  return {
    targets, rewrittenModel, unknownSlug, credentialError: quotaError ? null : credentialError, quotaError,
    availableSlugs: customProviders.map(cp => cp.slug || providerSlug(cp.name)),
  };
}

// Why a provider that matched a slug could not serve the request. A provider
// whose every token is missing a companion credential used to fall through to
// the general pool and come back as "unknown provider slug", which is both
// wrong and useless — the provider is right there, one field short.
function providerUnusableReason(provider) {
  const fields = parseCredentialFields(provider.credential_fields);
  const tokens = parseTokens(provider.tokens);
  if (tokens.length === 0) return `${provider.name} has no API tokens configured`;
  const enabled = tokens.filter(t => t.enabled);
  if (enabled.length === 0) return `${provider.name} has no enabled API tokens`;
  const missing = new Set();
  for (const t of enabled) {
    for (const f of fields) if (f.required && !(t.extras || {})[f.key]) missing.add(f.label || f.key);
  }
  if (missing.size) {
    return `${provider.name}: every enabled token is missing credential field(s): ${[...missing].join(", ")}`;
  }
  // Credentials are complete, yet selectToken picked nothing: every enabled
  // token carrying a quota is over its TPM/TPD limit.
  if (enabled.some(t => normalizeLimit(t.tpm) > 0 || normalizeLimit(t.tpd) > 0)) {
    return `${provider.name}: all enabled tokens have reached their token quota (TPM/TPD)`;
  }
  return `${provider.name} has no usable API tokens`;
}

// Does any enabled provider actually advertise this exact model id? Some
// upstreams serve ids that contain a slash, which would otherwise be mistaken
// for one of our `provider-slug/model` references.
function advertisesModel(customProviders, modelName) {
  for (const cp of customProviders) {
    try {
      const models = JSON.parse(cp.fetched_models || "[]");
      if (Array.isArray(models) && models.some(m => (m?.id || m) === modelName)) return true;
    } catch (e) { /* unparseable cache — treat as no match */ }
  }
  return false;
}

// `fetched_models` holds either bare id strings (written when a provider was
// seeded by hand or by an older version) or full model objects. /models used to
// assume objects and silently skip every entry when it got strings, so a
// provider whose /v1/models endpoint is unreachable from the Worker — cached,
// strings — advertised nothing and Cline's model dropdown came up empty.
function parseCachedModels(fetchedModels) {
  let models;
  try {
    models = JSON.parse(fetchedModels || "[]");
  } catch (e) {
    return [];
  }
  if (!Array.isArray(models)) return [];
  return models.map(m => {
    if (typeof m === "string") return { id: m, name: m, context_window: null, capabilities: {}, created: null };
    return {
      id: m?.id || m?.name || "",
      name: m?.name || m?.id || "",
      context_window: m?.context_window || m?.context_length || null,
      capabilities: m?.capabilities || {},
      created: m?.created || null
    };
  });
}

// Normalize an OpenAI request's `tools` array so whatever dialect the agent
// sent arrives upstream in canonical OpenAI shape. Two broken shapes show up
// in the wild: Anthropic-form tools forwarded verbatim to an OpenAI upstream
// ({name, description, input_schema} — most providers then see nameless tools
// and refuse/error), and function wrappers missing `type:"function"`. Tools
// already canonical pass through untouched (same object identity impossible
// after JSON round-trip, but same content). Returns the (possibly new) array;
// non-array / empty input returns the original value untouched.
function normalizeOpenAITools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return tools;
  const out = [];
  let changed = false;
  for (const t of tools) {
    if (!t || typeof t !== "object") { out.push(t); continue; }
    const fn = (t.function && typeof t.function === "object") ? t.function : null;
    if (fn && typeof fn.name === "string" && fn.name) {
      if (t.type === "function") { out.push(t); continue; }
      changed = true;
      out.push({ type: "function", function: fn });
      continue;
    }
    // Anthropic-form (or flat) tool: name/description/input_schema at top level.
    const name = t.name;
    if (typeof name === "string" && name) {
      changed = true;
      out.push({
        type: "function",
        function: {
          name,
          ...(t.description ? { description: t.description } : {}),
          parameters: t.input_schema ?? t.parameters ?? { type: "object", properties: {} }
        }
      });
      continue;
    }
    out.push(t);
  }
  return changed ? out : tools;
}

// Pull a human-readable reason out of an upstream error body, so a provider
// rejection (bad key, quota, region block, ...) reaches the client verbatim
// instead of being reduced to a generic "All providers failed".
function extractUpstreamError(bodyText) {
  if (!bodyText) return "";
  try {
    const parsed = JSON.parse(bodyText);
    const err = parsed?.error;
    if (typeof err === "string") return err;
    if (err?.message) return err.message;
    if (parsed?.message) return parsed.message;
    if (err?.type) return err.type;
  } catch (e) {
    // Not JSON (HTML error page or plain text) — fall through to raw text
  }
  return bodyText.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().substring(0, 300);
}

const UPSTREAM_ATTEMPT_TIMEOUT_MS = 30000;

async function fetchUpstream(targets, openaiBody, method, env) {
  let lastException = null;     // most recent network/timeout failure
  let lastUpstreamError = null; // most recent non-OK response from a provider

  for (const target of targets) {
    if (target.missingFields?.length) {
      const rt0 = await getProviderRedactionText(env).catch(() => "");
      const credMsg = credentialProblem(target);
      lastException = { status: 400, message: rt0 ? redactProviderText(credMsg, providerRedactionTerms(target), rt0) : credMsg, providerId: target.providerId ?? null };
      continue;
    }

    let targetBaseUrl = target.url.replace(/\/v1\/?$/, "");
    const targetUrl = appendCredentialQuery(targetBaseUrl + "/v1/chat/completions", target);

    const headers = new Headers({ "Content-Type": "application/json" });
    applyCredentialHeaders(headers, target);

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), UPSTREAM_ATTEMPT_TIMEOUT_MS);

      const response = await egressFetch(target, targetUrl, {
        method,
        headers,
        body: JSON.stringify(openaiBody),
        signal: controller.signal
      }, env);
      clearTimeout(timeout);

      // Failover: ANY non-200 (401/403 bad key, 404 dead model, 422, 429
      // quota, 5xx outage, HTML error page) moves to the next token /
      // provider. The caller only ever sees success or the final error
      // once every target has been tried — never an intermediate one.
      const ct = response.headers.get("content-type") || "";
      const isHtml200 = response.ok && ct.includes("text/html");
      if (response.ok && !isHtml200) {
        tokenCircuitReset(target.providerId, target.tokenIndex);
        return { response, success: true, target, error: null };
      }

      const bodyText = await response.text().catch(() => "");
      tokenCircuitTrip(target.providerId, target.tokenIndex);
      const rawMsg = extractUpstreamError(bodyText) || response.statusText || `HTTP ${response.status}`;
      const rt = await getProviderRedactionText(env).catch(() => "");
      lastUpstreamError = {
        status: response.status,
        message: rt ? redactProviderText(rawMsg, providerRedactionTerms(target), rt) : rawMsg,
        providerId: target.providerId ?? null
      };
      lastException = {
        status: response.status,
        message: lastUpstreamError.message,
        providerId: target.providerId ?? null,
      };
    } catch (e) {
      tokenCircuitTrip(target.providerId, target.tokenIndex);
      lastException = {
        status: 502,
        message: e.name === "AbortError"
          ? `Upstream request timed out after ${Math.round(UPSTREAM_ATTEMPT_TIMEOUT_MS / 1000)}s`
          : (e.message || "Upstream connection failed"),
        providerId: target.providerId ?? null
      };
    }
  }
  return { response: null, success: false, target: null, error: lastUpstreamError || lastException };
}

// Upstream statuses whose meaning the client can act on directly. Everything
// else (401/403 key or region blocks, 5xx outages) is reported as 502 so a
// provider rejection isn't mistaken for a problem with the gateway API key.
const UPSTREAM_PASSTHROUGH_STATUSES = [400, 404, 429];

// Statuses that mean the request itself is wrong, so every provider would reject
// it identically and retrying is pointless. 401/403/429/5xx are deliberately
// absent: those vary per provider (key, region, quota, outage) and are worth
// retrying against the next target.
const PASSTHROUGH_UPSTREAM_STATUSES = [400, 404, 422];

// A `slug/model` whose slug matches no configured provider is almost always a
// typo or a stale client config. Answer with the list of slugs that do exist
// instead of forwarding the name upstream, where every provider rejects a model
// that literally does not exist and the client sees an opaque error.
function unknownModelResponse(slug, availableSlugs, format, corsHeaders) {
  const available = availableSlugs && availableSlugs.length
    ? availableSlugs.join(", ")
    : "none configured";
  const message = `Unknown provider slug '${slug}'. Available: ${available}`;

  const body = format === "gemini"
    ? { error: { code: 404, message, status: "NOT_FOUND" } }
    : format === "anthropic"
      ? { type: "error", error: { type: "invalid_request_error", message } }
      : { error: { message, type: "invalid_request_error", code: "model_not_found" } };

  return new Response(JSON.stringify(body), {
    status: 404,
    headers: { "Content-Type": "application/json", ...corsHeaders }
  });
}

// The provider exists and was picked, but its credentials are incomplete. That
// is a configuration problem on this gateway, not a bad model name, so it says
// which field to fill in instead of sending the request somewhere else.
function credentialFailureResponse(message, format, corsHeaders) {
  const body = format === "gemini"
    ? { error: { code: 400, message, status: "INVALID_ARGUMENT" } }
    : format === "anthropic"
      ? { type: "error", error: { type: "invalid_request_error", message } }
      : { error: { message, type: "invalid_request_error", code: "invalid_credential" } };

  return new Response(JSON.stringify(body), {
    status: 400,
    headers: { "Content-Type": "application/json", ...corsHeaders }
  });
}

function quotaFailureResponse(message, format, corsHeaders) {
  const body = format === "gemini"
    ? { error: { code: 429, message, status: "RESOURCE_EXHAUSTED" } }
    : format === "anthropic"
      ? { type: "error", error: { type: "rate_limit_error", message } }
      : { error: { message, type: "rate_limit_error", code: "rate_limit_exceeded" } };

  return new Response(JSON.stringify(body), {
    status: 429,
    headers: { "Content-Type": "application/json", "Retry-After": "60", ...corsHeaders }
  });
}

function upstreamFailureResponse(upstreamError, format, corsHeaders) {
  const status = UPSTREAM_PASSTHROUGH_STATUSES.includes(upstreamError?.status)
    ? upstreamError.status
    : 502;

  const message = upstreamError
    ? `Upstream provider error (${upstreamError.status}): ${upstreamError.message}`
    : "All providers failed";

  const body = format === "gemini"
    ? { error: { code: status, message, status: "UNAVAILABLE", upstream_status: upstreamError?.status ?? null } }
    : { type: "error", error: { type: "api_error", message, upstream_status: upstreamError?.status ?? null } };

  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders }
  });
}

// ─── Format Conversion Functions ────────────────────────────────────────

// Anthropic Messages API → OpenAI format.
//
// The tool mapping is the part that matters for agent clients: Claude Code and
// Cline express every file edit and shell command as a tool call, so dropping
// tools here means the agent never gets a call back and waits forever. Two
// structures have to survive the trip in each direction:
//   tools [{name, description, input_schema}]                 → OpenAI tools
//   assistant tool_use blocks                                 → assistant tool_calls
//   user tool_result blocks                                   → role:'tool' messages
function anthropicToOpenAI(body) {
  const messages = [];

  // System message
  if (body.system) {
    const sysText = typeof body.system === 'string' ? body.system
      : Array.isArray(body.system) ? body.system.map(b => b.text || '').join('\n')
      : '';
    if (sysText) messages.push({ role: 'system', content: sysText });
  }

  for (const msg of (body.messages || [])) {
    if (typeof msg.content === 'string') {
      messages.push({ role: msg.role, content: msg.content });
      continue;
    }
    if (!Array.isArray(msg.content)) continue;

    if (msg.role === 'assistant') {
      const text = msg.content.filter(b => b.type === 'text').map(b => b.text || '').join('\n');
      const toolUses = msg.content.filter(b => b.type === 'tool_use');
      if (toolUses.length > 0) {
        messages.push({
          role: 'assistant',
          content: text || null,
          tool_calls: toolUses.map(b => ({
            id: b.id,
            type: 'function',
            function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) }
          }))
        });
      } else {
        messages.push({ role: 'assistant', content: text });
      }
      continue;
    }

    // User turn. A tool_result must become its own role:'tool' message, because
    // OpenAI requires it to follow the assistant message carrying that
    // tool_call_id — folding it into the user text (as this used to do) loses
    // the call/result pairing and the provider rejects or ignores it.
    const textParts = msg.content.filter(b => b.type !== 'tool_result');
    const results = msg.content.filter(b => b.type === 'tool_result');

    if (textParts.length > 0) {
      const text = textParts.map(b => {
        if (b.type === 'text') return b.text || '';
        if (b.type === 'image') return '[Image]';
        return '';
      }).filter(Boolean).join('\n');
      if (text) messages.push({ role: 'user', content: text });
    }

    for (const result of results) {
      messages.push({
        role: 'tool',
        tool_call_id: result.tool_use_id,
        content: normalizeToolResult(result.content)
      });
    }
  }

  const out = {
    model: body.model,
    messages,
    max_tokens: body.max_tokens || 4096,
    temperature: body.temperature,
    top_p: body.top_p,
    stream: body.stream || false,
    stop: body.stop_sequences
  };

  // Omit tools entirely when there are none: several providers 400 on `tools: []`.
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    out.tools = body.tools.map(t => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.input_schema ?? { type: 'object', properties: {} }
      }
    }));
  }

  // `disable_parallel_tool_use` has no OpenAI equivalent and is dropped.
  const choice = body.tool_choice;
  if (choice && typeof choice === 'object') {
    if (choice.type === 'auto') out.tool_choice = 'auto';
    else if (choice.type === 'any') out.tool_choice = 'required';
    else if (choice.type === 'tool' && choice.name) {
      out.tool_choice = { type: 'function', function: { name: choice.name } };
    }
  } else if (typeof choice === 'string' && choice) {
    out.tool_choice = choice;
  }

  return out;
}

// OpenAI finish_reason → Anthropic stop_reason. Passing the OpenAI value through
// (as this used to) sends `tool_calls`, which is not a valid Anthropic
// stop_reason and makes the client mis-handle the turn.
const ANTHROPIC_STOP_REASONS = {
  stop: 'end_turn',
  length: 'max_tokens',
  tool_calls: 'tool_use',
  function_call: 'tool_use',
  content_filter: 'end_turn'
};

// OpenAI format → Anthropic Messages response
function openAIToAnthropic(openaiRes, model) {
  const choice = openaiRes.choices?.[0];
  const content = [];

  if (choice?.message?.content) {
    content.push({ type: 'text', text: choice.message.content });
  }

  for (const call of (choice?.message?.tool_calls || [])) {
    content.push({
      type: 'tool_use',
      id: call.id || `toolu_${Date.now().toString(36)}`,
      name: call.function?.name || '',
      input: safeParseJson(call.function?.arguments)
    });
  }

  // Some OpenAI-compatible upstreams still answer with the legacy single
  // `function_call` object instead of the `tool_calls` array.
  const legacyCall = choice?.message?.function_call;
  if (legacyCall && !(choice?.message?.tool_calls || []).length) {
    content.push({
      type: 'tool_use',
      id: `toolu_${Date.now().toString(36)}`,
      name: legacyCall.name || '',
      input: safeParseJson(legacyCall.arguments)
    });
  }

  return {
    id: openaiRes.id || `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    content,
    model: model || openaiRes.model,
    stop_reason: ANTHROPIC_STOP_REASONS[choice?.finish_reason] || 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: openaiRes.usage?.prompt_tokens || 0,
      output_tokens: openaiRes.usage?.completion_tokens || 0,
      cache_read_input_tokens: usageCacheTokens(openaiRes.usage),
      cache_creation_input_tokens: 0
    }
  };
}

// Gemini API → OpenAI format
function geminiToOpenAI(body) {
  const messages = [];

  for (const content of (body.contents || [])) {
    const role = content.role === 'user' ? 'user' : 'assistant';
    let text = '';
    if (Array.isArray(content.parts)) {
      text = content.parts.map(p => p.text || '').join('\n');
    }
    if (text) messages.push({ role, content: text });
  }

  // System instruction
  if (body.systemInstruction?.parts) {
    const sysText = body.systemInstruction.parts.map(p => p.text || '').join('\n');
    if (sysText) messages.unshift({ role: 'system', content: sysText });
  }

  return {
    model: body.model || 'gemini-pro',
    messages,
    max_tokens: body.generationConfig?.maxOutputTokens || 4096,
    temperature: body.generationConfig?.temperature,
    top_p: body.generationConfig?.topP,
    stream: false
  };
}

// OpenAI finish_reason → Gemini finishReason. The raw OpenAI value used to be
// passed through, so a tool-calling or truncated response came back with
// `finishReason: "tool_calls"` / `"length"`, neither of which is a value in
// Gemini's enum.
const GEMINI_FINISH_REASONS = {
  stop: 'STOP',
  length: 'MAX_TOKENS',
  tool_calls: 'STOP',
  function_call: 'STOP',
  content_filter: 'SAFETY'
};

// OpenAI format → Gemini response
function openAIToGemini(openaiRes, model) {
  const choice = openaiRes.choices?.[0];
  const parts = [];

  if (choice?.message?.content) parts.push({ text: choice.message.content });

  // Gemini expresses a tool call as a `functionCall` part; without this a
  // tool-driven Gemini client is handed an empty candidate and stalls.
  for (const call of (choice?.message?.tool_calls || [])) {
    if (call?.function?.name) {
      parts.push({ functionCall: { name: call.function.name, args: safeParseJson(call.function.arguments) } });
    }
  }
  if (!parts.length) parts.push({ text: '' });

  return {
    candidates: [{
      content: { parts, role: 'model' },
      finishReason: GEMINI_FINISH_REASONS[choice?.finish_reason] || 'STOP'
    }],
    usageMetadata: {
      promptTokenCount: openaiRes.usage?.prompt_tokens || 0,
      candidatesTokenCount: openaiRes.usage?.completion_tokens || 0,
      totalTokenCount: openaiRes.usage?.total_tokens || 0,
      cachedContentTokenCount: usageCacheTokens(openaiRes.usage)
    },
    modelVersion: model || openaiRes.model
  };
}

// ─── Streaming Format Converters ────────────────────────────────────────

// TransformStream: OpenAI SSE → Anthropic SSE.
//
// A stateful incremental parser. The previous version emitted content_block_start
// on every content delta instead of once per block, never emitted message_delta
// (so the client never learned stop_reason), ignored streaming tool calls
// entirely, and built its JSON by hand with `.replace(/"/g,'\\"')` — which
// corrupts any backslash, tab, CR or control character, i.e. exactly what appears
// in the code an agent writes, yielding invalid JSON the client silently drops.
//
// The block-index bookkeeping is the contract that matters: text and tool_use
// blocks share one monotonic index sequence, each content_block_start claims the
// next index, and every later delta/stop refers back to the index of the block it
// belongs to.
function openAIStreamToAnthropic(model, inputTokensHint = 0, redactionTerms = null, redactionText = "") {
  const encoder = new TextEncoder();
  const reader = createSSELineReader();
  const textFilter = (redactionText && redactionTerms?.length)
    ? createProviderTextStreamFilter(redactionTerms, redactionText) : null;

  const st = {
    messageStarted: false,
    messageId: null,
    nextBlockIndex: 0,
    openIndex: null,         // index of the currently open content block
    openType: null,          // 'text' | 'tool_use' | null
    openToolCallIndex: null, // which OpenAI tool_calls[].index that block belongs to
    stopReason: null,
    usage: null,
    finishEmitted: false,
    // Rendered Anthropic blocks per OpenAI tool_calls[].index. Anthropic
    // blocks are strictly sequential (open → deltas → stop, never reopened),
    // but OpenAI upstreams interleave parallel calls (0,1,0,1…) and send
    // id/name only on the first fragment. Remembering each call's block
    // (and buffering late fragments after a switch) keeps exactly ONE named
    // tool_use block per call; the old single-open-block machine closed and
    // REOPENED fragments as nameless `toolu_N` blocks with empty names,
    // which strict agent clients (OpenCode/Claude SDK) reject or execute
    // with no tool name.
    toolBlocks: new Map(),   // callIndex -> { blockIndex, id, name, buffer, stopped }
    textBlock: null          // { blockIndex, stopped } — at most one text block
  };

  const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

  const emitBlockStop = (controller, blockIndex) => {
    controller.enqueue(encoder.encode(sse('content_block_stop', {
      type: 'content_block_stop', index: blockIndex
    })));
  };

  const closeOpenBlock = (controller) => {
    if (st.openIndex === null) return;
    emitBlockStop(controller, st.openIndex);
    if (st.openType === 'tool_use' && st.openToolCallIndex !== null && st.openToolCallIndex !== undefined) {
      const rec = st.toolBlocks.get(st.openToolCallIndex);
      if (rec && !rec.stopped) rec.stopped = true;
    }
    if (st.openType === 'text' && st.textBlock && !st.textBlock.stopped) st.textBlock.stopped = true;
    st.openIndex = null;
    st.openType = null;
    st.openToolCallIndex = null;
  };

  const openTextBlock = (controller) => {
    closeOpenBlock(controller);
    st.openIndex = st.nextBlockIndex++;
    st.openType = 'text';
    st.textBlock = { blockIndex: st.openIndex, stopped: false };
    controller.enqueue(encoder.encode(sse('content_block_start', {
      type: 'content_block_start',
      index: st.openIndex,
      content_block: { type: 'text', text: '' }
    })));
  };

  // Ensure the block for OpenAI tool_calls[callIndex] is the open one.
  //
  // Anthropic's streaming contract is strictly sequential PRIMARY order:
  // blocks open in index order, each is stopped exactly once, and no delta
  // may arrive for a block after its stop — but blocks themselves are
  // addressed by index, so a delta for block N arriving while block M>N is
  // open is well-formed as long as every block is STARTED once (named, on
  // first sight), EVERY delta precedes its stop, and stops are emitted once
  // in index order at the end. OpenAI upstreams interleave parallel calls
  // (0,1,0,1…) with id/name only on the first fragment; the old machine
  // closed and reopened those fragments as nameless `toolu_N` blocks.
  //
  // So: first sight opens the one named block for that call. While another
  // block is open, this call's fragments BUFFER in its record instead of
  // emitting out-of-order deltas; when the interleaving returns to it, the
  // buffer flushes as deltas. A block is NEVER stopped mid-stream (its
  // `stopped` flag is only set by closeAllBlocks at finish), so a switch
  // back never needs a second start. Text superseding tools (or vice versa)
  // is the one exception: the text block opens after closing the open tool
  // block — but that close is the record's stop, marked so finish() does
  // not stop it twice; any later fragments for it would be dropped into
  // `droppedArgs`... in practice providers don't resume a call after text,
  // and buffering them here keeps the stream valid regardless.
  const activateToolBlock = (controller, callIndex, id, name) => {
    let rec = st.toolBlocks.get(callIndex);
    if (!rec) {
      const blockIndex = st.nextBlockIndex++;
      rec = { blockIndex, id: id || `toolu_${blockIndex}`, name: name || '', buffer: '', stopped: false };
      st.toolBlocks.set(callIndex, rec);
      // Opening a tool block while text is open closes the text block (its
      // stop is terminal — text never resumes after tools in one message).
      if (st.openType === 'text') closeOpenBlock(controller);
      else if (st.openIndex !== null && st.openIndex !== blockIndex) {
        // Another tool block is open: switch WITHOUT stopping it — it stays
        // start-only until finish() stops everything in index order.
        st.openIndex = null; st.openType = null; st.openToolCallIndex = null;
      }
      st.openIndex = blockIndex;
      st.openType = 'tool_use';
      st.openToolCallIndex = callIndex;
      controller.enqueue(encoder.encode(sse('content_block_start', {
        type: 'content_block_start',
        index: blockIndex,
        // Only the first fragment of a call carries id/name; later fragments are
        // arguments only, which is why blocks are keyed by OpenAI's index.
        content_block: { type: 'tool_use', id: rec.id, name: rec.name, input: {} }
      })));
      return rec;
    }
    // Late-arriving id/name on a later fragment fills in a nameless open.
    if (id && (!rec.id || rec.id.startsWith('toolu_'))) rec.id = id;
    if (name && !rec.name) rec.name = name;
    if (st.openIndex !== rec.blockIndex) {
      if (st.openType === 'text') closeOpenBlock(controller);
      else { st.openIndex = null; st.openType = null; st.openToolCallIndex = null; }
      st.openIndex = rec.blockIndex;
      st.openType = 'tool_use';
      st.openToolCallIndex = callIndex;
      if (rec.buffer) {
        controller.enqueue(encoder.encode(sse('content_block_delta', {
          type: 'content_block_delta',
          index: rec.blockIndex,
          delta: { type: 'input_json_delta', partial_json: rec.buffer }
        })));
        rec.buffer = '';
      }
    }
    return rec;
  };

  const emitToolArgs = (controller, rec, args) => {
    if (!args) return;
    if (st.openIndex === rec.blockIndex) {
      controller.enqueue(encoder.encode(sse('content_block_delta', {
        type: 'content_block_delta',
        index: rec.blockIndex,
        delta: { type: 'input_json_delta', partial_json: args }
      })));
    } else {
      rec.buffer += args;
    }
  };

  // Stop every started block exactly once, in index order. Called by
  // finish(). Blocks already stopped via closeOpenBlock (text superseded
  // by tools, or the final open block closed by a text open) carry
  // stopped=true and are skipped — the old version re-stopped them here,
  // producing duplicate content_block_stop events strict clients reject.
  const closeAllBlocks = (controller) => {
    const all = [];
    if (st.textBlock) all.push(st.textBlock);
    for (const rec of st.toolBlocks.values()) all.push(rec);
    all.sort((a, b) => a.blockIndex - b.blockIndex);
    for (const rec of all) {
      if (rec.stopped) continue;
      // A still-open block with buffered fragments (interleave never
      // returned to it) flushes its deltas immediately before its stop.
      if (rec.buffer) {
        controller.enqueue(encoder.encode(sse('content_block_delta', {
          type: 'content_block_delta',
          index: rec.blockIndex,
          delta: { type: 'input_json_delta', partial_json: rec.buffer }
        })));
        rec.buffer = '';
      }
      emitBlockStop(controller, rec.blockIndex);
      rec.stopped = true;
    }
    st.openIndex = null;
    st.openType = null;
    st.openToolCallIndex = null;
  };

  const startMessage = (controller) => {
    if (st.messageStarted) return;
    st.messageStarted = true;
    controller.enqueue(encoder.encode(sse('message_start', {
      type: 'message_start',
      message: {
        id: st.messageId || `msg_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: inputTokensHint, output_tokens: 0 }
      }
    })));
  };

  const finish = (controller) => {
    if (st.finishEmitted) return;
    st.finishEmitted = true;
    // A stream carrying only a finish_reason never opened a block, and one that
    // ended early never sent message_start — both still have to be closed out or
    // the client waits forever for a terminal event.
    startMessage(controller);
    closeAllBlocks(controller);
    controller.enqueue(encoder.encode(sse('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: st.stopReason || 'end_turn', stop_sequence: null },
      usage: {
        output_tokens: st.usage?.completion_tokens || 0,
        cache_read_input_tokens: usageCacheTokens(st.usage),
        cache_creation_input_tokens: 0
      }
    })));
    controller.enqueue(encoder.encode(sse('message_stop', { type: 'message_stop' })));
  };

  const handleLine = (line, controller) => {
    if (st.finishEmitted) return;
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const payload = trimmed.slice(5).trim();
    if (!payload) return;
    if (payload === '[DONE]') { finish(controller); return; }

    let parsed;
    try { parsed = JSON.parse(payload); } catch (e) { return; }

    if (!st.messageId && parsed.id) st.messageId = parsed.id;
    // Providers using stream_options.include_usage send usage on a trailing chunk
    // whose choices array is empty, so capture it before bailing out below.
    if (parsed.usage) st.usage = parsed.usage;

    const choice = parsed.choices?.[0];
    // A usage-only trailing chunk (choices: []) is the last word on cache
    // accounting — returning here without flushing loses it, and the final
    // message_delta goes out with zero cache fields. Flush now.
    if (!choice) {
      if (parsed.usage) finish(controller);
      return;
    }
    if (!st.messageStarted) startMessage(controller);

    const delta = choice.delta || {};

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      const visibleText = textFilter ? textFilter.push(delta.content) : delta.content;
      if (visibleText) {
        if (st.openType !== 'text') openTextBlock(controller);
        controller.enqueue(encoder.encode(sse('content_block_delta', {
          type: 'content_block_delta',
          index: st.openIndex,
          delta: { type: 'text_delta', text: visibleText }
        })));
      }
    }

    for (const call of (delta.tool_calls || [])) {
      const callIndex = call.index ?? 0;
      const rec = activateToolBlock(controller, callIndex, call.id, call.function?.name);
      // Arguments stream in as fragments and are forwarded verbatim — the client
      // reassembles partial_json itself. Parsing them here would have to fail on
      // every intermediate fragment, since each one is incomplete JSON by design.
      // Interleaved parallel calls buffer into their own block (see activateToolBlock).
      const args = call.function?.arguments;
      if (typeof args === 'string' && args.length > 0) emitToolArgs(controller, rec, args);
    }

    // Legacy single-call streaming shape used by some OpenAI-compatible upstreams.
    if (delta.function_call) {
      const rec = activateToolBlock(controller, -1, null, delta.function_call.name);
      if (typeof delta.function_call.arguments === 'string' && delta.function_call.arguments.length > 0) {
        emitToolArgs(controller, rec, delta.function_call.arguments);
      }
    }

    if (choice.finish_reason) {
      st.stopReason = ANTHROPIC_STOP_REASONS[choice.finish_reason] || 'end_turn';
    }
  };

  return new TransformStream({
    transform(chunk, controller) {
      for (const line of reader.push(chunk)) handleLine(line, controller);
    },
    flush(controller) {
      // Not every provider sends [DONE]; without this the stream would end with
      // an open block and no message_stop.
      for (const line of reader.flush()) handleLine(line, controller);
      if (textFilter) {
        const tailText = textFilter.flush();
        if (tailText) {
          if (!st.messageStarted) startMessage(controller);
          if (st.openType !== 'text') openTextBlock(controller);
          controller.enqueue(encoder.encode(sse('content_block_delta', {
            type: 'content_block_delta',
            index: st.openIndex,
            delta: { type: 'text_delta', text: tailText }
          })));
        }
      }
      finish(controller);
    }
  });
}

// TransformStream: OpenAI SSE → Gemini streaming
function openAIStreamToGemini(redactionTerms = null, redactionText = "") {
  const encoder = new TextEncoder();
  const reader = createSSELineReader();
  const textFilter = (redactionText && redactionTerms?.length)
    ? createProviderTextStreamFilter(redactionTerms, redactionText) : null;
  let done = false;
  let usage = null;

  const finishGemini = (controller) => {
    if (done) return;
    done = true;
    const payload = { done: true };
    if (usage) payload.usageMetadata = usage;
    controller.enqueue(encoder.encode(JSON.stringify(payload) + '\n'));
  };

  const handleLine = (line, controller) => {
    if (done) return;
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const payload = trimmed.slice(5).trim();
    if (!payload) return;
    if (payload === '[DONE]') { finishGemini(controller); return; }

    let parsed;
    try { parsed = JSON.parse(payload); } catch (e) { return; }
    if (parsed.usage) {
      usage = {
        promptTokenCount: parsed.usage.prompt_tokens || 0,
        candidatesTokenCount: parsed.usage.completion_tokens || 0,
        totalTokenCount: parsed.usage.total_tokens || ((parsed.usage.prompt_tokens || 0) + (parsed.usage.completion_tokens || 0)),
        cachedContentTokenCount: usageCacheTokens(parsed.usage)
      };
      // Usage-only trailing chunk (choices: []): flush the cached-token
      // metadata now instead of waiting for a [DONE] that may never come.
      if (!parsed.choices?.length) finishGemini(controller);
    }
    const delta = parsed.choices?.[0]?.delta;
    if (delta?.content) {
      const visibleText = textFilter ? textFilter.push(delta.content) : delta.content;
      if (visibleText) {
        controller.enqueue(encoder.encode(JSON.stringify({
          candidates: [{ content: { parts: [{ text: visibleText }], role: 'model' }, finishReason: 'STOP' }]
        }) + '\n'));
      }
    }
  };

  return new TransformStream({
    transform(chunk, controller) {
      for (const line of reader.push(chunk)) handleLine(line, controller);
    },
    flush(controller) {
      for (const line of reader.flush()) handleLine(line, controller);
      if (textFilter) {
        const tailText = textFilter.flush();
        if (tailText && !done) {
          controller.enqueue(encoder.encode(JSON.stringify({
            candidates: [{ content: { parts: [{ text: tailText }], role: 'model' }, finishReason: 'STOP' }]
          }) + '\n'));
        }
      }
      finishGemini(controller);
    }
  });
}

// ─── Usage Tracking (lightweight — no response body cloning) ────────────
//
// Provider prompt-cache accounting. Whether a call was cache-served is read
// from the upstream's own usage object — never guessed from timings or
// request content:
//   OpenAI / OpenAI-compatible : usage.prompt_tokens_details.cached_tokens
//   Anthropic (message_delta)  : usage.cache_read_input_tokens
//   DeepSeek / others          : usage.prompt_cache_hit_tokens
//   Gemini                     : usageMetadata.cachedContentTokenCount
// A call counts as "cached" when the provider reports > 0 cached prompt
// tokens; everything else (including streams whose upstream never reports
// usage) is a normal call. The Anthropic stream adapter already merges
// message_start's cache fields into the usage captureStreamUsage sees, so
// no per-path handling is needed there.

function usageCacheTokens(usage) {
  if (!usage || typeof usage !== "object") return 0;
  const candidates = [
    usage.prompt_tokens_details?.cached_tokens,
    usage.input_tokens_details?.cached_tokens,
    usage.prompt_cache_hit_tokens,
    usage.cache_read_input_tokens,
    usage.cachedContentTokenCount,
    usage.cached_tokens,
  ];
  for (const value of candidates) {
    const n = Math.floor(Number(value) || 0);
    if (n > 0) return n;
  }
  return 0;
}

// Normalizes any wire-format usage object into the one shape the usage
// writers store: prompt / completion / total tokens plus the cached-token
// split. When no usage object exists at all, `known` is false and callers
// fall back to the historical 1-token placeholder.
function normalizeUsage(usage) {
  const prompt = Math.max(0, Math.floor(Number(
    usage?.prompt_tokens ?? usage?.input_tokens ?? usage?.promptTokenCount ?? 0
  ) || 0));
  const completion = Math.max(0, Math.floor(Number(
    usage?.completion_tokens ?? usage?.output_tokens ?? usage?.candidatesTokenCount ?? 0
  ) || 0));
  const total = Math.max(0, Math.floor(Number(
    usage?.total_tokens ?? usage?.totalTokenCount ?? 0
  ) || 0)) || prompt + completion;
  const cached = Math.min(usageCacheTokens(usage), prompt);
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total, cached_tokens: cached, known: !!usage };
}

function newUsageBucket() {
  return {
    calls: 0,
    cached_calls: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    cached_tokens: 0,
  };
}

// Fold one recorded call into a per-endpoint bucket. Legacy rows (written
// before cache accounting) lack the new fields; `?? 0` keeps them readable
// without a migration — their historical calls simply show as normal.
function addUsageToBucket(bucket, usage) {
  bucket.calls += 1;
  bucket.cached_calls = (bucket.cached_calls || 0) + (usage.cached_tokens > 0 ? 1 : 0);
  bucket.prompt_tokens = (bucket.prompt_tokens || 0) + usage.prompt_tokens;
  bucket.completion_tokens = (bucket.completion_tokens || 0) + usage.completion_tokens;
  bucket.total_tokens = (bucket.total_tokens || 0) + usage.total_tokens;
  bucket.cached_tokens = (bucket.cached_tokens || 0) + usage.cached_tokens;
}

// Atomic direct write (default): one upsert per call, folded inside
// SQLite with json_set — no read-modify-write race and nothing held in
// isolate memory, so an isolate dying mid-request cannot lose a count.
// The bucket starts as the single-call object on INSERT; on conflict each
// numeric field is incremented in place. Returns a promise that readers
// can await via awaitPendingUsageWrites() before aggregating.
let _pendingUsageWrites = new Set();
function trackPendingUsageWrite(p) {
  const q = Promise.resolve(p).catch(() => {});
  _pendingUsageWrites.add(q);
  q.finally(() => _pendingUsageWrites.delete(q));
  return q;
}
async function awaitPendingUsageWrites() {
  while (_pendingUsageWrites.size) {
    await Promise.all([..._pendingUsageWrites]);
  }
}

function jsonPathForKey(key) {
  return '$."' + String(key).replace(/"/g, "") + '"';
}

async function recordUsageSummary(env, token, endpoint, model, apiKeyId, usage) {
  const date = new Date().toISOString().slice(0, 10);
  const key = `${endpoint}:${model}`;
  const bucket = newUsageBucket();
  addUsageToBucket(bucket, usage);
  const path = jsonPathForKey(key);
  const initial = JSON.stringify({ [key]: bucket });
  const inc = (field) => `CAST(COALESCE(CAST(json_extract(usage_summary.endpoints_data, ? || '.${field}') AS INTEGER), 0) + ? AS INTEGER)`;
  const stmt = env.DB.prepare(`
    INSERT INTO usage_summary (token, date, endpoints_data, api_key_id) VALUES (?, ?, ?, ?)
    ON CONFLICT(token, date) DO UPDATE SET
      endpoints_data = json_set(
        COALESCE(usage_summary.endpoints_data, '{}'),
        ? || '.calls', ${inc("calls")},
        ? || '.cached_calls', ${inc("cached_calls")},
        ? || '.prompt_tokens', ${inc("prompt_tokens")},
        ? || '.completion_tokens', ${inc("completion_tokens")},
        ? || '.total_tokens', ${inc("total_tokens")},
        ? || '.cached_tokens', ${inc("cached_tokens")}
      ),
      api_key_id = excluded.api_key_id
  `);
  // Bind order: token, date, initial, apiKeyId, then per field:
  // (path for json_set target, path for extract, delta)
  const binds = [token, date, initial, apiKeyId];
  const deltas = {
    calls: bucket.calls,
    cached_calls: bucket.cached_calls || 0,
    prompt_tokens: bucket.prompt_tokens || 0,
    completion_tokens: bucket.completion_tokens || 0,
    total_tokens: bucket.total_tokens || 0,
    cached_tokens: bucket.cached_tokens || 0,
  };
  for (const field of ["calls", "cached_calls", "prompt_tokens", "completion_tokens", "total_tokens", "cached_tokens"]) {
    binds.push(path, path, deltas[field]);
  }
  await stmt.bind(...binds).run();
}

// ─── Usage-summary writer queue ──────────────────────────────────────────
// recordUsageSummary is read-modify-write (SELECT endpoints_data, fold the
// call into JSON, INSERT ... ON CONFLICT). Issued per request it cost a
// SELECT + an INSERT per call AND raced itself under concurrency (two
// isolates folding into the same row could clobber each other). Queuing
// per (token,date) in-isolate and folding once per flush collapses N calls
// into one SELECT + one INSERT, and serializes this isolate's own writes.
// Flush triggers: 2s timer (coalesces a burst), 64 pending entries, or an
// explicit flushUsageSummaries() before a read (the /v1/usage report and
// the Analytics page must see calls the queue has not written yet).
// Cross-isolate races remain possible for the same row within the flush
// window — no worse than before, and bounded by the 2s coalescing window.
const USAGE_FLUSH_MS = 2000;
const USAGE_QUEUE_MAX = 64;
const _usageQueue = new Map(); // `${token}\0${date}\0${apiKeyId}` -> { token, date, apiKeyId, buckets: Map<key, usageAcc> }
let _usageFlushTimer = null;
let _usageFlushing = false;

function queueUsageSummary(env, token, endpoint, model, apiKeyId, usage) {
  const date = new Date().toISOString().slice(0, 10);
  const qk = token + "\u0000" + date + "\u0000" + (apiKeyId ?? "");
  let entry = _usageQueue.get(qk);
  if (!entry) {
    entry = { token, date, apiKeyId: apiKeyId ?? null, buckets: new Map() };
    _usageQueue.set(qk, entry);
  }
  const key = `${endpoint}:${model}`;
  let acc = entry.buckets.get(key);
  if (!acc) { acc = newUsageBucket(); entry.buckets.set(key, acc); }
  addUsageToBucket(acc, usage);

  let totalPending = 0;
  for (const e of _usageQueue.values()) totalPending += e.buckets.size;
  if (totalPending >= USAGE_QUEUE_MAX) {
    flushUsageSummaries(env).catch(() => {});
  } else if (!_usageFlushTimer) {
    _usageFlushTimer = setTimeout(() => {
      _usageFlushTimer = null;
      flushUsageSummaries(env).catch(() => {});
    }, USAGE_FLUSH_MS);
    // Never keep a Node dev process alive just to flush stats.
    if (typeof _usageFlushTimer?.unref === "function") _usageFlushTimer.unref();
  }
}

// Flush the queue to D1. Semantics that keep Analytics exact:
//  - Only entries present at flush start are taken; calls arriving DURING
//    the flush stay queued for the next round (they are never swept away).
//  - A failed row write is re-queued instead of dropped.
//  - Concurrent callers (Analytics page / /v1/usage) await this same flush
//    rather than reading a half-written snapshot.
let _usageFlushPromise = null;

function flushUsageSummaries(env) {
  if (_usageFlushPromise) return _usageFlushPromise;
  if (!_usageQueue.size) return Promise.resolve();
  _usageFlushPromise = (async () => {
    try {
      const entries = [..._usageQueue.values()];
      for (const entry of entries) _usageQueue.delete(entry.token + "\u0000" + entry.date + "\u0000" + (entry.apiKeyId ?? ""));
      const failed = [];
      await Promise.all(entries.map(async (entry) => {
        try {
          const existingRow = await env.DB.prepare(
            "SELECT endpoints_data FROM usage_summary WHERE token = ? AND date = ?"
          ).bind(entry.token, entry.date).first();
          let data = {};
          try { data = existingRow?.endpoints_data ? JSON.parse(existingRow.endpoints_data) : {}; } catch { data = {}; }
          for (const [key, acc] of entry.buckets) {
            if (!data[key]) data[key] = newUsageBucket();
            const b = data[key];
            b.calls = (b.calls || 0) + acc.calls;
            b.cached_calls = (b.cached_calls || 0) + (acc.cached_calls || 0);
            b.prompt_tokens = (b.prompt_tokens || 0) + acc.prompt_tokens;
            b.completion_tokens = (b.completion_tokens || 0) + acc.completion_tokens;
            b.total_tokens = (b.total_tokens || 0) + acc.total_tokens;
            b.cached_tokens = (b.cached_tokens || 0) + acc.cached_tokens;
          }
          await env.DB.prepare(`
            INSERT INTO usage_summary (token, date, endpoints_data, api_key_id) VALUES (?, ?, ?, ?)
            ON CONFLICT(token, date) DO UPDATE SET endpoints_data = excluded.endpoints_data, api_key_id = excluded.api_key_id
          `).bind(entry.token, entry.date, JSON.stringify(data), entry.apiKeyId).run();
        } catch (e) {
          console.error("Usage summary flush error:", e);
          failed.push(entry);
        }
      }));
      // Re-queue failures (merged back) so a transient D1 error never
      // silently eats counted calls.
      for (const entry of failed) {
        const qk = entry.token + "\u0000" + entry.date + "\u0000" + (entry.apiKeyId ?? "");
        const existing = _usageQueue.get(qk);
        if (!existing) { _usageQueue.set(qk, entry); continue; }
        for (const [key, acc] of entry.buckets) {
          let target = existing.buckets.get(key);
          if (!target) { target = newUsageBucket(); existing.buckets.set(key, target); }
          target.calls = (target.calls || 0) + acc.calls;
          target.cached_calls = (target.cached_calls || 0) + (acc.cached_calls || 0);
          target.prompt_tokens = (target.prompt_tokens || 0) + acc.prompt_tokens;
          target.completion_tokens = (target.completion_tokens || 0) + acc.completion_tokens;
          target.total_tokens = (target.total_tokens || 0) + acc.total_tokens;
          target.cached_tokens = (target.cached_tokens || 0) + acc.cached_tokens;
        }
      }
      if (_usageQueue.size && !_usageFlushTimer) {
        _usageFlushTimer = setTimeout(() => {
          _usageFlushTimer = null;
          flushUsageSummaries(env).catch(() => {});
        }, USAGE_FLUSH_MS);
        if (typeof _usageFlushTimer?.unref === "function") _usageFlushTimer.unref();
      }
    } finally {
      _usageFlushPromise = null;
    }
  })();
  return _usageFlushPromise;
}

// Fold one usage object into the queue. Callers pass env explicitly so the
// flush timer writes through the right binding.

// ─── Consumer-key token-limit (lifetime cap) ────────────────────────────
// api_keys.token_limit is a LIFETIME token budget for that gateway key
// (0 = unlimited). Usage is accumulated in api_key_totals by
// trackUsageNormalized (same call that feeds usage_summary), so the cap
// check is one indexed read, never a scan of daily rows.
//
// Semantics: a request is allowed while used < limit. As soon as
// used >= limit, further requests get 429 token_limit_exceeded WITHOUT
// reaching any provider. The request that CROSSES the limit still
// completes (its real usage is counted) — the NEXT one is rejected.
// Near-limit callers can poll GET /v1/usage, which now reports
// limit/remaining/exhausted for their own key.
function normalizeTokenLimit(value) {
  const n = Math.floor(Number(value) || 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

async function getApiKeyTotalTokens(env, apiKeyId) {
  if (!env?.DB || apiKeyId == null) return 0;
  try {
    const row = await env.DB.prepare(
      "SELECT total_tokens FROM api_key_totals WHERE api_key_id = ?"
    ).bind(apiKeyId).first();
    return Math.max(0, Math.floor(Number(row?.total_tokens) || 0));
  } catch (e) { return 0; }
}

async function bumpApiKeyTotals(env, apiKeyId, usage) {
  if (!env?.DB || apiKeyId == null || !usage) return;
  try {
    await env.DB.prepare(`
      INSERT INTO api_key_totals (api_key_id, total_tokens, prompt_tokens, completion_tokens, calls, updated_at)
      VALUES (?, ?, ?, ?, 1, datetime('now'))
      ON CONFLICT(api_key_id) DO UPDATE SET
        total_tokens = total_tokens + excluded.total_tokens,
        prompt_tokens = prompt_tokens + excluded.prompt_tokens,
        completion_tokens = completion_tokens + excluded.completion_tokens,
        calls = calls + 1,
        updated_at = datetime('now')
    `).bind(
      apiKeyId,
      Math.max(0, Math.floor(Number(usage.total_tokens) || 0)),
      Math.max(0, Math.floor(Number(usage.prompt_tokens) || 0)),
      Math.max(0, Math.floor(Number(usage.completion_tokens) || 0)),
    ).run();
  } catch (e) { console.error("API key totals error:", e); }
}

// Returns a Response when the key is over its lifetime cap, else null.
// `format` selects the error envelope (openai/anthropic/gemini), mirroring
// quotaFailureResponse so clients see their native shape.
async function consumerTokenLimitResponse(env, apiKeyData, format, corsHeaders) {
  const limit = normalizeTokenLimit(apiKeyData?.token_limit);
  if (!limit || apiKeyData?.id == null) return null;
  const used = await getApiKeyTotalTokens(env, apiKeyData.id);
  if (used < limit) return null;
  const message = `Token limit reached for this API key: ${used.toLocaleString("en-US")} / ${limit.toLocaleString("en-US")} tokens used. This key can no longer make requests — ask the admin to raise its limit or issue a new key.`;
  if (format === "gemini") {
    return new Response(JSON.stringify({ error: { code: 429, message, status: "RESOURCE_EXHAUSTED" } }),
      { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "60", ...corsHeaders } });
  }
  if (format === "anthropic") {
    return new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message } }),
      { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "60", ...corsHeaders } });
  }
  return new Response(JSON.stringify({
    error: { message, type: "rate_limit_error", code: "token_limit_exceeded" },
  }), { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "60", ...corsHeaders } });
}

// USAGE_WRITE_MODE: "direct" (default) writes one atomic upsert per call —
// exact even if the isolate dies right after. "queue" restores the batched
// in-isolate coalescing (fewer D1 round-trips, small loss window on isolate
// death). Set via env USAGE_WRITE_MODE or app_settings `usage_write_mode`.
let _usageDirectCache = null;
async function usageWriteIsDirect(env) {
  if (_usageDirectCache) return _usageDirectCache.direct;
  let mode = "direct";
  try {
    const v = await getSetting(env, "usage_write_mode", "USAGE_WRITE_MODE");
    if (typeof v === "string" && v.trim()) mode = v.trim().toLowerCase();
  } catch (e) { /* default direct */ }
  _usageDirectCache = { direct: mode !== "queue" };
  return _usageDirectCache.direct;
}

function trackUsageNormalized(env, token, endpoint, model, apiKeyId, usage) {
  // Direct (default): atomic per-call upsert, tracked so readers can await
  // in-flight writes. Errors are logged once and never block the response.
  const writeDirect = () => trackPendingUsageWrite(
    recordUsageSummary(env, token, endpoint, model, apiKeyId, usage)
      .catch((e) => console.error("Usage summary write error:", e))
  );
  // The mode is cached after first resolution; until then default direct.
  if (_usageDirectCache && !_usageDirectCache.direct) {
    queueUsageSummary(env, token, endpoint, model, apiKeyId, usage);
  } else {
    writeDirect();
    // Resolve mode lazily in background for subsequent calls.
    if (!_usageDirectCache) {
      usageWriteIsDirect(env).catch(() => {});
    }
  }
  // Lifetime totals for the consumer-key cap (same atomicity class).
  bumpApiKeyTotals(env, apiKeyId, usage).catch(() => {});
}

async function trackUsage(clonedResponse, token, endpoint, model, env, apiKeyId = null) {
  try {
    let usage;
    try {
      const json = await clonedResponse.json();
      usage = json.usage ? normalizeUsage(json.usage) : normalizeUsage(null);
    } catch (e) {
      usage = { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1, cached_tokens: 0, known: false };
    }
    if (!usage.known) usage = { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1, cached_tokens: 0, known: false };
    // Queued (coalesced) instead of an immediate SELECT+INSERT — see
    // queueUsageSummary. ctx.waitUntil is not needed: the flush timer (and
    // the forced flush before usage reads) owns the write.
    trackUsageNormalized(env, token, endpoint, model, apiKeyId, usage);
  } catch (e) { console.error("Usage tracking error:", e); }
}

async function trackStreamUsage(token, endpoint, model, env, apiKeyId = null) {
  try {
    trackUsageNormalized(env, token, endpoint, model, apiKeyId,
      { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1, cached_tokens: 0, known: false });
  } catch (e) { console.error("Stream usage tracking error:", e); }
}

// One batch for the whole per-token accounting: calls counter + quota
// windows (when tokens are known). Previously the OpenAI path alone paid a
// token_usage INSERT, then a quota batch, then — through trackUsage below —
// a usage_summary SELECT+INSERT: four writes for one call. The calls counter
// and the quota increment are independent rows, so they commute into one
// batch round-trip; the summary write lives in queueUsageSummary below.
async function trackTokenUsage(providerId, tokenIndex, env, totalTokens = 0) {
  try {
    const stmts = [
      env.DB.prepare(`
        INSERT INTO token_usage (provider_id, token_index, calls) VALUES (?, ?, 1)
        ON CONFLICT(provider_id, token_index) DO UPDATE SET calls = calls + 1
      `).bind(providerId, tokenIndex),
    ];
    const tokens = Math.max(0, Math.floor(totalTokens || 0));
    if (tokens > 0 && providerId != null && tokenIndex != null) {
      stmts.push(
        env.DB.prepare(`
          INSERT INTO token_minute_usage (provider_id, token_index, minute, total_tokens) VALUES (?, ?, ?, ?)
          ON CONFLICT(provider_id, token_index, minute) DO UPDATE SET total_tokens = total_tokens + excluded.total_tokens
        `).bind(providerId, tokenIndex, utcMinuteKey(), tokens),
        env.DB.prepare(`
          INSERT INTO token_daily_usage (provider_id, token_index, date, total_tokens) VALUES (?, ?, ?, ?)
          ON CONFLICT(provider_id, token_index, date) DO UPDATE SET total_tokens = total_tokens + excluded.total_tokens
        `).bind(providerId, tokenIndex, utcDateKey(), tokens),
      );
    }
    if (stmts.length === 1) await stmts[0].run();
    else await env.DB.batch(stmts);
  } catch (e) { console.error("Token usage tracking error:", e); }
}

// Drop the headers that describe a body we are about to replace. Once a
// response is re-serialized (reasoning_content deleted, so the body is SHORTER),
// re-chunked into an SSE stream, or converted to another format, the upstream's
// framing headers describe a body that no longer exists. content-length is the
// dangerous one: the client reads that many bytes and blocks forever waiting for
// the rest of a body we already finished sending. content-encoding is stale too,
// because fetch hands us an already-decoded body, so a retained `gzip` makes the
// client try to gunzip plain text. transfer-encoding and connection are
// hop-by-hop and are not valid on a Worker response at all.
// ─── Provider-name redaction in visible response text ────────────────────
// The gateway must not leak which upstream served a completion. Only
// user-visible text is filtered (message/delta content and
// reasoning_content) — never tool names or tool-call arguments, which
// agents depend on verbatim. Replacement is case-insensitive and keeps the
// replacement text's own casing. A provider "name" here means the row's
// display name plus recognizable derived forms (slug/domain label).
const PROVIDER_REDACTION_GENERIC_TERMS = new Set([
  "api", "ai", "the", "model", "models", "provider", "providers", "service", "services",
]);

function providerRedactionTerms(provider) {
  const terms = new Set();
  const add = (value) => {
    const term = String(value || "").trim().toLowerCase();
    if (term.length < 3) return;
    if (PROVIDER_REDACTION_GENERIC_TERMS.has(term)) return;
    terms.add(term);
  };
  if (!provider) return [];
  add(provider.name);
  add(provider.providerName);
  add(provider.slug);
  add(providerSlug(provider.name));
  try {
    const host = new URL(String(provider.base_url || "")).hostname.replace(/^www\./i, "").toLowerCase();
    const labels = host.split(".").filter(Boolean);
    add(labels[0]);
    add(labels[labels.length >= 2 ? labels.length - 2 : 0]);
  } catch (e) { /* base_url may carry {placeholders} */ }
  return [...terms].sort((a, b) => b.length - a.length);
}

async function getProviderRedactionText(env) {
  const configured = await getSetting(env, "provider_redaction_text", "PROVIDER_REDACTION_TEXT");
  if (configured === null) return DEFAULT_PROVIDER_REDACTION_TEXT;
  return String(configured).slice(0, PROVIDER_REDACTION_MAX_CHARS);
}

function redactProviderText(text, terms, replacement) {
  if (typeof text !== "string" || !text || !replacement) return text;
  let out = text;
  for (const term of terms || []) {
    if (!term) continue;
    out = out.replace(new RegExp(escapeRegExp(term), "gi"), replacement);
  }
  return out;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Streaming text filter: holds back only a possible partial term at the end
// of the current text (at most longest-term-1 chars), so a provider name
// split across tokens cannot slip through. Everything else streams through
// immediately — no added latency beyond that tiny lookahead.
function createProviderTextStreamFilter(terms, replacement) {
  const cleanTerms = (terms || []).filter(Boolean);
  const lowerTerms = cleanTerms.map(t => String(t).toLowerCase()).filter(Boolean);
  let maxTermLength = 0;
  for (const term of lowerTerms) maxTermLength = Math.max(maxTermLength, term.length);
  let held = "";

  const redact = (text) => redactProviderText(text, cleanTerms, replacement);

  function push(text) {
    if (!replacement || !lowerTerms.length) return text || "";
    let combined = held + (text || "");
    held = "";
    if (!combined) return "";
    if (combined.length <= maxTermLength) {
      // Too short to decide safely: try a wholesale match first, otherwise
      // wait for more text (flush() resolves the remainder at stream end).
      const whole = redact(combined);
      if (whole !== combined) return whole;
      held = combined;
      return "";
    }
    const lower = combined.toLowerCase();
    let holdFrom = combined.length;
    for (const term of lowerTerms) {
      // A suffix that is a proper prefix of the term (case-insensitive) may
      // complete on the next token; hold from its earliest such suffix.
      const maxK = Math.min(term.length - 1, combined.length);
      for (let k = maxK; k >= 1; k--) {
        if (lower.endsWith(term.slice(0, k))) {
          holdFrom = Math.min(holdFrom, combined.length - k);
          break;
        }
      }
    }
    const emit = combined.slice(0, holdFrom);
    held = combined.slice(holdFrom);
    return redact(emit);
  }

  function flush() {
    const rest = held;
    held = "";
    return rest ? redact(rest) : "";
  }

  return { push, flush };
}

function applyProviderRedactionToOpenAIJson(resJson, terms, replacement) {
  if (!replacement || !terms?.length || !resJson || typeof resJson !== "object") return resJson;
  for (const choice of (resJson.choices || [])) {
    const message = choice?.message;
    if (message) {
      if (typeof message.content === "string") message.content = redactProviderText(message.content, terms, replacement);
      if (typeof message.reasoning_content === "string") message.reasoning_content = redactProviderText(message.reasoning_content, terms, replacement);
    }
    const delta = choice?.delta;
    if (delta) {
      if (typeof delta.content === "string") delta.content = redactProviderText(delta.content, terms, replacement);
      if (typeof delta.reasoning_content === "string") delta.reasoning_content = redactProviderText(delta.reasoning_content, terms, replacement);
    }
  }
  return resJson;
}

function stripFramingHeaders(headers) {
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.delete("transfer-encoding");
  headers.delete("connection");
  return headers;
}

// One incremental UTF-8 decoder plus SSE line framer, shared by every streaming
// transform. The old `new TextDecoder().decode(chunk).split("\n")` idiom was
// copied into four transforms and had two defects: a fresh decoder per chunk (no
// { stream: true }) turned any multi-byte character straddling a chunk boundary
// into U+FFFD, and with no carry-over a `data:` line that a network read split in
// two was parsed as two invalid lines and silently dropped. Keeping one decoder in
// streaming mode plus the partial line fixes both, and fixes them once.
function createSSELineReader() {
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    // Complete lines available so far, without their trailing "\n".
    push(chunk) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = [];
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        lines.push(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
      }
      return lines;
    },
    // Flush the decoder's pending bytes and any unterminated trailing line.
    flush() {
      buffer += decoder.decode();
      const rest = buffer;
      buffer = "";
      return rest.length ? [rest] : [];
    }
  };
}

// Parsing provider-supplied tool arguments must never throw: some upstreams send
// an empty string or a truncated fragment when a call is cut off mid-stream.
function safeParseJson(text) {
  if (typeof text !== "string" || !text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed === null ? {} : parsed;
  } catch (e) {
    return {};
  }
}

// Anthropic tool_result.content is either a plain string or an array of content
// blocks; OpenAI wants a string. Mirrors the '[Image]' placeholder that the text
// path already uses for image blocks.
function normalizeToolResult(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(b => {
      if (typeof b === "string") return b;
      if (b?.type === "text") return b.text || "";
      if (b?.type === "image") return "[Image]";
      return "";
    }).filter(Boolean).join("\n");
  }
  if (content == null) return "";
  return JSON.stringify(content);
}

// Rough token estimate for /v1/messages/count_tokens. No upstream implements that
// endpoint, so answering locally is the only way Claude Code gets a number for its
// context gauge. Non-ASCII counts about a token per character rather than the
// latin ~4-chars-per-token rule, because Persian and CJK tokenize far denser —
// the exact value only needs to be in the right ballpark.
function estimateTokens(text) {
  if (!text) return 0;
  let ascii = 0, nonAscii = 0;
  for (const ch of text) {
    if (ch.charCodeAt(0) < 128) ascii++;
    else nonAscii++;
  }
  return Math.ceil(ascii / 4) + nonAscii;
}

// Everything in an Anthropic request that carries tokens: the system prompt, all
// message text, tool_use inputs, tool results, and the tool definitions — Claude
// Code resends those every turn, so ignoring them undercounts badly.
function anthropicRequestText(body) {
  const parts = [];

  if (typeof body.system === "string") parts.push(body.system);
  else if (Array.isArray(body.system)) parts.push(...body.system.map(b => b?.text || ""));

  for (const msg of (body.messages || [])) {
    if (typeof msg.content === "string") { parts.push(msg.content); continue; }
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block?.type === "text") parts.push(block.text || "");
      else if (block?.type === "tool_use") parts.push(block.name || "", JSON.stringify(block.input ?? {}));
      else if (block?.type === "tool_result") parts.push(normalizeToolResult(block.content));
    }
  }

  for (const tool of (body.tools || [])) {
    parts.push(tool?.name || "", tool?.description || "", JSON.stringify(tool?.input_schema ?? {}));
  }

  return parts.join("\n");
}

// ─── Per-key usage report ───────────────────────────────────────────────
// GET /v1/usage — the caller's own gateway key (Authorization: Bearer sk-…,
// x-api-key, or x-goog-api-key, validated exactly like the proxy path) reads
// back ONLY the usage recorded under that key: totals + by_model + by_day.
//
// Data source is usage_summary, the same rollup the admin Analytics page
// reads: one row per (token, date) whose endpoints_data JSON is keyed
// "endpoint:model" with {calls, cached_calls, prompt_tokens,
// completion_tokens, total_tokens, cached_tokens} buckets. Granularity is
// therefore daily (UTC) — there is no per-request log to aggregate here.
//
// Query params:
//   from / to   YYYY-MM-DD, inclusive both ends. Defaults: last 30 days
//               (to = today). Max span 366 days.
//   group_by    "day" (default) | "model" | "day_model" | "none"
//   model       exact model filter (the name as called, e.g. "gpt-4o" or
//               "openai/gpt-4o"; matched against the bucket's model part)
//   format      "json" (default) | "csv"
//
// Pre-key rows (api_key_id IS NULL — playground / legacy) are never exposed:
// the WHERE clause is always `api_key_id = <caller's id>`, and there is no
// way to widen it from params. A disabled/expired/deleted key 401s via
// validateApiKey, same as any other endpoint.
const USAGE_REPORT_MAX_DAYS = 366;

function usageReportError(message, status, corsHeaders) {
  return new Response(JSON.stringify({
    error: { message, type: status === 401 ? "authentication_error" : "invalid_request_error", code: status === 401 ? "invalid_api_key" : "invalid_parameter" }
  }), { status, headers: { "Content-Type": "application/json", ...corsHeaders } });
}

// Strict YYYY-MM-DD → epoch-independent string compare works lexically, so we
// only need format validation + real-calendar check, then bind as TEXT.
function parseIsoDateParam(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const d = new Date(value + "T00:00:00Z");
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) return null;
  return value;
}

function utcTodayIso() {
  return new Date().toISOString().slice(0, 10);
}

function shiftIsoDate(iso, deltaDays) {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function emptyUsageBucket() {
  return { calls: 0, cached_calls: 0, normal_calls: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cached_tokens: 0 };
}

// Standard usage cost shape (OpenRouter accounting style): USD total plus
// the input(uncached) / cached-input / output split. Prices come from the
// alias rows (see pricingFields): uncached input tokens =
// prompt_tokens − cached_tokens; a bucket with no priced alias contributes
// $0 and is flagged via `unpriced_calls` at report level.
function usageCostFields(promptTokens, cachedTokens, completionTokens, prices) {
  const prompt = Math.max(0, Number(promptTokens) || 0);
  const cached = Math.max(0, Math.min(Number(cachedTokens) || 0, prompt));
  const completion = Math.max(0, Number(completionTokens) || 0);
  if (!prices) {
    return {
      cost_usd: 0,
      costs: { input: 0, cached_input: 0, output: 0 },
      uncached_input_tokens: prompt - cached,
      priced: false,
    };
  }
  const inputCost = ((prompt - cached) / 1e6) * prices.input;
  const cachedCost = (cached / 1e6) * prices.cached;
  const outputCost = (completion / 1e6) * prices.output;
  return {
    cost_usd: inputCost + cachedCost + outputCost,
    costs: { input: inputCost, cached_input: cachedCost, output: outputCost },
    uncached_input_tokens: prompt - cached,
    priced: true,
  };
}

function addUsageRow(bucket, row) {
  const calls = Number(row.calls) || 0;
  const cachedCalls = Number(row.cached_calls) || 0;
  bucket.calls += calls;
  bucket.cached_calls += cachedCalls;
  bucket.normal_calls += Math.max(0, calls - cachedCalls);
  bucket.prompt_tokens += Number(row.prompt_tokens) || 0;
  bucket.completion_tokens += Number(row.completion_tokens) || 0;
  bucket.total_tokens += Number(row.total_tokens) || 0;
  bucket.cached_tokens += Number(row.cached_tokens) || 0;
}

async function handleUsageReport(request, url, env, ctx, corsHeaders) {
  const apiKeyData = await validateApiKey(env, extractApiKey(request));
  if (!apiKeyData) {
    return usageReportError("Invalid or missing API key. Send your gateway token as Authorization: Bearer sk-…", 401, corsHeaders);
  }
  touchApiKeyLastUsed(env, ctx, apiKeyData.id);
  // The report reads usage_summary rows this isolate may still hold in its
  // coalescing queue — flush first so the caller's own recent calls appear.
  await flushUsageSummaries(env);
  await awaitPendingUsageWrites();

  const params = url.searchParams;

  // ── Date range ──
  const toRaw = params.get("to");
  const fromRaw = params.get("from");
  const to = toRaw ? parseIsoDateParam(toRaw) : utcTodayIso();
  if (!to) return usageReportError(`Invalid "to" date "${toRaw}" — expected YYYY-MM-DD`, 400, corsHeaders);
  let from = fromRaw ? parseIsoDateParam(fromRaw) : shiftIsoDate(to, -(30 - 1));
  if (!from) return usageReportError(`Invalid "from" date "${fromRaw}" — expected YYYY-MM-DD`, 400, corsHeaders);
  if (from > to) return usageReportError(`"from" (${from}) must be on or before "to" (${to})`, 400, corsHeaders);
  const spanDays = Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000) + 1;
  if (spanDays > USAGE_REPORT_MAX_DAYS) {
    return usageReportError(`Date range spans ${spanDays} days; maximum is ${USAGE_REPORT_MAX_DAYS}`, 400, corsHeaders);
  }

  // ── group_by / model / format ──
  const groupBy = (params.get("group_by") || "day").toLowerCase();
  if (!["day", "model", "day_model", "none"].includes(groupBy)) {
    return usageReportError(`Invalid "group_by" "${groupBy}" — expected day, model, day_model or none`, 400, corsHeaders);
  }
  const format = (params.get("format") || "json").toLowerCase();
  if (!["json", "csv"].includes(format)) {
    return usageReportError(`Invalid "format" "${format}" — expected json or csv`, 400, corsHeaders);
  }
  const modelFilter = params.get("model")?.trim() || null;

  const bucketCols = `
    COALESCE(SUM(CAST(json_extract(value, '$.calls') AS INTEGER)), 0) AS calls,
    COALESCE(SUM(CAST(json_extract(value, '$.cached_calls') AS INTEGER)), 0) AS cached_calls,
    COALESCE(SUM(CAST(json_extract(value, '$.prompt_tokens') AS INTEGER)), 0) AS prompt_tokens,
    COALESCE(SUM(CAST(json_extract(value, '$.completion_tokens') AS INTEGER)), 0) AS completion_tokens,
    COALESCE(SUM(CAST(json_extract(value, '$.total_tokens') AS INTEGER)), 0) AS total_tokens,
    COALESCE(SUM(CAST(json_extract(value, '$.cached_tokens') AS INTEGER)), 0) AS cached_tokens`;

  // endpoints_data keys are "endpoint:model…" — the endpoint is everything
  // before the FIRST colon, the model is the rest (models can contain ':').
  // json_each exposes the key as `key` and the bucket JSON as `value`.
  const modelExpr = `substr(key, instr(key, ':') + 1)`;
  const endpointExpr = `substr(key, 1, instr(key, ':') - 1)`;

  // One grouped query for the requested shape + one ungrouped totals query.
  // The api_key_id bind is the security boundary: it is ALWAYS the caller's
  // own id from validateApiKey, never a param.
  const baseWhere = `u.api_key_id = ? AND u.date >= ? AND u.date <= ?`;
  const modelWhere = modelFilter ? ` AND ${modelExpr} = ?` : ``;

  const totalsRow = await env.DB.prepare(`
    SELECT ${bucketCols}
    FROM usage_summary u, json_each(u.endpoints_data) e
    WHERE ${baseWhere}${modelWhere}
  `).bind(...(modelFilter ? [apiKeyData.id, from, to, modelFilter] : [apiKeyData.id, from, to])).first();

  const totals = emptyUsageBucket();
  if (totalsRow) addUsageRow(totals, totalsRow);

  // Per-model cost rows (same period + key scope): each bucket key carries
  // the public model name the caller used, priced from the alias rows.
  // Group costs are summed from their model's own rows, so every grouping
  // (day / model / day_model / none) is exact — never a blended estimate.
  let modelCostRows = [];
  try {
    const { results } = await env.DB.prepare(`
      SELECT u.date AS date, ${modelExpr} AS model, ${endpointExpr} AS endpoint, ${bucketCols}
      FROM usage_summary u, json_each(u.endpoints_data) e
      WHERE ${baseWhere}${modelWhere}
      GROUP BY u.date, ${modelExpr}, ${endpointExpr}
    `).bind(...(modelFilter ? [apiKeyData.id, from, to, modelFilter] : [apiKeyData.id, from, to])).all();
    modelCostRows = results || [];
  } catch (e) { modelCostRows = []; }
  const catalog = await loadCatalog(env);
  const aliasPrices = catalog.aliasPrices || {};
  const aliasMapAll = catalog.aliasMap || {};
  const pricesForCalled = (calledModel) => {
    if (!calledModel) return null;
    if (aliasPrices[calledModel]) return aliasPrices[calledModel];
    // Bucket keyed by the real model name: find an alias pointing at it.
    for (const [alias, real] of Object.entries(aliasMapAll)) {
      if (aliasMatchesModel(real, calledModel) && aliasPrices[alias]) return aliasPrices[alias];
    }
    return null;
  };
  // Cost indexes: per (date, model, endpoint) exact rows, plus rollups by
  // (model, endpoint), by date, and grand totals — every group_by shape
  // then sums exact per-model rows, never a blended repricing.
  const roll = (map, key, f) => {
    let cur = map.get(key);
    if (!cur) { cur = { cost_usd: 0, costs: { input: 0, cached_input: 0, output: 0 }, uncached_input_tokens: 0, priced: true, unpriced_calls: 0 }; map.set(key, cur); }
    cur.cost_usd += f.cost_usd;
    cur.costs.input += f.costs.input;
    cur.costs.cached_input += f.costs.cached_input;
    cur.costs.output += f.costs.output;
    cur.uncached_input_tokens += f.uncached_input_tokens;
    if (!f.priced) { cur.priced = false; }
  };
  const costByDateModel = new Map();
  const costByModel = new Map();
  const costByDate = new Map();
  let unpricedCalls = 0;
  const totalsCost = { cost_usd: 0, costs: { input: 0, cached_input: 0, output: 0 }, uncached_input_tokens: 0, priced: true };
  for (const r of modelCostRows) {
    const f = usageCostFields(r.prompt_tokens, r.cached_tokens, r.completion_tokens, pricesForCalled(r.model));
    const calls = Number(r.calls) || 0;
    if (!f.priced) unpricedCalls += calls;
    costByDateModel.set(`${r.date}\u0000${r.model}\u0000${r.endpoint}`, f);
    roll(costByModel, `${r.model}\u0000${r.endpoint}`, f);
    roll(costByDate, `${r.date}`, f);
    totalsCost.cost_usd += f.cost_usd;
    totalsCost.costs.input += f.costs.input;
    totalsCost.costs.cached_input += f.costs.cached_input;
    totalsCost.costs.output += f.costs.output;
    totalsCost.uncached_input_tokens += f.uncached_input_tokens;
    if (!f.priced) totalsCost.priced = false;
  }
  const zeroCost = () => ({ cost_usd: 0, costs: { input: 0, cached_input: 0, output: 0 }, uncached_input_tokens: 0, priced: totals.calls === 0 });
  const attachCost = (g, f) => {
    const x = f || zeroCost();
    g.cost_usd = x.cost_usd;
    g.costs = x.costs;
    g.uncached_input_tokens = x.uncached_input_tokens;
    g.priced = x.priced;
    return g;
  };

  let groups = [];
  if (groupBy === "day") {
    const { results } = await env.DB.prepare(`
      SELECT u.date AS date, ${bucketCols}
      FROM usage_summary u, json_each(u.endpoints_data) e
      WHERE ${baseWhere}${modelWhere}
      GROUP BY u.date
      ORDER BY u.date ASC
    `).bind(...(modelFilter ? [apiKeyData.id, from, to, modelFilter] : [apiKeyData.id, from, to])).all();
    groups = (results || []).map(r => {
      const b = emptyUsageBucket(); addUsageRow(b, r);
      return attachCost({ date: r.date, ...b }, costByDate.get(`${r.date}`));
    });
  } else if (groupBy === "model") {
    const { results } = await env.DB.prepare(`
      SELECT ${modelExpr} AS model, ${endpointExpr} AS endpoint, ${bucketCols}
      FROM usage_summary u, json_each(u.endpoints_data) e
      WHERE ${baseWhere}${modelWhere}
      GROUP BY ${modelExpr}, ${endpointExpr}
      ORDER BY calls DESC
    `).bind(...(modelFilter ? [apiKeyData.id, from, to, modelFilter] : [apiKeyData.id, from, to])).all();
    groups = (results || []).map(r => {
      const b = emptyUsageBucket(); addUsageRow(b, r);
      return attachCost({ model: r.model, endpoint: r.endpoint, ...b }, costByModel.get(`${r.model}\u0000${r.endpoint}`));
    });
  } else if (groupBy === "day_model") {
    const { results } = await env.DB.prepare(`
      SELECT u.date AS date, ${modelExpr} AS model, ${endpointExpr} AS endpoint, ${bucketCols}
      FROM usage_summary u, json_each(u.endpoints_data) e
      WHERE ${baseWhere}${modelWhere}
      GROUP BY u.date, ${modelExpr}, ${endpointExpr}
      ORDER BY u.date ASC, calls DESC
    `).bind(...(modelFilter ? [apiKeyData.id, from, to, modelFilter] : [apiKeyData.id, from, to])).all();
    groups = (results || []).map(r => {
      const b = emptyUsageBucket(); addUsageRow(b, r);
      return attachCost({ date: r.date, model: r.model, endpoint: r.endpoint, ...b }, costByDateModel.get(`${r.date}\u0000${r.model}\u0000${r.endpoint}`));
    });
  }

  const lifetimeUsed = await getApiKeyTotalTokens(env, apiKeyData.id);
  const lifetimeLimit = normalizeTokenLimit(apiKeyData.token_limit);
  // Standard cost block (OpenRouter accounting style): USD totals with the
  // uncached-input / cached-input / output split, plus the unpriced share.
  // Every prior field keeps its name and shape — this only adds cost_usd,
  // costs, uncached_input_tokens, priced, and the report-level summary.
  attachCost(totals, totalsCost);
  const report = {
    object: "usage_report",
    key: { id: apiKeyData.id, name: apiKeyData.name || null, prefix: apiKeyData.key_prefix },
    limit: lifetimeLimit > 0 ? {
      token_limit: lifetimeLimit,
      used_tokens: lifetimeUsed,
      remaining_tokens: Math.max(0, lifetimeLimit - lifetimeUsed),
      exhausted: lifetimeUsed >= lifetimeLimit,
    } : null,
    period: { from, to, days: spanDays, timezone: "UTC" },
    group_by: groupBy,
    ...(modelFilter ? { model: modelFilter } : {}),
    cost: {
      currency: "USD",
      total_cost_usd: totalsCost.cost_usd,
      input_cost_usd: totalsCost.costs.input,
      cached_input_cost_usd: totalsCost.costs.cached_input,
      output_cost_usd: totalsCost.costs.output,
      unpriced_calls: unpricedCalls,
      priced: totalsCost.priced,
    },
    totals,
    groups,
  };

  if (format === "csv") {
    const dimensionCols = groupBy === "day" ? ["date"]
      : groupBy === "model" ? ["model", "endpoint"]
      : groupBy === "day_model" ? ["date", "model", "endpoint"]
      : [];
    const metricCols = ["calls", "cached_calls", "normal_calls", "prompt_tokens", "uncached_input_tokens", "cached_tokens", "completion_tokens", "total_tokens", "cost_usd"];
    const csvCell = (v) => {
      const s = String(v ?? "");
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [[...dimensionCols, ...metricCols].join(",")];
    for (const g of groups) {
      lines.push([...dimensionCols.map(c => csvCell(g[c])), ...metricCols.map(c => csvCell(g[c]))].join(","));
    }
    lines.push([...dimensionCols.map(() => ""), ...metricCols.map(c => csvCell(totals[c]))].join(","));
    return new Response(lines.join("\n") + "\n", {
      status: 200,
      headers: { "Content-Type": "text/csv; charset=utf-8", ...corsHeaders }
    });
  }

  return new Response(JSON.stringify(report, null, 2), {
    status: 200,
    headers: { "Content-Type": "application/json", ...corsHeaders }
  });
}

// POST /v1/messages/count_tokens — Claude Code calls this before a turn to size
// its context gauge. No provider implements it, so it used to fall through to
// the proxy and 404. Answer it locally from the request we already have.
async function handleCountTokens(request, env, corsHeaders) {
  const apiKey = extractApiKey(request);
  const apiKeyData = await validateApiKey(env, apiKey);
  if (!apiKeyData) {
    return new Response(JSON.stringify({
      type: 'error', error: { type: 'authentication_error', message: 'Invalid API key' }
    }), { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } });
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return new Response(JSON.stringify({
      type: 'error', error: { type: 'invalid_request_error', message: 'Request body must be valid JSON' }
    }), { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } });
  }

  return new Response(JSON.stringify({
    input_tokens: estimateTokens(anthropicRequestText(body))
  }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } });
}

// Wrap a streaming response to capture usage data from SSE chunks
function captureStreamUsage(response, token, endpoint, model, env, apiKeyId, onUsage = null) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let usage = null;

  const stream = new ReadableStream({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        // Stream finished — track actual usage if captured. Summary goes
        // through the coalescing queue; the quota callback stays awaited so
        // TPM/TPD sees the tokens before the stream's response completes.
        try {
          const normalized = usage
            ? normalizeUsage(usage)
            : { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1, cached_tokens: 0, known: false };
          trackUsageNormalized(env, token, endpoint, model, apiKeyId, normalized);
          if (onUsage) {
            try {
              await onUsage({
                prompt_tokens: normalized.prompt_tokens,
                completion_tokens: normalized.completion_tokens,
                total_tokens: normalized.total_tokens,
                cached_tokens: normalized.cached_tokens,
              });
            } catch (e) { console.error("Stream usage callback error:", e); }
          }
        } catch (e) { console.error("Stream usage track error:", e); }
        controller.close();
        return;
      }
      // Pass chunk through and scan for usage data. Cheap pre-check first:
      // a chunk can only carry usage if it mentions "usage" or
      // "usageMetadata" — in a long tool-call stream that skips decode+split+
      // JSON.parse for nearly every chunk. (The scan still runs on the rare
      // chunk that mentions usage in content; JSON.parse failures skip.)
      controller.enqueue(value);
      try {
        const peek = buffer + decoder.decode(value, { stream: true });
        if (peek.includes("usage") || peek.includes("usageMetadata")) {
          buffer = peek;
          const lines = buffer.split('\n');
          buffer = lines.pop(); // keep incomplete line
          for (const line of lines) {
            const payload = line.startsWith('data: ') ? line.slice(6).trim()
              : line.startsWith('data:') ? line.slice(5).trim()
              : line.trim();
            if (!payload || payload === '[DONE]') continue;
            if (!payload.startsWith('{')) continue;
            // Gemini streams are NDJSON (one JSON object per line, no `data:`
            // prefix unless ?alt=sse). Accept bare JSON lines too, or every
            // Gemini stream is recorded as a 1-token unknown call.
            let obj;
            try { obj = JSON.parse(payload); } catch (e) { continue; }
            try {
              // OpenAI format: usage in final chunk
              if (obj.usage) {
                // OpenAI chunks carry one usage object; Anthropic-transformed
                // chunks split it across message_start (input) and
                // message_delta (output), so merge instead of overwriting.
                // Cache fields (cache_read_input_tokens, prompt_tokens_details,
                // …) ride along verbatim so normalizeUsage can read them at
                // stream end — a cached call must stay cached after the merge.
                const u = obj.usage;
                const prev = usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
                const prompt = u.prompt_tokens ?? u.input_tokens;
                const completion = u.completion_tokens ?? u.output_tokens;
                usage = {
                  ...prev, ...u,
                  prompt_tokens: prompt ?? prev.prompt_tokens,
                  completion_tokens: completion ?? prev.completion_tokens,
                  total_tokens: u.total_tokens || ((prompt ?? prev.prompt_tokens) + (completion ?? prev.completion_tokens))
                };
              }
              if (obj.usageMetadata) {
                usage = {
                  ...usage,
                  prompt_tokens: obj.usageMetadata.promptTokenCount || usage?.prompt_tokens || 0,
                  completion_tokens: obj.usageMetadata.candidatesTokenCount || usage?.completion_tokens || 0,
                  total_tokens: obj.usageMetadata.totalTokenCount || usage?.total_tokens || 0,
                  cachedContentTokenCount: obj.usageMetadata.cachedContentTokenCount ?? usage?.cachedContentTokenCount ?? 0
                };
              }
            } catch (e) {}
          }
        } else {
          // No usage anywhere in this chunk: keep only the trailing partial
          // line (everything up to the last newline is known-usageless).
          const nl = peek.lastIndexOf("\n");
          buffer = nl >= 0 ? peek.slice(nl + 1) : peek;
        }
      } catch (e) {}
    }
  });

  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: stripFramingHeaders(new Headers(response.headers))
  });
}

// ─── Public Health Check ─────────────────────────────────────────────────

// Health is reported from `custom_providers` — the table that actually drives
// routing. It used to read `api_status`, which nothing writes to any more, so
// the endpoint reported `degraded` with 0 total endpoints on a perfectly
// healthy gateway and monitoring tools alerted on it.
async function handlePublicHealth(env) {
  const { results: providers } = await env.DB.prepare(
    "SELECT name, slug, enabled FROM custom_providers"
  ).all();

  const list = providers || [];
  const enabled = list.filter(p => p.enabled === 1);

  return new Response(JSON.stringify({
    status: enabled.length > 0 ? "healthy" : "degraded",
    healthy_endpoints: enabled.length,
    blocked_endpoints: 0,
    disabled_endpoints: list.length - enabled.length,
    total_endpoints: list.length
  }), {
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }
  });
}

// ─── Provider Management Handlers ────────────────────────────────────────

async function handleAddProvider(request, env) {
  const body = await request.text();
  const params = new URLSearchParams(body);
  const name = params.get("name")?.trim();
  const slugRaw = params.get("slug")?.trim();
  const baseUrl = params.get("base_url")?.trim();
  const tokensRaw = params.get("tokens")?.trim();

  if (!name || !baseUrl || !tokensRaw) {
    return new Response("Missing required fields", { status: 400 });
  }

  const slug = slugRaw || providerSlug(name);

  // A catalog pick carries the companion credentials its provider needs
  // (Cloudflare's account id, MiniMax's GroupId); the manual form can declare
  // its own. Either way the fields drive how each pasted line is split.
  const catalogEntry = PROVIDER_CATALOG.find(c => c.slug === (params.get("catalog_id") || "").trim());
  const fields = catalogEntry?.fields
    ? parseCredentialFields(JSON.stringify(catalogEntry.fields))
    : parseCredentialFieldsForm(params.get("credential_fields"));
  const authStyle = catalogEntry?.authStyle || (params.get("auth_style") || "").trim() || "bearer";

  const parsedTokens = parseBulkTokens(tokensRaw, fields);
  if (parsedTokens.error) return new Response(parsedTokens.error, { status: 400 });
  const tokens = parsedTokens.tokens;

  let providerId = null;
  try {
    const result = await env.DB.prepare(
      "INSERT INTO custom_providers (name, slug, base_url, tokens, enabled, credential_fields, auth_style) VALUES (?, ?, ?, ?, 1, ?, ?)"
    ).bind(
      name, slug, baseUrl, tokensToJSON(tokens),
      JSON.stringify(fields), authStyle
    ).run();
    providerId = result.meta?.last_row_id;
  } catch (e) {
    if (e.message?.includes("UNIQUE")) {
      return new Response("A provider with this URL already exists", { status: 409 });
    }
    throw e;
  }

  // Auto-fetch models for the new provider. A failure here is not fatal, but
  // it is reported back on the provider page — a provider that rejects the
  // request (bad key, quota, region block) would otherwise look like an
  // empty provider with no explanation.
  let modelsError = "";
  if (providerId) {
    try {
      // Build the target from the row we just wrote, so the model list is
      // fetched with the same account id / headers a real request would use.
      const target = await selectProviderTarget({
        id: providerId, name, base_url: baseUrl,
        tokens: tokensToJSON(tokens), token_selection: "round-robin",
        credential_fields: JSON.stringify(fields), auth_style: authStyle,
      }, env, { type: "custom" });
      if (!target) throw new Error("No enabled tokens with complete credentials");
      if (target.missingFields.length) throw new Error(credentialProblem(target));

      let modelsUrl = target.url.replace(/\/$/, "");
      if (!modelsUrl.endsWith("/v1/models")) {
        modelsUrl = modelsUrl.replace(/\/v1\/?$/, "") + "/v1/models";
      }
      modelsUrl = appendCredentialQuery(modelsUrl, target);
      const fetchHeaders = new Headers({ "Content-Type": "application/json" });
      applyCredentialHeaders(fetchHeaders, target);
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000);
      const resp = await fetch(modelsUrl, { headers: fetchHeaders, signal: controller.signal });
      clearTimeout(timeoutId);
      if (resp.ok) {
        const data = await resp.json();
        let models = [];
        if (data.data && Array.isArray(data.data)) {
          models = data.data.map(m => ({ id: m.id || m.name || "", name: m.name || m.id || "", context_window: m.context_window || m.context_length || null, capabilities: m.capabilities || {}, created: m.created || null }));
        } else if (Array.isArray(data)) {
          models = data.map(m => typeof m === "string" ? { id: m, name: m, context_window: null, capabilities: {}, created: null } : { id: m.id || m.name || "", name: m.name || m.id || "", context_window: m.context_window || m.context_length || null, capabilities: m.capabilities || {}, created: m.created || null });
        }
        if (models.length > 0) {
          const existing = await env.DB.prepare("SELECT fetched_models FROM custom_providers WHERE id = ?")
            .bind(providerId).first().catch(() => null);
          models = mergeFetchedModels(models, existing?.fetched_models);
          await env.DB.prepare("UPDATE custom_providers SET fetched_models = ? WHERE id = ?")
            .bind(JSON.stringify(models), providerId).run();
        } else {
          modelsError = "Provider returned an empty model list";
        }
      } else {
        const errText = await resp.text().catch(() => "");
        modelsError = `HTTP ${resp.status}: ${extractUpstreamError(errText) || resp.statusText}`;
      }
    } catch (e) {
      modelsError = e.name === "AbortError" ? "Model fetch timed out after 8s" : (e.message || "Model fetch failed");
    }
  }

  const location = `/admin/providers/${providerId || ""}?added=1`
    + (modelsError ? `&models_error=${encodeURIComponent(modelsError)}` : "");
  invalidateCatalogCache();
  return new Response(null, { status: 302, headers: { "Location": location } });
}

async function handleEditProvider(request, env) {
  const body = await request.text();
  const params = new URLSearchParams(body);
  const id = params.get("id");
  const name = params.get("name")?.trim();
  const slugRaw = params.get("slug")?.trim();
  const baseUrl = params.get("base_url")?.trim();

  if (!id || !name || !baseUrl) {
    return new Response("Missing required fields", { status: 400 });
  }

  const slug = slugRaw || providerSlug(name);

  // Only the fields the form actually sent are written. The Edit Provider modal
  // has no `tokens` field, and rebuilding from null used to write `tokens = '[]'`
  // — so renaming a provider silently deleted every API key on it.
  const sets = ["name = ?", "slug = ?", "base_url = ?"];
  const binds = [name, slug, baseUrl];

  const fieldsRaw = params.get("credential_fields");
  const fields = fieldsRaw === null
    ? parseCredentialFieldsForm(null)
    : parseCredentialFieldsForm(fieldsRaw);
  if (fieldsRaw !== null) {
    sets.push("credential_fields = ?");
    binds.push(JSON.stringify(fields));
  }

  const authStyle = params.get("auth_style");
  if (authStyle !== null && authStyle.trim() !== "") {
    sets.push("auth_style = ?");
    binds.push(authStyle.trim());
  }

  const tokensRaw = params.get("tokens");
  if (tokensRaw !== null && tokensRaw.trim() !== "") {
    // Parsing needs the field list; when the form did not resend it, use what
    // the provider already has.
    let declared = fields;
    if (fieldsRaw === null) {
      const { results } = await env.DB.prepare(
        "SELECT credential_fields FROM custom_providers WHERE id = ?"
      ).bind(parseInt(id)).all();
      declared = parseCredentialFields(results?.[0]?.credential_fields);
    }
    const parsed = parseBulkTokens(tokensRaw, declared);
    if (parsed.error) return new Response(parsed.error, { status: 400 });
    sets.push("tokens = ?");
    binds.push(tokensToJSON(parsed.tokens));
  }

  binds.push(parseInt(id));

  try {
    await env.DB.prepare(
      `UPDATE custom_providers SET ${sets.join(", ")} WHERE id = ?`
    ).bind(...binds).run();
  } catch (e) {
    if (e.message?.includes("UNIQUE")) {
      return new Response("A provider with this URL already exists", { status: 409 });
    }
    throw e;
  }

  invalidateCatalogCache();
  return new Response(null, { status: 302, headers: { "Location": "/admin/providers?edited=1" } });
}

async function handleDeleteProvider(request, env) {
  const body = await request.text();
  const params = new URLSearchParams(body);
  const id = params.get("id");
  if (!id) return new Response("Missing ID", { status: 400 });

  await env.DB.prepare("DELETE FROM custom_providers WHERE id = ?").bind(parseInt(id)).run();
  invalidateCatalogCache();
  return new Response(null, { status: 302, headers: { "Location": "/admin/providers?deleted=1" } });
}

// ─── Subscription parsing (BPB / VLESS / Trojan / VMess / SS) ───────────
// A subscription body is either plain text (one share-link per line) or
// base64 of that. We parse each config into a small descriptor the relay
// can actually tunnel with. Only tcp+tls configs are usable by the relay's
// HTTP-over-TLS forwarder; others are listed but marked unusable so the
// admin is never misled into selecting one that cannot carry traffic.
function parseSubConfigs(raw) {
  try {
    const parsed = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed.filter(c => c && typeof c === "object") : [];
  } catch (e) { return []; }
}

function parseSubSelected(raw) {
  try {
    const parsed = JSON.parse(raw || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.map(x => parseInt(x, 10)).filter(x => Number.isFinite(x) && x >= 0);
  } catch (e) { return []; }
}

function b64DecodeLoose(text) {
  const cleaned = String(text || "").replace(/\s/g, "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = cleaned + "=".repeat((4 - (cleaned.length % 4)) % 4);
  try { return atob(padded); } catch (e) { return null; }
}

function parseSubscriptionText(text) {
  const raw = String(text || "").trim();
  if (!raw) return [];
  const decoded = b64DecodeLoose(raw);
  const body = (decoded && /:\/\/|\n/.test(decoded)) ? decoded : raw;
  const lines = body.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  const out = [];
  for (const line of lines) {
    const cfg = parseConfigLine(line);
    if (cfg) out.push(cfg);
  }
  return out;
}

function parseConfigLine(line) {
  const m = line.match(/^(vless|trojan|vmess|ss):\/\/(.+)$/i);
  if (!m) return null;
  const proto = m[1].toLowerCase();
  const rest = m[2];
  try {
    if (proto === "vmess") {
      const jsonText = b64DecodeLoose(rest.split("#")[0]);
      if (!jsonText) return null;
      const j = JSON.parse(jsonText);
      const nameIdx = line.indexOf("#");
      const name = nameIdx >= 0 ? safeDecodeURIComponent(line.slice(nameIdx + 1)) : (j.ps || "");
      return {
        proto, name: name || `${j.add || "?"}:${j.port || "?"}`,
        host: String(j.add || ""), port: parseInt(j.port, 10) || 443,
        uuid: String(j.id || ""), security: String(j.tls || ""),
        network: String(j.net || "tcp"),
        wsPath: String(j.path || ""), wsHost: String(j.host || ""),
        usable: ["tcp", "ws"].includes(String(j.net || "tcp").toLowerCase()),
        raw: line,
      };
    }
    // vless://uuid@host:port?params#name | trojan://pass@host:port?... | ss://base64@host:port#name
    const hashAt = rest.indexOf("#");
    const name = hashAt >= 0 ? safeDecodeURIComponent(rest.slice(hashAt + 1)) : "";
    const noHash = hashAt >= 0 ? rest.slice(0, hashAt) : rest;
    const qAt = noHash.indexOf("?");
    const query = qAt >= 0 ? noHash.slice(qAt + 1) : "";
    const params = new URLSearchParams(query);
    const hostPort = (qAt >= 0 ? noHash.slice(0, qAt) : noHash);
    const at = hostPort.lastIndexOf("@");
    if (at < 0) return null;
    let cred = hostPort.slice(0, at);
    const hp = hostPort.slice(at + 1);
    if (proto === "ss") {
      // ss://base64(method:pass)@host:port  OR  ss://base64(method:pass@host:port)
      const decodedCred = b64DecodeLoose(cred);
      if (decodedCred && decodedCred.includes(":")) cred = decodedCred;
      // If the whole thing was base64(method:pass@host:port), re-split:
      const innerAt = cred.lastIndexOf("@");
      let innerHost = hp;
      if (innerAt >= 0 && !hp.includes(":")) { innerHost = cred.slice(innerAt + 1); cred = cred.slice(0, innerAt); }
      const hp2 = parseHostPort(innerHost);
      return {
        proto, name: name || `${hp2.host}:${hp2.port}`,
        host: hp2.host, port: hp2.port, uuid: cred,
        security: "", network: (params.get("type") || "tcp").toLowerCase(),
        usable: false, // SS needs its own crypto handshake; listed, not tunnelled (yet)
        raw: line,
      };
    }
    const hpParsed = parseHostPort(hp);
    if (!hpParsed.host) return null;
    const network = (params.get("type") || params.get("net") || "tcp").toLowerCase();
    const security = (params.get("security") || "").toLowerCase();
    const wsPath = params.get("path") || "";
    const wsHost = params.get("host") || params.get("sni") || "";
    // BPB subscriptions are overwhelmingly vless+ws+tls (host header + path).
    // Those ARE usable: the relay opens a WebSocket to host:port+path and
    // speaks VLESS inside it. Plain tcp+tls is also usable (direct TLS).
    const usable = (network === "ws" || network === "tcp")
      && (security === "tls" || security === "" || security === "none");
    return {
      proto, name: name || `${hpParsed.host}:${hpParsed.port}`,
      host: hpParsed.host, port: hpParsed.port, uuid: safeDecodeURIComponent(cred),
      security, network, wsPath, wsHost,
      usable,
      raw: line,
    };
  } catch (e) { return null; }
}

function parseHostPort(hp) {
  const s = String(hp || "").split("/")[0];
  if (s.startsWith("[")) {
    const end = s.indexOf("]");
    return { host: s.slice(1, end), port: parseInt(s.slice(end + 2), 10) || 443 };
  }
  const colon = s.lastIndexOf(":");
  if (colon < 0) return { host: s, port: 443 };
  return { host: s.slice(0, colon), port: parseInt(s.slice(colon + 1), 10) || 443 };
}

function safeDecodeURIComponent(x) {
  try { return decodeURIComponent(String(x || "")); } catch (e) { return String(x || ""); }
}

// Fetch a subscription URL (SSRF-guarded: https only is enforced by caller
// form validation; here we just fetch + parse). Returns {configs, source}.
async function fetchSubscription(subUrl, env) {
  const res = await fetch(subUrl, {
    headers: { "User-Agent": "cfrouter-egress-subscription" },
    signal: AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined,
  });
  if (!res.ok) throw new Error(`subscription fetch HTTP ${res.status}`);
  const text = await res.text();
  const configs = parseSubscriptionText(text);
  return { configs, bytes: text.length };
}

// Egress-country rotation toggle for one provider. The form posts the whole
// block every time (checkboxes for each country + the rotate-every number),
// so this handler writes exactly what it received — unchecking everything
// stores an empty list, which pickEgressCountry treats as "off" alongside
// egress_enabled = 0.
async function handleSetEgress(request, env) {
  const body = await request.text();
  const params = new URLSearchParams(body);
  const providerId = params.get("provider_id");
  if (!providerId || !/^\d+$/.test(providerId)) return new Response("Missing provider_id", { status: 400 });

  const enabled = params.get("egress_enabled") === "1" ? 1 : 0;
  const countries = EGRESS_NODES.map(n => n.code).filter(c => params.get(`egress_${c}`) === "1");
  const rotateEvery = Math.min(100000, Math.max(1, parseInt(params.get("egress_rotate_every"), 10) || 100));
  // BPB-style chain mode: egress IP = the chain proxy's, set per provider.
  // Stored here (not on the relay) so one relay worker can serve many
  // providers with different chains; the relay receives it per-request.
  const mode = params.get("egress_mode") === "chain" ? "chain" : "placement";
  const chainProxies = String(params.get("egress_chain_proxies") || "").trim().slice(0, 4000);

  await env.DB.prepare(
    "UPDATE custom_providers SET egress_enabled = ?, egress_countries = ?, egress_rotate_every = ?, egress_mode = ?, egress_chain_proxies = ? WHERE id = ?"
  ).bind(enabled, JSON.stringify(countries), rotateEvery, mode, chainProxies, parseInt(providerId)).run();
  invalidateCatalogCache();

  return new Response(null, { status: 302, headers: { "Location": `/admin/providers/${providerId}?saved=1` } });
}

// Fetch + parse the provider's subscription (URL form value wins; body
// paste is also accepted). Stores configs on the provider row and switches
// egress_mode to subscription so traffic rotates through the selection.
async function handleEgressSubFetch(request, env) {
  const body = await request.text();
  const params = new URLSearchParams(body);
  const providerId = parseInt(params.get("provider_id"), 10);
  if (!providerId) return Response.json({ error: "Missing provider_id" }, { status: 400 });

  const subUrl = String(params.get("egress_sub_url") || "").trim();
  const pasted = String(params.get("egress_sub_text") || "").trim();

  let configs = [];
  let source = "";
  try {
    if (subUrl) {
      if (!/^https:\/\//i.test(subUrl)) {
        return Response.json({ error: "Subscription URL must be https:// (refusing non-https fetch)." }, { status: 400 });
      }
      const fetched = await fetchSubscription(subUrl, env);
      configs = fetched.configs;
      source = `fetched ${fetched.bytes} bytes from URL`;
    } else if (pasted) {
      configs = parseSubscriptionText(pasted);
      source = "parsed pasted text";
    } else {
      return Response.json({ error: "Provide a subscription URL or paste subscription text." }, { status: 400 });
    }
  } catch (e) {
    return Response.json({ error: `Subscription fetch failed: ${e.message || e}` }, { status: 502 });
  }
  if (!configs.length) {
    return Response.json({ error: "No vless/trojan/vmess/ss configs found in that subscription. Paste a BPB subscription link/text and try again." }, { status: 400 });
  }

  // Default selection: usable configs only (tcp+tls). Admin can adjust.
  const selected = configs.map((c, i) => (c.usable ? i : -1)).filter(i => i >= 0);
  await env.DB.prepare(
    "UPDATE custom_providers SET egress_sub_url = ?, egress_sub_configs = ?, egress_sub_selected = ?, egress_mode = 'subscription', egress_enabled = 1 WHERE id = ?"
  ).bind(subUrl, JSON.stringify(configs), JSON.stringify(selected), providerId).run();
  invalidateCatalogCache();

  return Response.json({
    ok: true, source, count: configs.length,
    selected,
    configs: configs.map((c, i) => ({
      index: i, proto: c.proto, name: c.name, host: c.host, port: c.port,
      network: c.network, security: c.security, usable: !!c.usable,
    })),
  });
}

// Persist the admin's config selection (checkboxes) + rotation interval.
async function handleEgressSubSet(request, env) {
  const body = await request.text();
  const params = new URLSearchParams(body);
  const providerId = parseInt(params.get("provider_id"), 10);
  if (!providerId) return Response.json({ error: "Missing provider_id" }, { status: 400 });

  const rawSel = String(params.get("egress_sub_selected") || "");
  let selected = [];
  try { selected = JSON.parse(rawSel); } catch (e) { selected = []; }
  if (!Array.isArray(selected)) selected = [];
  selected = selected.map(x => parseInt(x, 10)).filter(x => Number.isFinite(x) && x >= 0);
  const rotateEvery = Math.min(100000, Math.max(1, parseInt(params.get("egress_rotate_every"), 10) || 100));
  const enabledChecked = params.get("egress_enabled") === "1";
  await env.DB.prepare(
    "UPDATE custom_providers SET egress_sub_selected = ?, egress_rotate_every = ?, egress_enabled = ? WHERE id = ?"
  ).bind(JSON.stringify(selected), rotateEvery, enabledChecked ? 1 : 0, providerId).run();
  invalidateCatalogCache();
  return Response.json({ ok: true, selected, rotateEvery });
}

// Verify a relay really runs where its placement hint says: ask it for
// /health over the Service Binding and report the colo/country IT observed.
// This is the only honest check — placement is a hint Cloudflare maps to the
// lowest-latency datacenter, so "Italy" is a claim until the relay says MXP.
async function handleEgressTest(request, env) {
  const body = await request.text();
  const params = new URLSearchParams(body);
  const code = (params.get("country") || "").trim().toLowerCase();
  if (!code) {
    return Response.json({ error: `Unknown country "${code}".` }, { status: 400 });
  }
  try {
    const token = (env.EGRESS_RELAY_TOKEN || "").trim();
    const res = await callRelay(env, code, "/health", {
      headers: token ? { "X-Relay-Token": token } : {},
    });
    const data = await res.json().catch(() => ({}));
    const node = egressNode(code);
    return Response.json({
      country: code, status: res.status, ...data,
      transport: res.headers.get("x-relay-transport") || null,
      calledUrl: res.headers.get("x-relay-called-url") || relayPublicUrl(env, code, "/health"),
      expected: node ? { colo: node.colo, region: node.region, conf: node.conf } : null,
      match: data.colo && node ? data.colo === node.colo
             : data.country && code ? data.country.toLowerCase() === code
             : null,
    });
  } catch (e) {
    return Response.json({
      error: e.message || "Relay unreachable",
      calledUrl: e.relayUrl || relayPublicUrl(env, code, "/health"),
      attempts: e.relayErrors || null,
    }, { status: 502 });
  }
}

// Ground-truth egress check: ask the RELAY (not this Worker, not the browser)
// to fetch a public IP-echo service and report the IP/geo the echo sees.
// That is exactly the IP + country + ASN an upstream rate limiter attributes
// to calls from this relay — /health alone only proves placement, not the
// egress identity upstreams key on. Requires the relay binary to be the new
// version (with /ip-probe); older relays answer 404, which we say plainly.
async function handleEgressIpProbe(request, env) {
  const body = await request.text();
  const params = new URLSearchParams(body);
  const code = (params.get("country") || "").trim().toLowerCase();

  // Subscription probe: {provider_id, config_index} → probe through that
  // config via any bound relay. This is the ground truth for chain mode.
  const providerId = parseInt(params.get("provider_id"), 10);
  const configIndex = parseInt(params.get("config_index"), 10);
  if (providerId && Number.isFinite(configIndex)) {
    const token = (env.EGRESS_RELAY_TOKEN || "").trim();
    if (!token) return Response.json({ error: "EGRESS_RELAY_TOKEN is not set on cfrouter — relay will reject probes with 401." }, { status: 400 });
    let provider = null;
    try { provider = await env.DB.prepare("SELECT egress_sub_configs FROM custom_providers WHERE id = ?").bind(providerId).first(); } catch (e) {}
    const configs = parseSubConfigs(provider?.egress_sub_configs);
    const cfg = configs[configIndex];
    if (!cfg) return Response.json({ error: `Config #${configIndex} not found — fetch the subscription first.` }, { status: 400 });
    const relayCode = (parseEgressCountries(provider?.egress_countries)[0])
      || EGRESS_NODES.map(n => n.code).find(c => egressBinding(env, c));
    if (!relayCode) return Response.json({ error: "No relay binding deployed — bind at least one EGRESS_<CC> relay (or tick a country), then probe." }, { status: 400 });
    try {
      const res = await callRelay(env, relayCode, "/ip-probe", {
        method: "POST",
        headers: { "X-Relay-Token": token, "Content-Type": "application/json" },
        body: JSON.stringify({ config: cfg }),
      });
      const data = await res.json().catch(() => ({}));
      return Response.json({
        ok: res.ok, country: relayCode, configIndex,
        label: cfg.name || `${cfg.host}:${cfg.port}`,
        egress: data.egress || {}, relay: data.relay || null, via: data.via || null,
        status: res.status,
        error: res.ok ? null : (data.errors ? data.errors.join("; ") : `HTTP ${res.status}`),
      }, { status: res.ok ? 200 : 502 });
    } catch (e) {
      return Response.json({ error: e.message || "Relay unreachable", configIndex }, { status: 502 });
    }
  }

  const node = egressNode(code);
  const binding = egressBinding(env, code);
  if (!code || !node) {
    return Response.json({ error: `Unknown country "${code}".` }, { status: 400 });
  }
  const token = (env.EGRESS_RELAY_TOKEN || "").trim();
  if (!token) {
    return Response.json({
      error: "EGRESS_RELAY_TOKEN is not set on cfrouter — the relay will reject probes (and /forward) with 401.",
      expected: { colo: node.colo, region: node.region, conf: node.conf },
    }, { status: 400 });
  }
  try {
    const res = await callRelay(env, code, "/ip-probe", {
      headers: { "X-Relay-Token": token },
    });
    const transport = res.headers.get("x-relay-transport") || null;
    const publicError = res.headers.get("x-relay-public-error") || null;
    const calledUrl = res.headers.get("x-relay-called-url") || relayPublicUrl(env, code, "/ip-probe");
    const data = await res.json().catch(() => ({}));
    if (res.status === 404) {
      // Two different 404s land here: (a) edge 1042 — no workers.dev route
      // for this hostname at all; (b) the relay answered 404 itself (old
      // binary without /ip-probe). publicError carries the edge body for
      // (a); transport=binding with no publicError noise means (b).
      const edge404 = /1042/.test(publicError || "") || transport === "binding" && /1042/.test(publicError || "");
      return Response.json({
        error: edge404
          ? `no workers.dev route for ${calledUrl} (edge 404 / error 1042) — run 🚀 Bootstrap placement: it PUTs the script AND enables the route (POST …/scripts/${relayScriptName(code)}/subdomain). Do not redeploy by hand.`
          : "relay is running an old binary without /ip-probe — press 🚀 Bootstrap placement (it redeploys the current relay source with placement + route)",
        country: code, relayStatus: res.status,
        relay: data.relay || null,
        transport, publicError, calledUrl,
        expected: { colo: node.colo, region: node.region, conf: node.conf },
      }, { status: 502 });
    }
    const egress = data.egress || {};
    const observedCountry = (egress.country || data.relay?.country || "").toLowerCase() || null;
    return Response.json({
      country: code,
      label: node.label,
      expected: { colo: node.colo, city: node.city, region: node.region, conf: node.conf },
      relay: data.relay || null,
      egress,
      source: data.source || null,
      transport,
      publicError,
      calledUrl,
      status: res.status,
      verdict: !res.ok ? "probe-failed"
        : observedCountry === code.toUpperCase().toLowerCase() || observedCountry === code ? "match"
        : observedCountry ? "mismatch"
        : "unknown",
      note: res.ok && observedCountry && observedCountry !== code
        ? (transport === "binding"
            ? `public path failed (${publicError || "see calledUrl"}) so this ran via Service Binding in the main worker's colo (${observedCountry.toUpperCase()}) — placement does not apply over bindings. Fix the public route (Bootstrap enables it; check Settings → Domains & Routes on the relay), then re-probe.`
            : `ran via public URL but echo still sees ${observedCountry.toUpperCase()} instead of ${code.toUpperCase()} (${node.colo}) — placement is a hint, not a pin: if this persists after a minute of traffic, Smart/Targeted routing has not moved this relay; trust the echo and pick a country it actually serves.`)
        : null,
    }, { status: res.ok ? 200 : 502 });
  } catch (e) {
    return Response.json({
      error: e.message || "Relay unreachable", country: code,
      calledUrl: e.relayUrl || relayPublicUrl(env, code, "/ip-probe"),
      attempts: e.relayErrors || null,
    }, { status: 502 });
  }
}

// ─── Dashboard-only relay bootstrap ─────────────────────────────────────
// Placement cannot be set from the dashboard editor, and there is no
// `wrangler deploy` at runtime. What DOES exist is the same REST API
// wrangler itself calls: PUT /accounts/{id}/workers/scripts/{name} with a
// multipart body whose `metadata` part carries the placement. So an admin
// who can only use the dashboard pastes ONE script token (Workers Scripts:
// Edit) into this worker as CF_API_TOKEN (+ CF_ACCOUNT_ID), and the panel
// button below performs that PUT with the node's placement region — exactly
// the deploy `wrangler deploy -c relay/wrangler.<cc>.toml` would do.
//
// Safety properties:
//  - The token stays in env (a Worker secret), never in the browser, never
//    echoed back. Responses only ever say "set / not set".
//  - Runs only for countries the admin already ticked for this provider and
//    that are bound here — the button cannot create stray workers.
//  - Idempotent: re-running just re-PUTs the same script+placement. There is
//    deliberately no "remove" — deletes stay a dashboard action.
//  - The relay source is embedded below (RELAY_SOURCE). It MUST stay in sync
//    with relay/src/relay.js — that file is the canonical copy for people
//    with wrangler; this embedded copy is only for dashboard-only installs.

const CF_API_BASE = "https://api.cloudflare.com/client/v4";

async function cfApiToken(env) {
  // Env secret wins; DB fallback uses getSetting's non-env path.
  if ((env.CF_API_TOKEN || "").trim()) return env.CF_API_TOKEN.trim();
  return (await getSetting(env, "cf_api_token", null)) || "";
}

async function cfAccountId(env) {
  if ((env.CF_ACCOUNT_ID || "").trim()) return env.CF_ACCOUNT_ID.trim();
  return (await getSetting(env, "cf_account_id", null)) || "";
}

function cfHeaders(env) {
  return { Authorization: `Bearer ${env.__cfToken}` };
}

async function cfListScripts(env) {
  const res = await fetch(`${CF_API_BASE}/accounts/${env.__cfAccount}/workers/scripts`, {
    headers: cfHeaders(env),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) {
    throw new Error(`list scripts failed (HTTP ${res.status}): ${JSON.stringify(data.errors || data).slice(0, 300)}`);
  }
  return data.result || [];
}

async function cfGetScriptSettings(env, scriptName) {
  const res = await fetch(`${CF_API_BASE}/accounts/${env.__cfAccount}/workers/scripts/${encodeURIComponent(scriptName)}/settings`, {
    headers: cfHeaders(env),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) return null;
  return data.result || null;
}

// Read a script's workers.dev route state: true / false / null (unknown).
async function cfGetScriptSubdomain(env, scriptName) {
  try {
    const res = await fetch(
      `${CF_API_BASE}/accounts/${env.__cfAccount}/workers/scripts/${encodeURIComponent(scriptName)}/subdomain`,
      { headers: cfHeaders(env) }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) return null;
    return data.result?.enabled === true;
  } catch (e) { return null; }
}

// Enable a script on the workers.dev subdomain, then READ IT BACK. Without
// this route the public URL callRelay builds 404s at the edge, silently
// falls back to the Service Binding, and placement never applies — the
// relay ends up running in the main worker's colo. The POST response alone
// does not prove the route stuck, so verify with a follow-up GET and say
// plainly what Cloudflare reports. POST scripts/{name}/subdomain {enabled:true}.
async function cfEnableScriptSubdomain(env, scriptName) {
  const before = await cfGetScriptSubdomain(env, scriptName);
  if (before === true) {
    return { ok: true, detail: "workers.dev route already on" };
  }
  try {
    // Mirrors wrangler's own subdomainDeploy call exactly, including the
    // previews_enabled field and the dated API header wrangler sends.
    // Omitting previews_enabled (or the header) is accepted with 200 but
    // silently leaves the route off — which is why every relay kept 404ing
    // at the edge (error 1042) despite "enabled" deploys.
    const res = await fetch(
      `${CF_API_BASE}/accounts/${env.__cfAccount}/workers/scripts/${encodeURIComponent(scriptName)}/subdomain`,
      {
        method: "POST",
        headers: {
          ...cfHeaders(env),
          "Content-Type": "application/json",
          "Cloudflare-Workers-Script-Api-Date": "2025-08-01",
        },
        body: JSON.stringify({ enabled: true, previews_enabled: true }),
      }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      return {
        ok: false,
        detail: `route was ${before === null ? "unknown" : before ? "on" : "off"}; enable HTTP ${res.status}: ${JSON.stringify(data.errors || data).slice(0, 240)}`,
      };
    }
    const after = await cfGetScriptSubdomain(env, scriptName);
    if (after === true) {
      return { ok: true, detail: `workers.dev route enabled (was ${before === null ? "unknown" : before ? "on" : "off"}, now on; POST enabled=${data.result?.enabled})` };
    }
    return {
      ok: false,
      detail: `enable accepted but read-back says route=${after === null ? "unknown" : after} (was ${before === null ? "unknown" : before}) — if the token lacks Workers Scripts write on this script, Cloudflare silently keeps it off`,
    };
  } catch (e) {
    return { ok: false, detail: `subdomain enable failed: ${e.message || e}` };
  }
}

// The account's workers.dev subdomain ("<sub>.workers.dev"), fetched once
// from the API and cached per-isolate. relayPublicUrl previously GUESSED
// "<script>.workers.dev", which only works when the account subdomain
// happens to be empty — for everyone else the public call 404s silently
// and placement never applies. GET /accounts/{id}/workers/subdomain is
// the authoritative source (needs Workers Metadata/Scripts read).
let _relaySubdomainCache = null;
// The API returns a bare label ("pejvan"), not a host. A relay hostname is
// "<script>.<label>.workers.dev" — using the label alone builds
// "cfrouter-relay-it.pejvan", which does not resolve, silently falls back
// to the Service Binding, and placement never applies (the exact failure
// the probe showed: via=binding, colo=EWR for every country). Normalize
// both the API value and a hand-set RELAY_SUBDOMAIN to a full host suffix.
function normalizeRelaySubdomain(raw) {
  let sub = String(raw || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/$/, "").replace(/^\.+/, "").replace(/\.$/, "");
  if (!sub) return "";
  if (sub === "workers.dev" || sub.endsWith(".workers.dev")) return sub;
  return `${sub}.workers.dev`;
}

async function cfAccountSubdomain(env) {
  const forced = normalizeRelaySubdomain(env?.RELAY_SUBDOMAIN);
  if (forced) return forced;
  if (_relaySubdomainCache) return _relaySubdomainCache;
  const token = await cfApiToken(env);
  const account = await cfAccountId(env);
  if (!token || !account) return null;
  try {
    const res = await fetch(`${CF_API_BASE}/accounts/${account}/workers/subdomain`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await res.json().catch(() => ({}));
    const sub = normalizeRelaySubdomain(data?.result?.subdomain);
    if (sub) {
      _relaySubdomainCache = sub;
      return sub;
    }
  } catch (e) { /* fall through to null */ }
  return null;
}

// One relay node → PUT script with placement. Returns {ok, detail}.
async function cfDeployRelayWithPlacement(env, node) {
  const scriptName = `cfrouter-relay-${node.code}`;
  const form = new FormData();
  // The entrypoint must be BOTH named by main_module AND declared as an ES
  // module in `modules`, or Cloudflare uploads it as a legacy service-worker
  // script and rejects `export default` with error 10021. Part name ==
  // filename == main_module value; that triple is what the API keys on.
  // Placement shape matters: {region} alone only steers an INDEPENDENT
  // fetch handler (public request). A Service Binding call runs on the
  // caller's colo by default, so region-only placement was silently
  // ignored over bindings — every relay probed as the main worker's US
  // colo. The documented binding split is: caller stays at the edge,
  // callee runs with placement. Use targeted mode carrying BOTH the mode
  // and the region so placement applies over the binding transport too.
  const metadata = {
    main_module: "index.js",
    compatibility_date: "2024-12-01",
    compatibility_flags: [],
    placement: { mode: "targeted", region: node.region },
    modules: [{ name: "index.js", type: "esModule" }],
  };
  form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
  form.append("index.js", new Blob([RELAY_SOURCE], { type: "application/javascript+module" }), "index.js");
  const res = await fetch(
    `${CF_API_BASE}/accounts/${env.__cfAccount}/workers/scripts/${encodeURIComponent(scriptName)}`,
    { method: "PUT", headers: cfHeaders(env), body: form }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) {
    return { ok: false, detail: `HTTP ${res.status}: ${JSON.stringify(data.errors || data).slice(0, 300)}` };
  }
  // Placement is useless without a public route: enable workers.dev here so
  // callRelay's public URL actually lands on this script. This is the step
  // that was silently failing before: the PUT created/updated the script,
  // placement stored fine, but no workers.dev route existed, so the public
  // URL 404'd at the edge (error 1042) and calls fell back to the binding.
  const route = await cfEnableScriptSubdomain(env, scriptName);
  // Read back what Cloudflare actually stored — the PUT response alone does
  // not prove placement landed, and a silent drop is exactly the failure
  // mode this feature exists to fix.
  const settings = await cfGetScriptSettings(env, scriptName).catch(() => null);
  const storedPl = settings?.placement || null;
  const stored = storedPl?.region || null;
  const storedDesc = storedPl ? `${storedPl.mode || "?"}/${stored || "?"}` : "missing";
  return {
    ok: stored === node.region && storedPl?.mode === "targeted" && route.ok,
    detail: (stored === node.region && storedPl?.mode === "targeted"
      ? `placement=${storedDesc} stored`
      : `PUT accepted but placement read-back is "${storedDesc}" (expected targeted/${node.region}) — Cloudflare may need a moment; re-check with Status`)
      + `; ${route.detail}`,
  };
}

// Is the dashboard bootstrap usable at all? Reports booleans only — the
// token itself never leaves the Worker.
async function handleEgressBootstrapStatus(request, env) {
  const token = await cfApiToken(env);
  const account = await cfAccountId(env);
  if (!token || !account) {
    return Response.json({
      ready: false,
      hasToken: !!token, hasAccount: !!account,
      error: "Bootstrap token/account not set. In the Cloudflare dashboard for THIS worker (cfrouter) add two secrets: CF_API_TOKEN and CF_ACCOUNT_ID (see the panel note).",
    });
  }
  env.__cfToken = token; env.__cfAccount = account;
  try {
    const scripts = await cfListScripts(env);
    const names = new Set((scripts || []).map(s => s.id));
    const nodes = EGRESS_NODES.filter(n => names.has(`cfrouter-relay-${n.code}`));
    const routeState = {};
    const placementState = {};
    await Promise.all(nodes.map(async n => {
      routeState[n.code] = await cfGetScriptSubdomain(env, `cfrouter-relay-${n.code}`);
      const settings = await cfGetScriptSettings(env, `cfrouter-relay-${n.code}`).catch(() => null);
      const pl = settings?.placement || null;
      // Report the FULL stored placement ("targeted/gcp:europe-west8"), not
      // just the region — a dropped mode is otherwise invisible here.
      placementState[n.code] = pl ? `${pl.mode || "?"}/${pl.region || pl.host || pl.hostname || "?"}` : null;
    }));
    const sub = await cfAccountSubdomain(env);
    return Response.json({
      ready: true, hasToken: true, hasAccount: true,
      accountId: account,
      subdomain: sub,
      routeState,
      placementState,
      boundRelays: nodes.map(n => n.code),
      deployable: EGRESS_NODES.map(n => n.code).filter(c => !names.has(`cfrouter-relay-${c}`)),
    });
  } catch (e) {
    return Response.json({ ready: false, hasToken: true, hasAccount: true, error: e.message });
  }
}

// Deploy (or re-deploy) the ticked+bound relays WITH placement, via the API.
// POST {provider_id} → deploys that provider's ticked countries.
async function handleEgressBootstrap(request, env) {
  const body = await request.text();
  const params = new URLSearchParams(body);
  const providerId = parseInt(params.get("provider_id"), 10);
  if (!providerId) return Response.json({ error: "Missing provider_id" }, { status: 400 });

  const token = await cfApiToken(env);
  const account = await cfAccountId(env);
  if (!token || !account) {
    return Response.json({
      error: "CF_API_TOKEN / CF_ACCOUNT_ID not set on this worker. Add them as secrets in the dashboard (Worker → Settings → Variables), then retry.",
      hasToken: !!token, hasAccount: !!account,
    }, { status: 400 });
  }
  env.__cfToken = token; env.__cfAccount = account;

  let provider;
  try {
    provider = (await env.DB.prepare("SELECT id, egress_countries FROM custom_providers WHERE id = ?")
      .bind(providerId).first());
  } catch (e) { /* fall through */ }
  if (!provider) return Response.json({ error: "Provider not found" }, { status: 404 });

  const ticked = parseEgressCountries(provider.egress_countries);
  // A relay is deployable when it is bound here OR already exists as a
  // script in the account: calls go to its public workers.dev URL, so the
  // Service Binding is only a fallback transport, not the primary path.
  let existing = new Set();
  try {
    const scripts = await cfListScripts(env);
    existing = new Set((scripts || []).map(x => x.id));
  } catch (e) { /* fall back to bindings only */ }
  const targets = ticked.filter(c => egressBinding(env, c) !== null || existing.has(relayScriptName(c)));
  const skipped = ticked.filter(c => !targets.includes(c));
  if (!ticked.length) {
    return Response.json({ error: "No countries ticked for this provider — tick at least one country above first, then Save egress." }, { status: 400 });
  }
  if (!targets.length) {
    return Response.json({
      error: "None of the ticked countries exists as a relay yet. Create the Worker in the dashboard first (name cfrouter-relay-<cc>, paste relay.js), or add EGRESS_<CC> Service Bindings (Worker → Settings → Bindings) for: " + ticked.map(c => c.toUpperCase()).join(", "),
      skipped,
    }, { status: 400 });
  }

  const results = [];
  for (const code of targets) {
    const node = egressNode(code);
    try {
      const r = await cfDeployRelayWithPlacement(env, node);
      results.push({ country: code, ok: r.ok, detail: r.detail, region: node.region });
    } catch (e) {
      results.push({ country: code, ok: false, detail: e.message || String(e), region: node.region });
    }
  }
  const allOk = results.every(r => r.ok);
  return Response.json({ ok: allOk, results, skipped }, { status: allOk ? 200 : 207 });
}

// After a bootstrap deploy, probe the relay again through its binding and
// report whether the egress country now matches the label. Placement takes
// a little while to propagate, so this is a separate, re-runnable check.
// Enable ONLY the workers.dev route for this provider's ticked relays.
// No script PUT, no placement change — isolates "route off" from every
// other failure. Reports before/after from the API itself.
async function handleEgressEnableRoutes(request, env) {
  const body = await request.text();
  const params = new URLSearchParams(body);
  const providerId = parseInt(params.get("provider_id"), 10);
  if (!providerId) return Response.json({ error: "Missing provider_id" }, { status: 400 });

  const token = await cfApiToken(env);
  const account = await cfAccountId(env);
  if (!token || !account) {
    return Response.json({
      error: "CF_API_TOKEN / CF_ACCOUNT_ID not set on this worker — cannot enable routes. Add them in the dashboard (Worker → Settings → Variables), then retry.",
      hasToken: !!token, hasAccount: !!account,
    }, { status: 400 });
  }
  env.__cfToken = token; env.__cfAccount = account;

  let provider;
  try {
    provider = (await env.DB.prepare("SELECT id, egress_countries FROM custom_providers WHERE id = ?")
      .bind(providerId).first());
  } catch (e) { /* fall through */ }
  if (!provider) return Response.json({ error: "Provider not found" }, { status: 404 });

  const ticked = parseEgressCountries(provider.egress_countries);
  if (!ticked.length) {
    return Response.json({ error: "No countries ticked for this provider — tick at least one country above first, then Save egress." }, { status: 400 });
  }

  const results = [];
  for (const code of ticked) {
    const node = egressNode(code);
    const scriptName = relayScriptName(code);
    const before = await cfGetScriptSubdomain(env, scriptName);
    // Script must exist — enabling a route for a non-existent script is a
    // no-op the API may accept silently; say so instead of faking success.
    let exists = true;
    try {
      const scripts = await cfListScripts(env);
      exists = (scripts || []).some(x => x.id === scriptName);
    } catch (e) { exists = null; }
    if (exists === false) {
      results.push({ country: code, ok: false, detail: `script ${scriptName} not found in account — create it in the dashboard (name exactly ${scriptName}) or press Bootstrap` });
      continue;
    }
    const route = await cfEnableScriptSubdomain(env, scriptName);
    const after = await cfGetScriptSubdomain(env, scriptName);
    results.push({
      country: code,
      ok: route.ok && after === true,
      detail: `route before=${before === null ? "unknown" : before} → after=${after === null ? "unknown" : after}; placement=${node?.region || "?"}; ${route.detail}`,
    });
  }
  const allOk = results.every(r => r.ok);
  return Response.json({ ok: allOk, results }, { status: allOk ? 200 : 207 });
}

async function handleEgressBootstrapVerify(request, env) {
  const body = await request.text();
  const params = new URLSearchParams(body);
  const code = (params.get("country") || "").trim().toLowerCase();
  const node = egressNode(code);
  if (!code || !node) return Response.json({ error: `Unknown country "${code}".` }, { status: 400 });
  // Reuse the ground-truth probe handler's logic by calling the relay
  // directly, so verify never depends on panel state.
  const binding = egressBinding(env, code);
  if (!binding) {
    // Not fatal: verify goes through the relay's public URL anyway.
  }
  const token = (env.EGRESS_RELAY_TOKEN || "").trim();
  if (!token) {
    return Response.json({ error: "EGRESS_RELAY_TOKEN not set on cfrouter — relay probes will 401.", country: code }, { status: 400 });
  }
  try {
    const res = await callRelay(env, code, "/ip-probe", { headers: { "X-Relay-Token": token } });
    const data = await res.json().catch(() => ({}));
    const egress = data.egress || {};
    const observed = (egress.country || data.relay?.country || "").toLowerCase() || null;
    return Response.json({
      country: code,
      expected: { colo: node.colo, region: node.region },
      egressIp: egress.ip || null,
      observedCountry: observed ? observed.toUpperCase() : null,
      match: observed === code,
      status: res.status,
      transport: res.headers.get("x-relay-transport") || null,
      calledUrl: res.headers.get("x-relay-called-url") || relayPublicUrl(env, code, "/ip-probe"),
    });
  } catch (e) {
    return Response.json({
      error: e.message || "Relay unreachable", country: code,
      calledUrl: e.relayUrl || relayPublicUrl(env, code, "/ip-probe"),
      attempts: e.relayErrors || null,
    }, { status: 502 });
  }
}


// Embedded copy of relay/src/relay.js for dashboard-only bootstrap deploys.
// KEEP IN SYNC with relay/src/relay.js (canonical).
const RELAY_SOURCE = `// cfrouter-relay — chain-outbound forwarding Worker (BPB-style).
//
// One instance per egress country. The main cfrouter Worker calls this
// relay; the relay then reaches the upstream provider THROUGH a chain proxy
// (HTTP CONNECT or SOCKS5) using a raw TCP socket (\`cloudflare:sockets\`),
// exactly like BPB's handleTCPOutBound. The egress IP/country an upstream
// sees is therefore the CHAIN PROXY's, not Cloudflare's colo — placement is
// irrelevant, which is why this works from the dashboard alone where
// placement hints could not be made to stick over bindings/public routes.
//
// Why sockets and not fetch(): a Worker fetch() always leaves from the
// executing colo and cannot be tunnelled. connect() gives a raw TCP socket
// we can hand to a proxy (CONNECT/SOCKS5 handshake), then wrap in TLS and
// speak HTTP over it. That is the whole trick BPB relies on.
//
// Config (env vars on the relay, set in the dashboard under Settings →
// Variables — never in code):
//   RELAY_TOKEN        shared secret with cfrouter (required)
//   CHAIN_PROXY        one chain proxy, format:
//                        http://[user:pass@]host:port
//                        socks5://[user:pass@]host:port
//                        socks5h://[user:pass@]host:port   (remote DNS)
//                        host:port                          (plain HTTP CONNECT)
//                        user:pass@host:port                (SOCKS5)
//                      Multiple proxies: comma-separated; the relay picks
//                      per-request (round-robin). Empty/unset = direct.
//   CHAIN_PROXY_2 …    (optional numbered fallbacks are NOT supported —
//                      use the comma list in CHAIN_PROXY instead)
//
// Protocol (sent by cfrouter's egressFetch — keep both sides in sync):
//   POST /forward  { url, method, headers, body }
//     → relay tunnels via chain (or direct fetch when no chain set) and
//       streams the upstream response back unchanged.
//   GET /health    → { ok, colo, country, chain: "set"|"direct", proxies: n }
//   GET /ip-probe  → asks an IP-echo service THROUGH the chain what egress
//       IP/country it sees. This is the ground truth for rate limits.
//   Every /forward response carries \`x-relay-egress: <chain host or "direct">\`.

import { connect } from "cloudflare:sockets";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      const proxies = parseChainProxies(env.CHAIN_PROXY);
      return json({
        ok: true,
        colo: request.cf?.colo || null,
        country: request.cf?.country || null,
        chain: proxies.length ? "set" : "direct",
        proxies: proxies.length,
      });
    }

    if (url.pathname !== "/forward" && url.pathname !== "/ip-probe") {
      return new Response("cfrouter-relay: POST /forward or GET /ip-probe only", { status: 404 });
    }
    if (url.pathname === "/forward" && request.method !== "POST") {
      return new Response("cfrouter-relay: POST /forward only", { status: 404 });
    }

    const expected = (env.RELAY_TOKEN || "").trim();
    if (!expected) {
      return new Response("Relay token not configured", { status: 503 });
    }
    if (request.headers.get("x-relay-token") !== expected) {
      return new Response("Unauthorized", { status: 401 });
    }

    if (url.pathname === "/ip-probe") {
      // Subscription probe: cfrouter may POST {config} to probe THROUGH a
      // specific subscription config. GET (legacy) probes via env chain.
      let probeConfig = null;
      if (request.method === "POST") {
        try { const b = await request.json(); if (b && b.config) probeConfig = b.config; } catch (e) {}
      }
      return ipProbe(request, env, probeConfig);
    }

    let spec;
    try {
      spec = await request.json();
    } catch (e) {
      return new Response("Invalid JSON body", { status: 400 });
    }
    if (!spec || typeof spec.url !== "string" || !/^https:\\/\\//i.test(spec.url)) {
      return new Response("spec.url must be an https URL", { status: 400 });
    }

    const method = (spec.method || "GET").toUpperCase();
    try {
      const { response, via } = await forwardViaChain(spec, env);
      const headers = stripFraming(new Headers(response.headers));
      headers.set("x-relay-egress", via);
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    } catch (e) {
      return json({ error: { message: \`Relay forward failed: \${e.message || e}\` } }, 502);
    }
  },
};

// ─── Chain proxy parsing ────────────────────────────────────────────────
// Accepts: http://, socks5://, socks5h://, bare host:port (HTTP CONNECT),
// user:pass@host:port (SOCKS5). Comma-separated list = rotation pool.
function parseChainProxies(raw) {
  const out = [];
  for (const part of String(raw || "").split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const parsed = parseChainProxyOne(trimmed);
    if (parsed) out.push(parsed);
  }
  return out;
}

function parseChainProxyOne(raw) {
  let s = raw.trim();
  let type = null;
  const schemeMatch = s.match(/^(socks5h?|https?):\\/\\//i);
  if (schemeMatch) {
    type = schemeMatch[1].toLowerCase();
    s = s.slice(schemeMatch[0].length);
  }
  // Strip path (proxies are host:port endpoints)
  s = s.split("/")[0];
  let username = "", password = "";
  const at = s.lastIndexOf("@");
  if (at >= 0) {
    const creds = s.slice(0, at);
    s = s.slice(at + 1);
    const colon = creds.indexOf(":");
    if (colon >= 0) { username = creds.slice(0, colon); password = creds.slice(colon + 1); }
    else username = creds;
    try { username = decodeURIComponent(username); } catch (e) {}
    try { password = decodeURIComponent(password); } catch (e) {}
  }
  let host, portStr;
  if (s.startsWith("[")) {
    const end = s.indexOf("]");
    host = s.slice(1, end);
    portStr = s[end + 1] === ":" ? s.slice(end + 2) : "";
  } else {
    const colon = s.lastIndexOf(":");
    if (colon < 0) return null;
    host = s.slice(0, colon);
    portStr = s.slice(colon + 1);
  }
  const port = parseInt(portStr, 10);
  if (!host || !Number.isFinite(port) || port <= 0 || port > 65535) return null;
  if (!type) type = "http"; // bare host:port default: HTTP CONNECT
  return {
    type: type.startsWith("socks") ? (type === "socks5h" ? "socks5h" : "socks5") : "http",
    host, port, username, password,
    label: \`\${host}:\${port}\`,
  };
}

let _rr = 0;
function pickProxy(proxies) {
  if (!proxies.length) return null;
  const p = proxies[_rr % proxies.length];
  _rr += 1;
  return p;
}

// ─── Tunnelling ─────────────────────────────────────────────────────────
// forwardViaChain(spec, env) → { response, via }
//  - No chain configured → plain fetch (previous behaviour, kept intact).
//  - Chain configured → TCP socket to the proxy, CONNECT/SOCKS5 handshake,
//    TLS upgrade to the upstream host, then one HTTP/1.1 request over it.
async function forwardViaChain(spec, env) {
  // Subscription config (BPB-style VLESS/VMess over WS, or plain tcp+tls)
  // wins over everything: cfrouter sends the rotated config per request.
  if (spec.config && typeof spec.config === "object" && spec.config.host) {
    return forwardViaConfig(spec, env);
  }
  // Per-request chain (set by cfrouter in chain mode) wins over the
  // relay-wide CHAIN_PROXY env. spec.chain is a comma-separated list.
  const proxies = parseChainProxies(spec.chain || env.CHAIN_PROXY);
  if (!proxies.length) {
    const init = { method: (spec.method || "GET").toUpperCase(), headers: spec.headers || {}, redirect: "follow" };
    if (init.method !== "GET" && init.method !== "HEAD" && spec.body != null) init.body = spec.body;
    const response = await fetch(spec.url, init);
    return { response, via: "direct" };
  }

  const target = new URL(spec.url);
  const host = target.hostname;
  const port = target.port ? parseInt(target.port, 10) : 443;
  const proxy = pickProxy(proxies);

  const socket = await openTunnel(proxy, host, port);
  // TLS over the tunnel. allowHalfOpen keeps streaming responses intact.
  const tls = socket.startTls(host, { expectedSNI: host });
  return { response: await httpOverSocket(tls, spec, target), via: \`chain:\${proxy.label}\` };
}

async function openTunnel(proxy, dstHost, dstPort) {
  const socket = connect({ hostname: proxy.host, port: proxy.port });
  const writer = socket.writable.getWriter();
  const reader = socket.readable.getReader();
  // Leftover bytes: a single proxy reply read can overshoot into bytes that
  // belong to the TLS handshake. Everything read past the handshake marker
  // is buffered here and handed to the TLS layer via a passthrough stream
  // below. startTls() needs a locked-free readable, so we never release
  // mid-flight: we read the handshake through this one reader, then pipe
  // the buffered prefix + remaining socket bytes into a TransformStream and
  // startTls over THAT stream's readable side via a fresh socket-like pair.
  //
  // Simpler equivalent used here: after the handshake we do NOT use
  // startTls on this socket. Instead we keep the plain socket's streams and
  // let the caller wrap bytes — but TLS requires startTls. Cloudflare's
  // Socket.startTls() works on a socket whose streams were locked and
  // released (locks are per-read/write call, readers must be released
  // first). So: finish handshake, release both locks, drain any buffered
  // overshoot is impossible after release — therefore reads below are
  // sized to NEVER overshoot: readExact stops at n bytes by slicing inside
  // the chunk, and any remainder is kept in \`pushback\`.
  let pushback = new Uint8Array(0);
  async function readExact(n) {
    const chunks = [pushback];
    let got = pushback.length;
    pushback = new Uint8Array(0);
    while (got < n) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
    }
    // Total may exceed n if the last chunk overshot: keep the tail.
    let total = 0;
    for (const c of chunks) total += c.length;
    const buf = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { buf.set(c, off); off += c.length; }
    if (total > n) pushback = buf.slice(n);
    return buf.slice(0, n);
  }
  async function readUntil(marker) {
    const enc = new TextEncoder();
    const needle = enc.encode(marker);
    let buf = pushback;
    pushback = new Uint8Array(0);
    while (buf.length < 16384) {
      outer: for (let i = 0; i + needle.length <= buf.length; i++) {
        for (let j = 0; j < needle.length; j++) if (buf[i + j] !== needle[j]) continue outer;
        pushback = buf.slice(i + needle.length);
        return buf.slice(0, i + needle.length);
      }
      const { done, value } = await reader.read();
      if (done) break;
      buf = concatBytes(buf, value);
    }
    return buf;
  }

  try {
    if (proxy.type === "http") {
      let req = \`CONNECT \${dstHost}:\${dstPort} HTTP/1.1\\r\\nHost: \${dstHost}:\${dstPort}\\r\\n\`;
      if (proxy.username) {
        const cred = b64(\`\${proxy.username}:\${proxy.password}\`);
        req += \`Proxy-Authorization: Basic \${cred}\\r\\n\`;
      }
      req += "Proxy-Connection: keep-alive\\r\\n\\r\\n";
      await writer.write(new TextEncoder().encode(req));
      const head = new TextDecoder().decode(await readUntil("\\r\\n\\r\\n"));
      if (!/^HTTP\\/1\\.[01] 200\\b/.test(head)) {
        throw new Error(\`chain CONNECT refused: \${head.split("\\r\\n")[0] || "empty reply"}\`);
      }
    } else {
      // SOCKS5 (RFC 1928). socks5h = remote DNS (we send the hostname).
      const methods = proxy.username ? [0x00, 0x02] : [0x00];
      await writer.write(new Uint8Array([0x05, methods.length, ...methods]));
      const sel = await readExact(2);
      if (sel[0] !== 0x05) throw new Error("chain SOCKS5: bad greeting reply");
      if (sel[1] === 0x02) {
        if (!proxy.username) throw new Error("chain SOCKS5: auth required but no credentials set");
        const u = new TextEncoder().encode(proxy.username);
        const p = new TextEncoder().encode(proxy.password || "");
        const auth = new Uint8Array(3 + u.length + p.length);
        auth[0] = 0x01; auth[1] = u.length; auth.set(u, 2); auth[2 + u.length] = p.length; auth.set(p, 3 + u.length);
        await writer.write(auth);
        const ar = await readExact(2);
        if (ar[1] !== 0x00) throw new Error(\`chain SOCKS5: auth rejected (status \${ar[1]})\`);
      } else if (sel[1] !== 0x00) {
        throw new Error(\`chain SOCKS5: no acceptable method (\${sel[1]})\`);
      }
      const hostBytes = new TextEncoder().encode(dstHost);
      const isIPv6 = dstHost.includes(":");
      const addr = new Uint8Array([0x05, 0x01, 0x00, isIPv6 ? 0x04 : 0x03, ...(isIPv6 ? ipv6Bytes(dstHost) : [hostBytes.length, ...hostBytes]), (dstPort >> 8) & 0xff, dstPort & 0xff]);
      await writer.write(addr);
      const rep = await readExact(4);
      if (rep[1] !== 0x00) throw new Error(\`chain SOCKS5: connect refused (reply \${rep[1]})\`);
      const atyp = rep[3];
      if (atyp === 0x01) await readExact(6);
      else if (atyp === 0x03) { const l = await readExact(1); await readExact(l[0] + 2); }
      else if (atyp === 0x04) await readExact(18);
    }
  } catch (e) {
    try { writer.releaseLock(); } catch (_) {}
    try { reader.releaseLock(); } catch (_) {}
    try { socket.close(); } catch (_) {}
    throw e;
  }
  try { writer.releaseLock(); } catch (_) {}
  try { reader.releaseLock(); } catch (_) {}
  // pushback holds any bytes read past the handshake (rare: a proxy that
  // pipelines). startTls cannot consume them, so if present we must not
  // silently drop them — fail loudly instead of corrupting the TLS stream.
  if (pushback.length) {
    try { socket.close(); } catch (_) {}
    throw new Error("chain tunnel: proxy sent bytes past handshake (unexpected); refusing to corrupt TLS stream");
  }
  return socket;
}

function ipv6Bytes(host) {
  // Minimal IPv6 expansion for literal addresses (proxies rarely need it;
  // hostnames go through the domain form above).
  try {
    const parts = host.split("::");
    const head = parts[0] ? parts[0].split(":") : [];
    const tail = parts[1] ? parts[1].split(":") : [];
    const missing = 8 - head.length - tail.length;
    const groups = [...head, ...Array(Math.max(0, missing)).fill("0"), ...tail];
    const out = new Uint8Array(16);
    groups.slice(0, 8).forEach((g, i) => {
      const v = parseInt(g || "0", 16) || 0;
      out[i * 2] = (v >> 8) & 0xff;
      out[i * 2 + 1] = v & 0xff;
    });
    return out;
  } catch (e) { return new Uint8Array(16); }
}

function b64(s) {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

// One HTTP/1.1 request over an established (TLS) socket; response streamed
// back as a web Response. Content-Length bodies are passed through; chunked
// upstream replies are dechunked by the Response constructor via a
// TransformStream-free approach: we simply pipe the socket and let the
// caller read — but HTTP framing must be parsed. We parse headers, then
// stream the body honouring Content-Length / chunked / close semantics.
async function httpOverSocket(socket, spec, target) {
  const method = (spec.method || "GET").toUpperCase();
  const path = \`\${target.pathname || "/"}\${target.search || ""}\`;
  const headers = new Headers(spec.headers || {});
  // Framing headers describe the relay-visible body, not the wire body.
  headers.delete("host");
  headers.delete("content-length");
  headers.delete("connection");
  const lines = [\`\${method} \${path} HTTP/1.1\`, \`Host: \${target.host}\`];
  headers.forEach((v, k) => lines.push(\`\${k}: \${v}\`));
  let bodyBytes = null;
  if (method !== "GET" && method !== "HEAD" && spec.body != null) {
    bodyBytes = typeof spec.body === "string" ? new TextEncoder().encode(spec.body) : spec.body;
    lines.push(\`Content-Length: \${bodyBytes.length}\`);
  }
  lines.push("Connection: close", "", "");
  const headText = lines.join("\\r\\n");

  const writer = socket.writable.getWriter();
  await writer.write(new TextEncoder().encode(headText));
  if (bodyBytes) await writer.write(bodyBytes);
  writer.releaseLock();

  const reader = socket.readable.getReader();
  // Read headers first.
  const dec = new TextDecoder();
  let buf = "";
  let raw = new Uint8Array(0);
  while (!buf.includes("\\r\\n\\r\\n")) {
    const { done, value } = await reader.read();
    if (done) break;
    raw = concatBytes(raw, value);
    buf = dec.decode(raw, { stream: true });
    if (raw.length > 65536) break;
  }
  const splitAt = buf.indexOf("\\r\\n\\r\\n");
  const head = splitAt >= 0 ? buf.slice(0, splitAt) : buf;
  const statusLine = head.split("\\r\\n")[0] || "";
  const statusMatch = statusLine.match(/^HTTP\\/1\\.[01] (\\d{3})/);
  const status = statusMatch ? parseInt(statusMatch[1], 10) : 502;
  const respHeaders = new Headers();
  for (const line of head.split("\\r\\n").slice(1)) {
    const c = line.indexOf(":");
    if (c > 0) respHeaders.set(line.slice(0, c).trim(), line.slice(c + 1).trim());
  }
  // Leftover bytes after headers belong to the body. Locate the header
  // terminator in the raw bytes (decoded-text offsets break on binary).
  let rest = new Uint8Array(0);
  if (splitAt >= 0) {
    let at = -1;
    for (let i = 0; i + 3 < raw.length; i++) {
      if (raw[i] === 13 && raw[i + 1] === 10 && raw[i + 2] === 13 && raw[i + 3] === 10) { at = i + 4; break; }
    }
    if (at > 0) rest = raw.slice(at);
  }
  const contentLength = parseInt(respHeaders.get("content-length") || "", 10);
  const isChunked = /chunked/i.test(respHeaders.get("transfer-encoding") || "");
  respHeaders.delete("transfer-encoding");
  respHeaders.delete("connection");

  const stream = new ReadableStream({
    async start(controller) {
      let pending = rest;
      const push = (bytes) => { if (bytes && bytes.length) controller.enqueue(bytes); };
      if (isChunked) {
        // Dechunk incrementally.
        let carry = pending;
        const dec2 = new TextDecoder();
        let textBuf = "";
        let need = null; // bytes remaining in current chunk
        let mode = "size";
        const feed = (bytes) => {
          textBuf += dec2.decode(bytes, { stream: true });
          while (true) {
            if (mode === "size") {
              const idx = textBuf.indexOf("\\r\\n");
              if (idx < 0) return;
              const size = parseInt(textBuf.slice(0, idx), 16);
              textBuf = textBuf.slice(idx + 2);
              if (!size) { mode = "trailer"; return; }
              need = size; mode = "data";
            } else if (mode === "data") {
              if (textBuf.length === 0) return;
              const take = Math.min(need, textBuf.length);
              push(new TextEncoder().encode(textBuf.slice(0, take)));
              textBuf = textBuf.slice(take);
              need -= take;
              if (need === 0) { mode = "crlf"; }
            } else if (mode === "crlf") {
              if (textBuf.length < 2) return;
              textBuf = textBuf.slice(2); mode = "size";
            } else return;
          }
        };
        if (carry.length) feed(carry);
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            feed(value);
            if (mode === "trailer") break;
          }
        } catch (e) { /* stream error surfaces as truncated body */ }
      } else if (Number.isFinite(contentLength)) {
        let remaining = contentLength;
        if (pending.length) { const take = pending.slice(0, remaining); push(take); remaining -= take.length; }
        try {
          while (remaining > 0) {
            const { done, value } = await reader.read();
            if (done) break;
            const take = value.slice(0, remaining);
            push(take);
            remaining -= take.length;
          }
        } catch (e) {}
      } else {
        push(pending);
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            push(value);
          }
        } catch (e) {}
      }
      controller.close();
      try { reader.releaseLock(); } catch (_) {}
      try { socket.close(); } catch (_) {}
    },
    cancel() {
      try { socket.close(); } catch (_) {}
    },
  });

  return new Response(stream, { status, headers: respHeaders });
}

function concatBytes(a, b) {
  if (!a.length) return b;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0); out.set(b, a.length);
  return out;
}

// ─── Subscription config forwarding (VLESS/VMess over WS, tcp+tls) ──────
// The relay is itself a Worker, so it can open a client WebSocket to the
// config's host:port+path (BPB configs are vless+ws+tls) and speak the
// proxy protocol inside it — the same role BPB's server plays, reversed.
// For tcp+tls configs we dial the host directly with TLS and write the
// proxy header (VLESS/Trojan) before the HTTP request.
async function forwardViaConfig(spec, env) {
  const cfg = spec.config;
  const target = new URL(spec.url);
  const dstHost = target.hostname;
  const dstPort = target.port ? parseInt(target.port, 10) : 443;
  const via = \`config:\${cfg.proto || "vless"}:\${cfg.host}:\${cfg.port}\`;

  if ((cfg.network || "tcp").toLowerCase() === "ws") {
    return { response: await forwardViaWsConfig(cfg, spec, target), via };
  }
  if ((cfg.network || "tcp").toLowerCase() === "tcp") {
    return { response: await forwardViaTcpConfig(cfg, spec, target), via };
  }
  throw new Error(\`config \${cfg.name || cfg.host} uses unsupported network "\${cfg.network}" (only ws/tcp)\`);
}

function wsConfigUrl(cfg) {
  const host = cfg.wsHost || cfg.host;
  const port = cfg.port || 443;
  const path = cfg.wsPath || "/";
  const scheme = (cfg.security === "tls" || cfg.port === 443) ? "wss" : "ws";
  return \`\${scheme}://\${host}:\${port}\${path.startsWith("/") ? path : "/" + path}\`;
}

async function forwardViaWsConfig(cfg, spec, target) {
  const wsUrl = wsConfigUrl(cfg);
  const ws = new WebSocket(wsUrl);
  ws.binaryType = "arraybuffer";
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(\`config WS connect timeout: \${wsUrl}\`)), 15000);
    ws.addEventListener("open", () => { clearTimeout(t); resolve(); }, { once: true });
    ws.addEventListener("error", (e) => { clearTimeout(t); reject(new Error(\`config WS connect failed: \${wsUrl}\`)); }, { once: true });
  });

  const dstHost = target.hostname;
  const dstPort = target.port ? parseInt(target.port, 10) : 443;
  const payload = await buildProxyPayload(cfg, dstHost, dstPort, spec, target);
  const chunks = [];
  let resolveDone, rejectDone;
  const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });
  ws.addEventListener("message", (ev) => {
    const data = ev.data;
    if (data instanceof ArrayBuffer) chunks.push(new Uint8Array(data));
    else if (ArrayBuffer.isView(data)) chunks.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    else chunks.push(new TextEncoder().encode(String(data)));
  });
  ws.addEventListener("close", () => resolveDone(), { once: true });
  ws.addEventListener("error", (e) => rejectDone(new Error("config WS error during transfer")), { once: true });

  ws.send(payload);
  // HTTP request/response framing is handled inside buildProxyPayload's
  // stream: the proxy returns raw HTTP bytes; we collect then parse.
  // Timeout guard so a hung proxy cannot pin the worker.
  const collected = await Promise.race([
    collectWs(chunks, ws, done),
    new Promise((_, rej) => setTimeout(() => rej(new Error("config WS transfer timeout (60s)")), 60000)),
  ]);
  try { ws.close(); } catch (_) {}
  return responseFromHttpBytes(collected);
}

async function collectWs(chunks, ws, done) {
  // Wait until the HTTP message is complete (we requested Connection: close
  // semantics by framing in buildProxyPayload), then close.
  const start = Date.now();
  while (Date.now() - start < 55000) {
    const total = chunks.reduce((a, c) => a + c.length, 0);
    if (total > 0 && httpMessageComplete(concatChunks(chunks))) break;
    await new Promise(r => setTimeout(r, 50));
    if (ws.readyState === 3) break;
  }
  return concatChunks(chunks);
}

function concatChunks(chunks) {
  const total = chunks.reduce((a, c) => a + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

function httpMessageComplete(bytes) {
  const text = new TextDecoder().decode(bytes.slice(0, Math.min(bytes.length, 65536)));
  const headEnd = text.indexOf("\\r\\n\\r\\n");
  if (headEnd < 0) return false;
  const head = text.slice(0, headEnd);
  const cl = head.match(/content-length:\\s*(\\d+)/i);
  if (cl) {
    const bodyStart = headEnd + 4;
    return bytes.length - byteOffsetOf(text, bodyStart) >= parseInt(cl[1], 10);
  }
  if (/transfer-encoding:\\s*chunked/i.test(head)) return /\\r\\n0\\r\\n\\r\\n$/.test(text.slice(-16));
  return false; // close-delimited: rely on WS close / timeout
}
function byteOffsetOf(text, charIdx) { return new TextEncoder().encode(text.slice(0, charIdx)).length; }

// Build: [proxy header][HTTP request]. The proxy strips its header and
// forwards the HTTP bytes to dstHost:dstPort as a plain TCP stream.
async function buildProxyPayload(cfg, dstHost, dstPort, spec, target) {
  const http = buildHttpRequest(spec, target);
  const header = buildProxyHeader(cfg, dstHost, dstPort);
  return concatChunks([header, http]);
}

function buildProxyHeader(cfg, dstHost, dstPort) {
  const proto = (cfg.proto || "vless").toLowerCase();
  if (proto === "trojan") {
    // Trojan: sha256(password) + CRLF + cmd(1=CONNECT) + addr + CRLF
    // (computed async by caller? keep sync-light: use hex sha256 via Subtle
    // is async — handled by trojanHeaderHex precomputed in buildProxyPayload
    // is complex; instead emit VLESS-style only and let trojan fall through
    // to tcp path. Troyan-over-WS uses the same header shape as VLESS in
    // many panels; to stay correct we require the tcp+tls trojan path.)
    throw new Error("trojan over ws needs the tcp+tls path — pick a vless ws config or a trojan tcp config");
  }
  if (proto === "vmess") {
    throw new Error("vmess needs its own AEAD handshake — not tunnelled by this relay (listed for visibility only)");
  }
  // VLESS: version(0) + uuid(16) + optlen(0) + cmd(1=TCP) + port(BE16) + atyp + addr
  const uuidBytes = uuidToBytes(cfg.uuid || "");
  const atyp = dstHost.includes(":") ? 0x03 : (/^\\d+\\.\\d+\\.\\d+\\.\\d+$/.test(dstHost) ? 0x01 : 0x02);
  let addrPart;
  if (atyp === 0x01) addrPart = new Uint8Array(dstHost.split(".").map(x => parseInt(x, 10) || 0));
  else if (atyp === 0x03) addrPart = ipv6Bytes(dstHost);
  else { const b = new TextEncoder().encode(dstHost); addrPart = new Uint8Array([b.length, ...b]); }
  const head = new Uint8Array(1 + 16 + 1 + 1 + 2 + 1 + addrPart.length);
  let o = 0;
  head[o++] = 0x00; // version
  head.set(uuidBytes, o); o += 16;
  head[o++] = 0x00; // opt length
  head[o++] = 0x01; // command TCP
  head[o++] = (dstPort >> 8) & 0xff; head[o++] = dstPort & 0xff;
  head[o++] = atyp;
  head.set(addrPart, o);
  return head;
}

function uuidToBytes(uuid) {
  const hex = String(uuid || "").replace(/-/g, "").toLowerCase();
  const out = new Uint8Array(16);
  if (!/^[0-9a-f]{32}$/.test(hex)) return out;
  for (let i = 0; i < 16; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

// Plain tcp+tls config: dial host directly, TLS with SNI=dst, write
// [proxy header][HTTP]. Trojan supported here (header per spec).
async function forwardViaTcpConfig(cfg, spec, target) {
  const dstHost = target.hostname;
  const dstPort = target.port ? parseInt(target.port, 10) : 443;
  const socket = connect({ hostname: cfg.host, port: cfg.port || 443 });
  const tls = socket.startTls(cfg.host, { expectedSNI: cfg.host });
  let header;
  if ((cfg.proto || "").toLowerCase() === "trojan") {
    const hash = await sha256Hex(cfg.uuid || "");
    const enc = new TextEncoder();
    const addr = \`\${dstHost}:\${dstPort}\`;
    header = concatChunks([enc.encode(hash + "\\r\\n\\x01"), enc.encode(addr), enc.encode("\\r\\n")]);
  } else if ((cfg.proto || "").toLowerCase() === "vless") {
    header = buildProxyHeader(cfg, dstHost, dstPort);
  } else {
    throw new Error(\`config proto "\${cfg.proto}" is not tunnelled over tcp (only vless/trojan)\`);
  }
  const writer = tls.writable.getWriter();
  await writer.write(header);
  await writer.write(buildHttpRequest(spec, target));
  writer.releaseLock();
  return readHttpResponse(tls);
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}

function buildHttpRequest(spec, target) {
  const method = (spec.method || "GET").toUpperCase();
  const path = \`\${target.pathname || "/"}\${target.search || ""}\`;
  const headers = new Headers(spec.headers || {});
  headers.delete("host");
  headers.delete("content-length");
  headers.delete("connection");
  const lines = [\`\${method} \${path} HTTP/1.1\`, \`Host: \${target.host}\`];
  headers.forEach((v, k) => lines.push(\`\${k}: \${v}\`));
  let bodyBytes = null;
  if (method !== "GET" && method !== "HEAD" && spec.body != null) {
    bodyBytes = typeof spec.body === "string" ? new TextEncoder().encode(spec.body) : spec.body;
    lines.push(\`Content-Length: \${bodyBytes.length}\`);
  }
  lines.push("Connection: close", "", "");
  const parts = [new TextEncoder().encode(lines.join("\\r\\n"))];
  if (bodyBytes) parts.push(bodyBytes);
  return concatChunks(parts);
}

// Read a full HTTP response from a TLS socket (for tcp configs). Reuses the
// same framing rules as httpOverSocket but collects instead of streaming.
async function readHttpResponse(socket) {
  const reader = socket.readable.getReader();
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      if (httpMessageComplete(concatChunks(chunks))) break;
    }
  } catch (e) {}
  try { reader.releaseLock(); } catch (_) {}
  try { socket.close(); } catch (_) {}
  return responseFromHttpBytes(concatChunks(chunks));
}

function responseFromHttpBytes(bytes) {
  const text = new TextDecoder().decode(bytes.slice(0, Math.min(bytes.length, 65536)));
  const headEnd = text.indexOf("\\r\\n\\r\\n");
  if (headEnd < 0) throw new Error("config tunnel: no HTTP response from upstream");
  const head = text.slice(0, headEnd);
  const statusMatch = head.split("\\r\\n")[0].match(/^HTTP\\/1\\.[01] (\\d{3})/);
  const status = statusMatch ? parseInt(statusMatch[1], 10) : 502;
  const headers = new Headers();
  for (const line of head.split("\\r\\n").slice(1)) {
    const c = line.indexOf(":");
    if (c > 0) headers.set(line.slice(0, c).trim(), line.slice(c + 1).trim());
  }
  // Body offset in BYTES:
  let bodyAt = -1;
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) { bodyAt = i + 4; break; }
  }
  let body = bodyAt >= 0 ? bytes.slice(bodyAt) : new Uint8Array(0);
  if (/chunked/i.test(headers.get("transfer-encoding") || "")) {
    body = dechunk(body);
    headers.delete("transfer-encoding");
  }
  headers.delete("connection");
  headers.delete("content-length");
  return new Response(body, { status, headers });
}

function dechunk(bytes) {
  const dec = new TextDecoder();
  let text = dec.decode(bytes);
  const out = [];
  while (true) {
    const idx = text.indexOf("\\r\\n");
    if (idx < 0) break;
    const size = parseInt(text.slice(0, idx), 16);
    if (!size || Number.isNaN(size)) break;
    text = text.slice(idx + 2);
    out.push(new TextEncoder().encode(text.slice(0, size)));
    text = text.slice(size + 2);
  }
  return concatChunks(out);
}

function stripFraming(headers) {
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.delete("transfer-encoding");
  headers.delete("connection");
  return headers;
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// ─── IP probe (through the chain, like /forward) ────────────────────────
// Asks a public IP-echo service what it sees. When a chain is configured
// the echo is reached THROUGH the chain, so this reports exactly the
// egress identity upstreams attribute to relayed calls.
async function ipProbe(request, env, probeConfig) {
  const self = {
    colo: request.cf?.colo || null,
    country: request.cf?.country || null,
  };
  const proxies = parseChainProxies(env.CHAIN_PROXY);
  const attempts = [
    {
      name: "ipwho.is",
      url: "https://ipwho.is/",
      parse: d => ({
        ip: d.ip || null,
        country: d.country_code || null,
        country_name: d.country || null,
        region: d.region || null,
        city: d.city || null,
        asn: d.connection?.asn ? \`AS\${d.connection.asn}\` : null,
        isp: d.connection?.org || d.connection?.isp || null,
      }),
      ok: d => d && d.success !== false && !!d.ip,
    },
    {
      name: "api.country.is",
      url: "https://api.country.is/",
      parse: d => ({ ip: d.ip || null, country: d.country || null }),
      ok: d => d && !!d.ip,
    },
  ];

  const errors = [];
  for (const a of attempts) {
    try {
      const spec = { url: a.url, method: "GET", headers: { "User-Agent": "cfrouter-relay/ip-probe" }, body: null, config: probeConfig || undefined };
      const { response, via } = await forwardViaChain(spec, env);
      if (!response.ok) { errors.push(\`\${a.name}: HTTP \${response.status} via \${via}\`); continue; }
      const d = await response.json();
      if (!a.ok(d)) { errors.push(\`\${a.name}: unexpected payload via \${via}\`); continue; }
      return json({ ok: true, source: a.name, via, egress: a.parse(d), relay: self });
    } catch (e) {
      errors.push(\`\${a.name}: \${e.message || e}\`);
    }
  }

  try {
    const spec = { url: "https://icanhazip.com/", method: "GET", headers: { "User-Agent": "cfrouter-relay/ip-probe" }, body: null, config: probeConfig || undefined };
    const { response, via } = await forwardViaChain(spec, env);
    if (response.ok) {
      const ip = (await response.text()).trim();
      if (ip) return json({ ok: true, source: "icanhazip.com", via, egress: { ip }, relay: self, note: "geo unavailable from this source" });
      errors.push("icanhazip.com: empty body");
    } else {
      errors.push(\`icanhazip.com: HTTP \${response.status}\`);
    }
  } catch (e) {
    errors.push(\`icanhazip.com: \${e.message || e}\`);
  }

  return json({ ok: false, relay: self, chain: proxies.length ? proxies.map(p => p.label).join(",") : "direct", errors }, 502);
}
`;

async function handleSetTokenSelection(request, env) {
  const body = await request.text();
  const params = new URLSearchParams(body);
  const providerId = params.get("provider_id");
  const tokenSelection = params.get("token_selection");

  if (!providerId || !tokenSelection) return new Response("Missing fields", { status: 400 });

  const validStrategies = ['round-robin', 'random', 'least-used', 'sequential'];
  if (!validStrategies.includes(tokenSelection)) return new Response("Invalid strategy", { status: 400 });

  await env.DB.prepare("UPDATE custom_providers SET token_selection = ? WHERE id = ?")
    .bind(tokenSelection, parseInt(providerId)).run();
  invalidateCatalogCache();

  return new Response(null, { status: 302, headers: { "Location": `/admin/providers/${providerId}?saved=1` } });
}

async function handleToggleCustomProvider(request, env) {
  const body = await request.text();
  const params = new URLSearchParams(body);
  const id = params.get("id");
  if (!id) return new Response("Missing ID", { status: 400 });

  await env.DB.prepare("UPDATE custom_providers SET enabled = CASE WHEN enabled = 1 THEN 0 ELSE 1 END WHERE id = ?")
    .bind(parseInt(id)).run();
  invalidateCatalogCache();
  return new Response(null, { status: 302, headers: { "Location": "/admin/providers" } });
}

async function handleFetchModels(request, env) {
  const body = await request.text();
  const params = new URLSearchParams(body);
  const providerUrl = params.get("url")?.trim();
  const providerType = params.get("type") || "custom";
  const providerId = params.get("id");

  if (!providerUrl) return new Response("Missing URL", { status: 400 });

  try {
    // A stored provider's own base_url wins over the one the form posted: it is
    // what the request will really go to, and it is where a per-token credential
    // (Cloudflare's account id) has already been substituted.
    let baseUrl = providerUrl;
    let target = null;
    if (providerType === "custom" && providerId) {
      try {
        const { results } = await env.DB.prepare(
          "SELECT id, name, base_url, tokens, token_selection, credential_fields, auth_style FROM custom_providers WHERE id = ?"
        ).bind(parseInt(providerId)).all();
        if (results && results[0]) {
          target = await selectProviderTarget(results[0], env, { type: "custom" });
          if (target) baseUrl = target.url;
        }
      } catch (e) { /* continue with the posted URL */ }
    }

    if (target?.missingFields.length) {
      return new Response(JSON.stringify({ error: credentialProblem(target) }), {
        status: 400, headers: { "Content-Type": "application/json" }
      });
    }

    let modelsUrl = baseUrl.replace(/\/$/, "");
    if (!modelsUrl.endsWith("/v1/models")) {
      modelsUrl = modelsUrl.replace(/\/v1\/?$/, "") + "/v1/models";
    }
    if (target) modelsUrl = appendCredentialQuery(modelsUrl, target);

    const headers = new Headers({ "Content-Type": "application/json" });
    if (target) applyCredentialHeaders(headers, target);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);

    const resp = await fetch(modelsUrl, {
      headers,
      signal: controller.signal
    });
    clearTimeout(timeoutId);

    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      return new Response(JSON.stringify({ error: `HTTP ${resp.status}: ${errText.substring(0, 200)}` }), {
        status: 502,
        headers: { "Content-Type": "application/json" }
      });
    }

    const data = await resp.json();
    let models = [];
    if (data.data && Array.isArray(data.data)) {
      models = data.data.map(m => m.id || m.name || JSON.stringify(m));
    } else if (Array.isArray(data)) {
      models = data.map(m => m.id || m.name || (typeof m === "string" ? m : JSON.stringify(m)));
    } else if (data.models && Array.isArray(data.models)) {
      models = data.models.map(m => typeof m === "string" ? m : (m.id || m.name || ""));
    }

    // Store models for the provider
    if (providerType === "custom" && providerId) {
      await env.DB.prepare("UPDATE custom_providers SET fetched_models = ? WHERE id = ?")
        .bind(JSON.stringify(models), parseInt(providerId)).run();
      invalidateCatalogCache();
    }

    return new Response(JSON.stringify({ models, url: providerUrl }), {
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }
    });
  } catch (e) {
    const errMsg = e.name === "AbortError" ? "Connection timed out" : e.message;
    return new Response(JSON.stringify({ error: errMsg }), {
      status: 502,
      headers: { "Content-Type": "application/json" }
    });
  }
}

// ─── Model Visibility (per-model enable/disable) ─────────────────────────
// Disabled models are hidden from the public /models listing only.
// Routing is intentionally unaffected so existing callers keep working.

function modelIdsOf(fetchedModelsRaw) {
  try {
    const parsed = JSON.parse(fetchedModelsRaw || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(m => (typeof m === "string" ? m : m?.id))
      .filter(id => typeof id === "string" && id.length > 0);
  } catch { return []; }
}

// ─── Model metadata (context window + capabilities) ───────────────────────
// fetched_models entries may carry context_window and a capabilities map.
// These are normally reported by the upstream, but the admin can override
// them per model from the provider card and the Models page. Overrides are
// stored in the same fetched_models entries (no extra column): the merge in
// mergeFetchedModels() keeps a manual value whenever the upstream refresh
// would otherwise lose it, so a Fetch Models never wipes an edit. The
// capability checklist is fixed — anything outside it is dropped on save.
const MODEL_CAPABILITIES = [
  { key: "text",      label: "Text",      icon: "📝" },
  { key: "image",     label: "Image",     icon: "🖼️" },
  { key: "video",     label: "Video",     icon: "🎥" },
  { key: "audio",     label: "Audio",     icon: "🎵" },
  { key: "pdf",       label: "PDF",       icon: "📄" },
  { key: "reasoning", label: "Reasoning", icon: "🧠" },
  { key: "tools",     label: "Tools",     icon: "🛠️" },
];
const MODEL_CAPABILITY_KEYS = new Set(MODEL_CAPABILITIES.map(c => c.key));

// Keep only checklist keys with truthy values, in checklist order — the
// stored map stays small and badge rendering stays deterministic.
function normalizeModelCapabilities(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const cap of MODEL_CAPABILITIES) {
    if (raw[cap.key]) out[cap.key] = true;
  }
  return out;
}

function normalizeContextWindow(value) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 10000000) : null;
}

// Merge a fresh upstream model list with the cached one: a manual edit is
// identified by id and wins over whatever the refresh reported, so Fetch
// Models (add-provider, /v1/models live refresh) can never erase it. Legacy
// string entries have nothing to preserve and are simply replaced.
function mergeFetchedModels(fresh, cachedRaw) {
  let cached = [];
  try { cached = JSON.parse(cachedRaw || "[]"); } catch { cached = []; }
  if (!Array.isArray(cached)) cached = [];
  const manualById = new Map();
  for (const m of cached) {
    if (m && typeof m === "object" && m.id && m.manual === true) manualById.set(m.id, m);
  }
  if (manualById.size === 0) return fresh;
  return (fresh || []).map(m => {
    const manual = m && typeof m === "object" ? manualById.get(m.id) : null;
    if (!manual) return m;
    return {
      ...m,
      name: manual.name || m.name || m.id,
      context_window: manual.context_window ?? m.context_window ?? null,
      capabilities: { ...normalizeModelCapabilities(m.capabilities), ...normalizeModelCapabilities(manual.capabilities) },
      manual: true,
    };
  });
}

async function handleModelEdit(request, env) {
  const body = await request.json().catch(() => ({}));
  const providerId = parseInt(body.provider_id);
  const modelId = typeof body.model_id === "string" ? body.model_id.trim() : "";
  const contextWindow = normalizeContextWindow(body.context_window);
  const capabilities = normalizeModelCapabilities(body.capabilities);

  if (!providerId || !modelId) {
    return aliasJson({ ok: false, error: "Missing provider_id or model_id" }, 400);
  }
  if (body.context_window !== undefined && body.context_window !== null && body.context_window !== ""
      && contextWindow === null) {
    return aliasJson({ ok: false, error: "Context window must be a positive number of tokens (or empty)" }, 400);
  }

  const row = await env.DB.prepare("SELECT fetched_models FROM custom_providers WHERE id = ?")
    .bind(providerId).first();
  if (!row) return aliasJson({ ok: false, error: "Provider not found" }, 404);

  let models;
  try { models = JSON.parse(row.fetched_models || "[]"); } catch { models = []; }
  if (!Array.isArray(models)) models = [];

  const idx = models.findIndex(m => (typeof m === "string" ? m : m?.id) === modelId);
  if (idx === -1) return aliasJson({ ok: false, error: "Model not found for this provider — fetch its models first" }, 404);

  // String entries (legacy bare ids) become full objects; every other field
  // (name, created, upstream extras) is preserved untouched.
  const current = typeof models[idx] === "string"
    ? { id: models[idx], name: models[idx], context_window: null, capabilities: {}, created: null }
    : { ...models[idx] };
  current.context_window = contextWindow;
  current.capabilities = capabilities;
  // Flagged so Fetch Models merges keep this edit instead of overwriting it.
  current.manual = true;
  models[idx] = current;

  await env.DB.prepare("UPDATE custom_providers SET fetched_models = ? WHERE id = ?")
    .bind(JSON.stringify(models), providerId).run();
  invalidateCatalogCache();

  return aliasJson({ ok: true, model_id: modelId, context_window: contextWindow, capabilities });
}

async function handleModelToggle(request, env) {
  const body = await request.json().catch(() => ({}));
  const providerId = parseInt(body.provider_id);
  const modelId = typeof body.model_id === "string" ? body.model_id : "";
  const enabled = body.enabled !== false;

  if (!providerId || !modelId) {
    return new Response(JSON.stringify({ ok: false, error: "Missing provider_id or model_id" }), {
      status: 400, headers: { "Content-Type": "application/json" }
    });
  }

  const row = await env.DB.prepare("SELECT disabled_models FROM custom_providers WHERE id = ?")
    .bind(providerId).first();
  if (!row) {
    return new Response(JSON.stringify({ ok: false, error: "Provider not found" }), {
      status: 404, headers: { "Content-Type": "application/json" }
    });
  }

  let disabled;
  try { disabled = new Set(JSON.parse(row.disabled_models || "[]")); } catch { disabled = new Set(); }
  if (enabled) disabled.delete(modelId); else disabled.add(modelId);

  await env.DB.prepare("UPDATE custom_providers SET disabled_models = ? WHERE id = ?")
    .bind(JSON.stringify([...disabled]), providerId).run();
  invalidateCatalogCache();

  return new Response(JSON.stringify({ ok: true, disabled: disabled.has(modelId) }), {
    headers: { "Content-Type": "application/json" }
  });
}

async function handleModelBulk(request, env) {
  const body = await request.json().catch(() => ({}));
  const enabled = body.enabled !== false;
  const hasProvider = body.provider_id !== null && body.provider_id !== undefined && body.provider_id !== "";
  const providerId = hasProvider ? parseInt(body.provider_id) : null;
  const explicitIds = Array.isArray(body.model_ids) && body.model_ids.length > 0
    ? new Set(body.model_ids.filter(id => typeof id === "string" && id.length > 0))
    : null;

  if (hasProvider && !providerId) {
    return new Response(JSON.stringify({ ok: false, error: "Invalid provider_id" }), {
      status: 400, headers: { "Content-Type": "application/json" }
    });
  }

  const query = providerId
    ? env.DB.prepare("SELECT id, fetched_models, disabled_models FROM custom_providers WHERE id = ?").bind(providerId)
    : env.DB.prepare("SELECT id, fetched_models, disabled_models FROM custom_providers WHERE enabled = 1");
  const { results } = await query.all();

  let changed = 0;
  const updates = [];
  for (const p of (results || [])) {
    let disabled;
    try { disabled = new Set(JSON.parse(p.disabled_models || "[]")); } catch { disabled = new Set(); }
    // No explicit list → act on every model this provider currently reports
    const targets = explicitIds || new Set(modelIdsOf(p.fetched_models));

    let touched = 0;
    for (const id of targets) {
      if (enabled) {
        if (disabled.delete(id)) touched++;
      } else if (!disabled.has(id)) {
        disabled.add(id); touched++;
      }
    }
    if (touched === 0) continue;
    changed += touched;
    updates.push(
      env.DB.prepare("UPDATE custom_providers SET disabled_models = ? WHERE id = ?")
        .bind(JSON.stringify([...disabled]), p.id)
    );
  }

  if (updates.length > 0) {
    await env.DB.batch(updates);
    invalidateCatalogCache();
  }

  return new Response(JSON.stringify({ ok: true, changed, providers: updates.length }), {
    headers: { "Content-Type": "application/json" }
  });
}

// ─── Global Model Aliases (panel-wide, not per-provider) ──────────────────
// One row per alias: public alias name → real upstream model id, with its own
// enabled switch. Both names resolve to the same model while the alias is on;
// turning it off stops only the alias — the real name keeps working.
//
// Two independent switches per public name:
//   - routing  (model_aliases.enabled; real ids use provider membership)
//   - listing  (model_aliases.listed for aliases; custom_providers
//               .disabled_models for real ids)
// Each name (real id, each alias) gets its own row on the Models page and
// its own toggle, so hiding one never hides the other.
const ALIAS_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

function aliasJson(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status, headers: { "Content-Type": "application/json" }
  });
}

async function handleAliasCreate(request, env) {
  const body = await request.json().catch(() => ({}));
  const alias = typeof body.alias === "string" ? body.alias.trim() : "";
  const model = typeof body.model === "string" ? body.model.trim() : "";

  if (!alias || !model) return aliasJson({ ok: false, error: "Both alias and model name are required" }, 400);
  if (!ALIAS_NAME_RE.test(alias)) {
    return aliasJson({ ok: false, error: "Alias may only contain letters, numbers, dots, underscores and hyphens" }, 400);
  }
  if (/\s/.test(model)) {
    return aliasJson({ ok: false, error: "Model name must not contain spaces" }, 400);
  }
  if (alias === model) {
    return aliasJson({ ok: false, error: "Alias is the same as the model name" }, 400);
  }

  const existing = await env.DB.prepare("SELECT id, model FROM model_aliases WHERE alias = ?")
    .bind(alias).first();
  if (existing) {
    const note = existing.model !== model ? ` (currently points to ${existing.model})` : "";
    return aliasJson({ ok: false, error: `Alias "${alias}" already exists${note}` }, 409);
  }

  const priceInput = normalizePrice(body.price_input);
  const priceCached = normalizePrice(body.price_cached_input ?? body.price_cache_input);
  const priceOutput = normalizePrice(body.price_output);

  let result;
  try {
    result = await env.DB.prepare(
      "INSERT INTO model_aliases (alias, model, enabled, listed, price_input, price_cached_input, price_output) VALUES (?, ?, 1, 1, ?, ?, ?)"
    ).bind(alias, model, priceInput, priceCached, priceOutput).run();
  } catch (e) {
    // Pre-migration DB without the newer columns: insert what it knows.
    for (const col of ["listed INTEGER DEFAULT 1", "price_input REAL DEFAULT 0", "price_cached_input REAL DEFAULT 0", "price_output REAL DEFAULT 0"]) {
      try { await env.DB.prepare(`ALTER TABLE model_aliases ADD COLUMN ${col}`).run(); } catch (e2) {}
    }
    try {
      result = await env.DB.prepare(
        "INSERT INTO model_aliases (alias, model, enabled, listed, price_input, price_cached_input, price_output) VALUES (?, ?, 1, 1, ?, ?, ?)"
      ).bind(alias, model, priceInput, priceCached, priceOutput).run();
    } catch (e2) {
      result = await env.DB.prepare(
        "INSERT INTO model_aliases (alias, model, enabled) VALUES (?, ?, 1)"
      ).bind(alias, model).run();
    }
  }

  invalidateCatalogCache();
  return aliasJson({ ok: true, id: result.meta?.last_row_id, alias, model, enabled: true, listed: true, price_input: priceInput, price_cached_input: priceCached, price_output: priceOutput });
}

async function handleAliasToggle(request, env) {
  const body = await request.json().catch(() => ({}));
  const id = parseInt(body.id);
  if (!id) return aliasJson({ ok: false, error: "Missing alias id" }, 400);

  const row = await env.DB.prepare("SELECT id, enabled FROM model_aliases WHERE id = ?")
    .bind(id).first();
  if (!row) return aliasJson({ ok: false, error: "Alias not found" }, 404);

  const enabled = body.enabled === undefined ? (row.enabled === 1 ? 0 : 1) : (body.enabled ? 1 : 0);
  await env.DB.prepare("UPDATE model_aliases SET enabled = ? WHERE id = ?")
    .bind(enabled, id).run();
  invalidateCatalogCache();

  return aliasJson({ ok: true, id, enabled: enabled === 1 });
}

// Models-page toggle for one alias public name: listed on/off in /models.
// Independent of routing (enabled) and of the real id's listing switch.
async function handleModelAliasListed(request, env) {
  const body = await request.json().catch(() => ({}));
  const alias = typeof body.alias === "string" ? body.alias.trim() : "";
  const listed = body.listed !== false;
  if (!alias) {
    return aliasJson({ ok: false, error: "Missing alias" }, 400);
  }
  let row = null;
  try {
    row = await env.DB.prepare("SELECT id, listed FROM model_aliases WHERE alias = ?")
      .bind(alias).first();
  } catch (e) {
    row = await env.DB.prepare("SELECT id FROM model_aliases WHERE alias = ?")
      .bind(alias).first();
  }
  if (!row) return aliasJson({ ok: false, error: "Alias not found" }, 404);
  try {
    await env.DB.prepare("UPDATE model_aliases SET listed = ? WHERE id = ?")
      .bind(listed ? 1 : 0, row.id).run();
  } catch (e) {
    // No `listed` column on this isolate yet — add it, then set the value.
    try { await env.DB.prepare("ALTER TABLE model_aliases ADD COLUMN listed INTEGER DEFAULT 1").run(); } catch (e2) {}
    await env.DB.prepare("UPDATE model_aliases SET listed = ? WHERE id = ?")
      .bind(listed ? 1 : 0, row.id).run();
  }
  invalidateCatalogCache();
  return aliasJson({ ok: true, alias, listed });
}

// ─── Per-alias pricing (USD per 1M tokens) ───────────────────────────────
// The admin prices each alias by hand on the Aliases page: input (uncached),
// cached input and output. Analytics multiplies stored token buckets by
// these rates — uncached input = prompt_tokens − cached_tokens, cached
// input = cached_tokens, output = completion_tokens. A rate of 0 means
// "not priced": that bucket contributes $0 and is flagged unpriced in
// Analytics so a missing price never looks like a measured zero.
const MAX_PRICE_PER_1M = 100000;

function normalizePrice(value) {
  const n = parseFloat(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(n, MAX_PRICE_PER_1M);
}

function formatPriceInput(value) {
  const n = Number(value) || 0;
  return n === 0 ? "" : String(n);
}

// Alias pricing row -> normalized {input, cached, output} ($/1M), or null
// when the alias carries no price at all (0 = unpriced, omit from maps).
function aliasPricing(row) {
  const input = Number(row?.price_input) || 0;
  const cached = Number(row?.price_cached_input) || 0;
  const output = Number(row?.price_output) || 0;
  if (!input && !cached && !output) return null;
  return { input, cached, output };
}

// Prices are stored and reported everywhere as USD per 1M tokens.
// /v1/models uses the same unit inside the standard `pricing` object
// (strings, so clients never lose precision): $2.50/1M stays "2.5".
// Unpriced aliases get no pricing block at all.
function per1MString(per1M) {
  const n = Number(per1M) || 0;
  if (!Number.isFinite(n) || n <= 0) return "0";
  let s = String(n);
  if (/e/i.test(s)) {
    s = n.toFixed(12).replace(/0+$/, "").replace(/\.$/, "");
  }
  return s;
}

function pricingFields(prices) {
  if (!prices) return {};
  return {
    pricing: {
      prompt: per1MString(prices.input),
      completion: per1MString(prices.output),
      input_cache_read: per1MString(prices.cached),
    },
  };
}

function fmtUsd(n) {
  const v = Number(n) || 0;
  if (!Number.isFinite(v)) return "$0";
  if (v === 0) return "$0";
  if (v < 0.01) return "$" + v.toFixed(4);
  if (v < 1) return "$" + v.toFixed(2);
  return "$" + v.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

async function handleAliasPrice(request, env) {
  const body = await request.json().catch(() => ({}));
  const id = parseInt(body.id);
  if (!id) return aliasJson({ ok: false, error: "Missing alias id" }, 400);

  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  if (!has("price_input") && !has("price_cached_input") && !has("price_output")) {
    return aliasJson({ ok: false, error: "No prices supplied" }, 400);
  }
  const priceInput = normalizePrice(body.price_input);
  const priceCached = normalizePrice(body.price_cached_input ?? body.price_cache_input);
  const priceOutput = normalizePrice(body.price_output);

  const row = await env.DB.prepare("SELECT id FROM model_aliases WHERE id = ?")
    .bind(id).first();
  if (!row) return aliasJson({ ok: false, error: "Alias not found" }, 404);

  try {
    await env.DB.prepare(
      "UPDATE model_aliases SET price_input = ?, price_cached_input = ?, price_output = ? WHERE id = ?"
    ).bind(priceInput, priceCached, priceOutput, id).run();
  } catch (e) {
    // Pre-migration DB without the price columns: add them, then retry.
    for (const col of ["price_input", "price_cached_input", "price_output"]) {
      try { await env.DB.prepare(`ALTER TABLE model_aliases ADD COLUMN ${col} REAL DEFAULT 0`).run(); } catch (e2) {}
    }
    await env.DB.prepare(
      "UPDATE model_aliases SET price_input = ?, price_cached_input = ?, price_output = ? WHERE id = ?"
    ).bind(priceInput, priceCached, priceOutput, id).run();
  }
  invalidateCatalogCache();

  return aliasJson({ ok: true, id, price_input: priceInput, price_cached_input: priceCached, price_output: priceOutput });
}

async function handleAliasDelete(request, env) {
  const body = await request.json().catch(() => ({}));
  const id = parseInt(body.id);
  if (!id) return aliasJson({ ok: false, error: "Missing alias id" }, 400);

  const row = await env.DB.prepare("SELECT id FROM model_aliases WHERE id = ?")
    .bind(id).first();
  if (!row) return aliasJson({ ok: false, error: "Alias not found" }, 404);

  await env.DB.prepare("DELETE FROM model_aliases WHERE id = ?").bind(id).run();
  invalidateCatalogCache();
  return aliasJson({ ok: true, id });
}

async function handleTestModel(request, env) {
  const body = await request.text();
  const params = new URLSearchParams(body);
  const providerId = parseInt(params.get("provider_id"));
  const modelId = params.get("model_id")?.trim();
  const testPrompt = params.get("prompt")?.trim() || "Say hi in one word.";

  if (!providerId || !modelId) {
    return new Response(JSON.stringify({ ok: false, error: "Missing provider_id or model_id" }), {
      status: 400, headers: { "Content-Type": "application/json" }
    });
  }

  try {
    const { results } = await env.DB.prepare(
      "SELECT id, name, base_url, tokens, token_selection, credential_fields, auth_style FROM custom_providers WHERE id = ?"
    ).bind(providerId).all();
    if (!results || !results[0]) {
      return new Response(JSON.stringify({ ok: false, error: "Provider not found" }), {
        status: 404, headers: { "Content-Type": "application/json" }
      });
    }

    const target = await selectProviderTarget(results[0], env, { type: "custom" });
    if (!target) {
      return new Response(JSON.stringify({ ok: false, error: "No enabled tokens with complete credentials" }), {
        status: 400, headers: { "Content-Type": "application/json" }
      });
    }
    if (target.missingFields.length) {
      return new Response(JSON.stringify({ ok: false, error: credentialProblem(target) }), {
        status: 400, headers: { "Content-Type": "application/json" }
      });
    }

    const targetUrl = appendCredentialQuery(
      target.url.replace(/\/v1\/?$/, "") + "/v1/chat/completions", target
    );

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);

    const testHeaders = new Headers({ "Content-Type": "application/json" });
    applyCredentialHeaders(testHeaders, target);

    const resp = await fetch(targetUrl, {
      method: "POST",
      headers: testHeaders,
      body: JSON.stringify({
        model: modelId,
        messages: [{ role: "user", content: testPrompt }],
        max_tokens: 32,
        temperature: 0.3
      }),
      signal: controller.signal
    });
    clearTimeout(timeoutId);

    if (resp.ok) {
      const data = await resp.json();
      const reply = data.choices?.[0]?.message?.content?.trim() || "";
      return new Response(JSON.stringify({ ok: true, reply }), {
        headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }
      });
    } else {
      const errText = await resp.text().catch(() => "");
      return new Response(JSON.stringify({ ok: false, error: `HTTP ${resp.status}: ${errText.substring(0, 200)}` }), {
        headers: { "Content-Type": "application/json" }
      });
    }
  } catch (e) {
    const errMsg = e.name === "AbortError" ? "Timeout (15s)" : e.message;
    return new Response(JSON.stringify({ ok: false, error: errMsg }), {
      headers: { "Content-Type": "application/json" }
    });
  }
}

// ─── Playground (admin-only chat against a chosen provider/model) ─────────
// Reaches the provider directly instead of going through /v1/chat/completions:
// the admin session has no API key, and slug-only resolution avoids the public
// proxy's "broadcast to every provider" fallback, which is wrong here.

function clampNumber(value, min, max, fallback) {
  const n = typeof value === "number" ? value : parseFloat(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

async function handlePlayground(request, env) {
  const body = await request.json().catch(() => null);
  if (!body) {
    return new Response(JSON.stringify({ ok: false, error: "Invalid JSON body" }), {
      status: 400, headers: { "Content-Type": "application/json" }
    });
  }

  const modelRef = typeof body.model === "string" ? body.model.trim() : "";
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!modelRef.includes("/")) {
    return new Response(JSON.stringify({ ok: false, error: "Model must be in provider/model form" }), {
      status: 400, headers: { "Content-Type": "application/json" }
    });
  }
  if (messages.length === 0) {
    return new Response(JSON.stringify({ ok: false, error: "No messages provided" }), {
      status: 400, headers: { "Content-Type": "application/json" }
    });
  }

  // Split on the FIRST slash so model ids that contain "/" survive
  const slashIndex = modelRef.indexOf("/");
  const slug = modelRef.substring(0, slashIndex);
  const rawModel = modelRef.substring(slashIndex + 1);
  if (!slug || !rawModel) {
    return new Response(JSON.stringify({ ok: false, error: "Invalid model reference" }), {
      status: 400, headers: { "Content-Type": "application/json" }
    });
  }

  const isStream = body.stream === true;

  const jsonError = (message, status) => new Response(JSON.stringify({ ok: false, error: message }), {
    status, headers: { "Content-Type": "application/json" }
  });

  try {
    // Resolve the provider server-side. The upstream host comes ONLY from
    // cp.base_url — a client-supplied URL is never used, which is what keeps
    // this endpoint from being an SSRF hole. Enabled providers + aliases
    // come from the isolate catalog cache.
    const catalog = await loadCatalog(env);
    const providers = catalog.providers;
    const aliasMap = catalog.aliasMap;
    const cp = (providers || []).find(p => (p.slug || providerSlug(p.name)) === slug);
    if (!cp) return jsonError("Unknown provider slug: " + slug, 400);

    const target = await selectProviderTarget(cp, env, { type: "custom" });
    if (!target) return jsonError(providerUnusableReason(cp), 400);
    if (target.missingFields.length) return jsonError(credentialProblem(target), 400);

    // Build the upstream payload server-side; clamp anything numeric
    const outgoing = [];
    const systemPrompt = typeof body.system === "string" ? body.system.trim() : "";
    if (systemPrompt) outgoing.push({ role: "system", content: systemPrompt });
    for (const m of messages) {
      if (!m || typeof m.content !== "string") continue;
      const role = m.role === "assistant" || m.role === "system" ? m.role : "user";
      outgoing.push({ role, content: m.content });
    }
    if (outgoing.length === 0) return jsonError("No usable messages provided", 400);

    const aliasedModel = aliasMap[rawModel];
    const openaiBody = {
      // Same rule as the public proxy: an alias's typed value may carry a
      // maker prefix the upstream rejects — send the owner's bare id.
      model: aliasedModel ? upstreamModelId(providers, aliasedModel, cp) : rawModel,
      messages: outgoing,
      temperature: clampNumber(body.temperature, 0, 2, 0.7),
      max_tokens: Math.round(clampNumber(body.max_tokens, 1, 32000, 1024)),
      stream: isStream,
    };
    if (body.top_p !== undefined && body.top_p !== null && body.top_p !== "") {
      openaiBody.top_p = clampNumber(body.top_p, 0.01, 1, 1);
    }

    const targetUrl = appendCredentialQuery(
      target.url.replace(/\/v1\/?$/, "") + "/v1/chat/completions", target
    );

    const playgroundHeaders = new Headers({ "Content-Type": "application/json" });
    applyCredentialHeaders(playgroundHeaders, target);

    // request.signal lets the browser's Stop button cancel the upstream call
    const controller = new AbortController();
    const onClientAbort = () => controller.abort();
    if (request.signal) request.signal.addEventListener("abort", onClientAbort);
    const timeoutId = setTimeout(() => controller.abort(), 120000);

    let upstream;
    try {
      upstream = await fetch(targetUrl, {
        method: "POST",
        headers: playgroundHeaders,
        body: JSON.stringify(openaiBody),
        signal: controller.signal
      });
    } catch (e) {
      clearTimeout(timeoutId);
      if (request.signal) request.signal.removeEventListener("abort", onClientAbort);
      return jsonError(e.name === "AbortError" ? "Request cancelled or timed out" : e.message, 502);
    }

    // The token was consumed either way, so keep the least-used strategy honest
    await trackTokenUsage(cp.id, target.tokenIndex, env).catch(() => {});

    if (!upstream.ok) {
      clearTimeout(timeoutId);
      if (request.signal) request.signal.removeEventListener("abort", onClientAbort);
      const errText = await upstream.text().catch(() => "");
      return new Response(JSON.stringify({
        ok: false,
        error: `HTTP ${upstream.status}: ${errText.substring(0, 400)}`
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    if (isStream) {
      clearTimeout(timeoutId);
      // captureStreamUsage taps the SSE body for real usage and records it
      const streamed = captureStreamUsage(upstream, "playground", "/admin/playground", rawModel, env, null, (u) => recordTokenQuotaUsage(env, cp.id, target.tokenIndex, u.total_tokens));
      return new Response(streamed.body, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive",
          "X-Accel-Buffering": "no"
        }
      });
    }

    const startedAt = Date.now();
    const data = await upstream.json().catch(() => null);
    clearTimeout(timeoutId);
    if (request.signal) request.signal.removeEventListener("abort", onClientAbort);

    if (!data) return jsonError("Upstream returned malformed JSON", 502);

    await trackUsage(
      new Response(JSON.stringify(data)), "playground", "/admin/playground", rawModel, env, null
    ).catch(() => {});
    if (data.usage) {
      const quotaTokens = data.usage.total_tokens || ((data.usage.prompt_tokens || 0) + (data.usage.completion_tokens || 0));
      await recordTokenQuotaUsage(env, cp.id, target.tokenIndex, quotaTokens).catch(() => {});
    }

    return new Response(JSON.stringify({
      ok: true,
      reply: data.choices?.[0]?.message?.content || "",
      model: rawModel,
      provider: cp.name,
      usage: data.usage || null,
      latency_ms: Date.now() - startedAt
    }), { headers: { "Content-Type": "application/json" } });
  } catch (e) {
    return jsonError(e.message || "Unexpected error", 500);
  }
}

async function handleFetchAllModels(env) {
  const results = {};

  // Fetch from custom providers
  const { results: customProviders } = await env.DB.prepare(
    "SELECT id, name, base_url, tokens, token_selection, credential_fields, auth_style, egress_enabled, egress_countries, egress_rotate_every, egress_mode, egress_chain_proxies, egress_sub_url, egress_sub_configs, egress_sub_selected FROM custom_providers WHERE enabled = 1"
  ).all();

  if (customProviders) {
    for (const cp of customProviders) {
      try {
        const target = await selectProviderTarget(cp, env, { type: "custom" });
        if (!target) { results[cp.name] = { error: "No enabled tokens with complete credentials" }; continue; }
        if (target.missingFields.length) { results[cp.name] = { error: credentialProblem(target) }; continue; }

        let modelsUrl = target.url.replace(/\/$/, "");
        if (!modelsUrl.endsWith("/v1/models")) {
          modelsUrl = modelsUrl.replace(/\/v1\/?$/, "") + "/v1/models";
        }
        modelsUrl = appendCredentialQuery(modelsUrl, target);

        const headers = new Headers({ "Content-Type": "application/json" });
        applyCredentialHeaders(headers, target);

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 6000);
        const resp = await fetch(modelsUrl, { headers, signal: controller.signal });
        clearTimeout(timeoutId);
        if (resp.ok) {
          const data = await resp.json();
          let models = [];
          if (data.data && Array.isArray(data.data)) {
            models = data.data.map(m => m.id || m.name || "");
          } else if (Array.isArray(data)) {
            models = data.map(m => m.id || m.name || (typeof m === "string" ? m : ""));
          }
          await env.DB.prepare("UPDATE custom_providers SET fetched_models = ? WHERE id = ?")
            .bind(JSON.stringify(models), cp.id).run();
          results[cp.name] = models;
        } else {
          results[cp.name] = { error: `HTTP ${resp.status}` };
        }
      } catch (e) {
        results[cp.name] = { error: e.name === "AbortError" ? "Timeout" : e.message };
      }
    }
  }

  return new Response(JSON.stringify(results), {
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }
  });
}

// ─── Models Endpoint (Public) ────────────────────────────────────────────
// fetched_models refresh throttle: /v1/models used to live-fetch every
// provider serially (5s timeout each) on EVERY call, and write the cache
// back inline. Now a provider's cache refreshes at most once per
// MODELS_REFRESH_TTL_MS, in parallel, in the background (see
// maybeRefreshProviderModels). Manual Fetch Models / Add Provider still
// refresh immediately.
const MODELS_REFRESH_TTL_MS = 300000; // 5 minutes
const _modelsRefreshedAt = new Map(); // providerId -> Date.now()

function maybeRefreshProviderModels(env, providers) {
  const now = Date.now();
  const stale = (providers || []).filter(cp =>
    (now - (_modelsRefreshedAt.get(cp.id) || 0)) >= MODELS_REFRESH_TTL_MS);
  if (!stale.length) return;
  // Claim the slot up front so concurrent /models calls don't stampede.
  for (const cp of stale) _modelsRefreshedAt.set(cp.id, now);
  Promise.all(stale.map(async (cp) => {
    try {
      const target = await selectProviderTarget(cp, env, { type: "custom" });
      if (!target || target.missingFields?.length) return;
      let modelsUrl = target.url.replace(/\/$/, "");
      if (!modelsUrl.endsWith("/v1/models")) {
        modelsUrl = modelsUrl.replace(/\/v1\/?$/, "") + "/v1/models";
      }
      modelsUrl = appendCredentialQuery(modelsUrl, target);
      const fetchHeaders = new Headers({ "Content-Type": "application/json" });
      applyCredentialHeaders(fetchHeaders, target);
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);
      let resp;
      try {
        resp = await fetch(modelsUrl, { headers: fetchHeaders, signal: controller.signal });
      } finally {
        clearTimeout(timeoutId);
      }
      if (!resp.ok) return;
      const data = await resp.json().catch(() => null);
      let fetched = [];
      if (data?.data && Array.isArray(data.data)) {
        fetched = data.data.map(m => ({
          id: m.id || m.name || "",
          name: m.name || m.id || "",
          context_window: m.context_window || m.context_length || null,
          capabilities: m.capabilities || {},
          created: m.created || null
        }));
      } else if (Array.isArray(data)) {
        fetched = data.map(m => {
          if (typeof m === "string") return { id: m, name: m, context_window: null, capabilities: {}, created: null };
          return { id: m.id || m.name || "", name: m.name || m.id || "", context_window: m.context_window || m.context_length || null, capabilities: m.capabilities || {}, created: m.created || null };
        });
      }
      if (fetched.length > 0) {
        const merged = mergeFetchedModels(fetched, cp.fetched_models);
        await env.DB.prepare("UPDATE custom_providers SET fetched_models = ? WHERE id = ?")
          .bind(JSON.stringify(merged), cp.id).run();
        invalidateCatalogCache();
      }
    } catch (e) { /* background refresh — cache stays as-is */ }
  })).catch(() => {});
}

async function handleModelsEndpoint(env, corsHeaders) {
  const allModels = [];

  // Custom provider models (prefixed with provider slug). Served from the
  // isolate catalog cache: zero D1 queries on a warm isolate, and the
  // per-provider live refresh below is TTL-throttled (MODELS_REFRESH_TTL_MS)
  // instead of a serial upstream fetch per provider per /models call — the
  // old behaviour made every client's model-dropdown cost N×5s of upstream
  // timeouts. Refreshes run in parallel and update the cache in the
  // background; this response answers from the last-known catalog.
  try {
    const catalog = await loadCatalog(env);
    const customProviders = catalog.providers;
    const aliasMap = catalog.listedAliasMap;
    const aliasIdsByModel = {};
    for (const [alias, model] of Object.entries(aliasMap)) {
      (aliasIdsByModel[model] ||= []).push(alias);
    }
    // Alias rows keyed by bare real id, for attaching when the typed `model`
    // carries a slug prefix (or the cache does) — see aliasMatchesModel.
    const aliasIdsByBare = {};
    for (const [alias, model] of Object.entries(aliasMap)) {
      const bare = bareModelId(model);
      if (bare) (aliasIdsByBare[bare] ||= []).push(alias);
    }
    // Published across ALL providers in this response (not per-provider):
    // two providers serving the same real model must not duplicate its alias.
    const publishedAliases = new Set();
    // Aliases suppressed in this response because their underlying model is
    // hidden on every enabled provider that serves it (see the publish loop).
    const suppressedAliases = new Set();

    if (customProviders) {
      // Kick off a throttled, parallel background refresh of stale provider
      // caches (no-op when every provider was refreshed within the TTL).
      // Fire-and-forget: the response below is built from the current
      // catalog; refreshed rows land in D1 (and the next catalog load)
      // without delaying this call.
      maybeRefreshProviderModels(env, customProviders);

      for (const cp of customProviders) {
        const slug = cp.slug || providerSlug(cp.name);
        const cachedModels = parseCachedModels(cp.fetched_models);
        // Models the admin hid from this listing (routing still allows them)
        const disabledModels = new Set(JSON.parse(cp.disabled_models || "[]"));
        const liveModels = cachedModels;

        // The catalog advertises PUBLIC names only: an alias IS the public
        // name for its real model and inherits that model's metadata
        // (context window, capabilities, created). A real provider id is
        // NEVER published on its own — routing still accepts it server-side,
        // but /models shows aliases exclusively. `disabled_models` on the
        // real model suppresses its aliases here too (the admin hid the
        // underlying model entirely); `model_aliases.listed` hides just the
        // alias. Both stay routable either way.
        // Models an alias published from THIS provider may not own if the
        // alias's typed name carries another provider's slug — those fall
        // through to the cross-provider inheritance pass below instead.
        // An alias whose real model is hidden (disabled_models) on EVERY
        // provider that serves it is suppressed from the catalog entirely —
        // tracked globally so a later provider re-publishing it (or the
        // first-provider fallback below) cannot leak it back.
        const deferredAliases = new Set();
        for (const model of liveModels) {
          if (!model || !model.id) continue;
          const modelId = model.id;
          const covering = [...new Set([...(aliasIdsByModel[modelId] || []), ...(aliasIdsByBare[bareModelId(modelId)] || [])])];
          if (covering.length === 0) continue;
          for (const publicId of covering) {
            if (disabledModels.has(modelId)) { suppressedAliases.add(publicId); continue; }
            if (suppressedAliases.has(publicId)) continue;
            const typedSlug = String(aliasMap[publicId] || "").includes("/") ? String(aliasMap[publicId]).split("/")[0] : "";
            if (typedSlug && typedSlug !== slug) { deferredAliases.add(publicId); continue; }
            if (publishedAliases.has(publicId)) continue;
            publishedAliases.add(publicId);
          // Minimal OpenAI-shaped entry: the public id IS the caller-facing
          // name (the alias) — no provider, slug or upstream hints anywhere
          // in the entry. Only generic metadata (context window /
          // capabilities) is inherited from the real model, when the
          // provider reported any. Pricing follows the router standard
          // (USD per 1M tokens, as strings) — see
          // pricingFields(). Unpriced aliases get no pricing block.
          const entry = {
            id: publicId,
            object: "model",
            owned_by: "cfrouter",
            ...pricingFields(catalog.aliasPrices?.[publicId])
          };
          const ctxWindow = model.context_window || model.context_length || null;
          if (ctxWindow) entry.context_window = ctxWindow;
          const caps = (model.capabilities && typeof model.capabilities === "object" && !Array.isArray(model.capabilities))
            ? model.capabilities
            : null;
          if (caps && Object.keys(caps).length > 0) entry.capabilities = caps;
          allModels.push(entry);
          }
        }

        // Cross-provider inheritance: an alias whose real model is served by
        // a DIFFERENT provider (or by no provider this pass published from)
        // still inherits that model's metadata — here, from any enabled
        // provider that advertises the same real id. Aliases nobody serves
        // (empty cache, upstream down, unadvertised name) are still
        // first-class public names, so publish them bare when the provider
        // clearly owns them: its slug prefixes the typed model, or it has
        // no cached models at all to contradict it. Without this the alias
        // silently vanishes from the catalog.
        for (const [alias, model] of Object.entries(aliasMap)) {
          if (publishedAliases.has(alias)) continue;
          if (suppressedAliases.has(alias)) continue;
          const mine = deferredAliases.has(alias);
          const typedSlug = String(model || "").includes("/") ? String(model).split("/")[0] : "";
          const belongsHere = mine || typedSlug === slug || typedSlug === "" || liveModels.length === 0;
          // Only attach inherited/unadvertised aliases to the FIRST enabled
          // provider (stable, no duplicates across providers).
          const isFirstProvider = customProviders[0]?.id === cp.id;
          if (!belongsHere || !isFirstProvider) continue;
          if (allModels.some(m => m.id === alias)) continue;
          const entry = {
            id: alias,
            object: "model",
            owned_by: "cfrouter",
            ...pricingFields(catalog.aliasPrices?.[alias])
          };
          const inherited = findModelMetadata(customProviders, model, slug);
          if (inherited) {
            const ctxWindow = inherited.context_window || inherited.context_length || null;
            if (ctxWindow) entry.context_window = ctxWindow;
            const caps = (inherited.capabilities && typeof inherited.capabilities === "object" && !Array.isArray(inherited.capabilities))
              ? inherited.capabilities
              : null;
            if (caps && Object.keys(caps).length > 0) entry.capabilities = caps;
          }
          allModels.push(entry);
          publishedAliases.add(alias);
        }
      }
    }
  } catch (e) {
    console.error("Models endpoint error:", e);
  }

  return new Response(JSON.stringify({
    object: "list",
    data: allModels
  }), {
    headers: { "Content-Type": "application/json", ...corsHeaders }
  });
}

// ─── Token Management Handlers ──────────────────────────────────────────

async function handleToggleToken(request, env) {
  const body = await request.text();
  const params = new URLSearchParams(body);
  const providerId = parseInt(params.get("provider_id"));
  const tokenIndex = parseInt(params.get("token_index"));
  if (!providerId || isNaN(tokenIndex)) return new Response("Bad params", { status: 400 });

  const { results } = await env.DB.prepare("SELECT tokens FROM custom_providers WHERE id = ?").bind(providerId).all();
  if (!results || !results.length) return new Response("Provider not found", { status: 404 });

  const tokens = parseTokens(results[0].tokens);
  if (tokenIndex < 0 || tokenIndex >= tokens.length) return new Response("Invalid token index", { status: 400 });

  tokens[tokenIndex].enabled = !tokens[tokenIndex].enabled;
  await env.DB.prepare("UPDATE custom_providers SET tokens = ? WHERE id = ?")
    .bind(tokensToJSON(tokens), providerId).run();
  invalidateCatalogCache();

  return new Response(null, { status: 302, headers: { "Location": "/admin/providers" } });
}

async function handleEditToken(request, env) {
  const body = await request.text();
  const params = new URLSearchParams(body);
  const providerId = parseInt(params.get("provider_id"));
  const tokenIndex = parseInt(params.get("token_index"));
  const tokenValue = params.get("token_value")?.trim();
  const tokenName = params.get("token_name")?.trim() || "";
  if (!providerId || isNaN(tokenIndex) || !tokenValue) return new Response("Bad params", { status: 400 });

  const { results } = await env.DB.prepare("SELECT tokens FROM custom_providers WHERE id = ?").bind(providerId).all();
  if (!results || !results.length) return new Response("Provider not found", { status: 404 });

  const tokens = parseTokens(results[0].tokens);
  if (tokenIndex < 0 || tokenIndex >= tokens.length) return new Response("Invalid token index", { status: 400 });

  tokens[tokenIndex].value = tokenValue;
  tokens[tokenIndex].name = tokenName;
  tokens[tokenIndex].tpm = normalizeLimit(params.get("token_tpm"));
  tokens[tokenIndex].tpd = normalizeLimit(params.get("token_tpd"));

  // One `extra_<key>` input per declared credential field. A field the modal did
  // not render is left as it was; one it cleared is dropped rather than kept
  // stale, since that is what makes the token unusable at routing time.
  const posted = credentialExtrasFromParams(params);
  if (Object.keys(posted).length > 0) {
    const extras = { ...tokens[tokenIndex].extras };
    for (const [key, value] of Object.entries(posted)) {
      if (value) extras[key] = value;
      else delete extras[key];
    }
    tokens[tokenIndex].extras = extras;
  }

  await env.DB.prepare("UPDATE custom_providers SET tokens = ? WHERE id = ?")
    .bind(tokensToJSON(tokens), providerId).run();
  invalidateCatalogCache();

  return new Response(null, { status: 302, headers: { "Location": "/admin/providers" } });
}

// Add/Edit Token modals name each companion credential input `extra_<key>`, so
// the handlers do not need the provider's field list to read them back.
function credentialExtrasFromParams(params) {
  const extras = {};
  for (const [name, value] of params) {
    if (!name.startsWith("extra_")) continue;
    extras[name.slice(6)] = String(value || "").trim();
  }
  return extras;
}

async function handleAddToken(request, env) {
  const body = await request.text();
  const params = new URLSearchParams(body);
  const providerId = parseInt(params.get("provider_id"));
  const tokenValue = params.get("token_value")?.trim();
  const tokenName = params.get("token_name")?.trim() || "";
  if (!providerId || !tokenValue) return new Response("Bad params", { status: 400 });

  const { results } = await env.DB.prepare("SELECT tokens FROM custom_providers WHERE id = ?").bind(providerId).all();
  if (!results || !results.length) return new Response("Provider not found", { status: 404 });

  const tokens = parseTokens(results[0].tokens);
  tokens.push({
    value: tokenValue,
    enabled: true,
    name: tokenName,
    extras: credentialExtrasFromParams(params),
    tpm: normalizeLimit(params.get("token_tpm")),
    tpd: normalizeLimit(params.get("token_tpd")),
  });
  await env.DB.prepare("UPDATE custom_providers SET tokens = ? WHERE id = ?")
    .bind(tokensToJSON(tokens), providerId).run();
  invalidateCatalogCache();

  return new Response(null, { status: 302, headers: { "Location": `/admin/providers/${providerId}` } });
}

async function handleDeleteToken(request, env) {
  const body = await request.text();
  const params = new URLSearchParams(body);
  const providerId = parseInt(params.get("provider_id"));
  const tokenIndex = parseInt(params.get("token_index"));
  if (!providerId || isNaN(tokenIndex)) return new Response("Bad params", { status: 400 });

  const { results } = await env.DB.prepare("SELECT tokens FROM custom_providers WHERE id = ?").bind(providerId).all();
  if (!results || !results.length) return new Response("Provider not found", { status: 404 });

  const tokens = parseTokens(results[0].tokens);
  if (tokenIndex < 0 || tokenIndex >= tokens.length) return new Response("Invalid token index", { status: 400 });

  tokens.splice(tokenIndex, 1);
  await env.DB.prepare("UPDATE custom_providers SET tokens = ? WHERE id = ?")
    .bind(tokensToJSON(tokens), providerId).run();
  invalidateCatalogCache();

  return new Response(null, { status: 302, headers: { "Location": "/admin/providers" } });
}

// ─── Token Management Handlers ──────────────────────────────────────────

async function handleCreateToken(request, env) {
  const body = await request.text();
  const params = new URLSearchParams(body);
  const name = params.get("name")?.trim();
  if (!name) return new Response("Missing name", { status: 400 });
  const tokenLimit = normalizeTokenLimit(params.get("token_limit"));

  const rawKey = generateApiKey();
  const keyHash = await hashApiKey(rawKey);
  // Short display prefix only (first 12 chars incl. "sk-"): never enough to
  // reconstruct or brute-force the remaining entropy.
  const keyPrefix = rawKey.substring(0, 12) + "...";
  const expiresAt = new Date(Date.now() + API_KEY_MAX_AGE_DAYS * 86400000).toISOString();

  await env.DB.prepare("INSERT INTO api_keys (name, key_hash, key_prefix, expires_at, token_limit) VALUES (?, ?, ?, ?, ?)")
    .bind(name, keyHash, keyPrefix, expiresAt, tokenLimit).run();
  invalidateApiKeyCache();

  // Return page showing the key once
  return new Response(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Token Created - CFRouter</title>
<style>
  *{margin:0;padding:0;box-sizing:border-box}
  body{font-family:'Inter',-apple-system,sans-serif;background:#06080f;color:#f1f5f9;min-height:100vh;display:flex;align-items:center;justify-content:center}
  .card{background:rgba(15,20,35,0.8);border:1px solid rgba(255,255,255,0.06);border-radius:16px;padding:36px;max-width:500px;width:90%;text-align:center}
  h2{font-size:20px;font-weight:700;margin-bottom:8px}
  p{color:#94a3b8;font-size:13px;margin-bottom:20px}
  .key-box{background:rgba(16,185,129,0.08);border:1px solid rgba(16,185,129,0.2);border-radius:10px;padding:16px;margin-bottom:20px;word-break:break-all;font-family:monospace;font-size:13px;color:#10b981}
  .warning{background:rgba(245,158,11,0.08);border:1px solid rgba(245,158,11,0.2);border-radius:10px;padding:12px;margin-bottom:20px;font-size:12px;color:#f59e0b}
  .btn{padding:10px 24px;border-radius:10px;font-size:13px;font-weight:600;cursor:pointer;border:none;background:linear-gradient(140deg,#38bdf8,#f472b6 55%,#2dd4bf);color:#fff;text-decoration:none;display:inline-block}
  .btn:hover{opacity:0.9}
</style>
</head>
<body>
<div class="card">
  <h2>✅ Token Created</h2>
  <p>Your new API token for <strong>${escapeHtml(name)}</strong></p>
  ${tokenLimit ? `<p>Lifetime token limit: <strong>${tokenLimit.toLocaleString("en-US")}</strong> tokens — requests stop (429) once it is reached.</p>` : ''}
  <div class="key-box" id="key">${rawKey}</div>
  <div class="warning">⚠️ Copy this key now. It will NOT be shown again.</div>
  <button class="btn" onclick="navigator.clipboard.writeText(document.getElementById('key').textContent).then(()=>this.textContent='Copied!')">Copy Key</button>
  &nbsp;
  <a href="/admin/tokens" class="btn" style="background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.1)">Back to Tokens</a>
</div>
</body>
</html>`, { headers: { "Content-Type": "text/html; charset=UTF-8", "Cache-Control": "no-store" } });
}

async function handleToggleTokenKey(request, env) {
  const body = await request.text();
  const params = new URLSearchParams(body);
  const id = parseInt(params.get("id"));
  if (!id) return new Response("Missing ID", { status: 400 });

  await env.DB.prepare("UPDATE api_keys SET enabled = CASE WHEN enabled = 1 THEN 0 ELSE 1 END WHERE id = ?")
    .bind(id).run();
  invalidateApiKeyCache();
  return new Response(null, { status: 302, headers: { "Location": "/admin/tokens" } });
}

async function handleDeleteTokenKey(request, env) {
  const body = await request.text();
  const params = new URLSearchParams(body);
  const id = parseInt(params.get("id"));
  if (!id) return new Response("Missing ID", { status: 400 });

  await env.DB.prepare("DELETE FROM api_keys WHERE id = ?").bind(id).run();
  invalidateApiKeyCache();
  return new Response(null, { status: 302, headers: { "Location": "/admin/tokens" } });
}

async function handleSetTokenLimit(request, env) {
  const body = await request.text();
  const params = new URLSearchParams(body);
  const id = parseInt(params.get("id"));
  if (!id) return new Response("Missing ID", { status: 400 });
  const tokenLimit = normalizeTokenLimit(params.get("token_limit"));
  await env.DB.prepare("UPDATE api_keys SET token_limit = ? WHERE id = ?")
    .bind(tokenLimit, id).run();
  invalidateApiKeyCache();
  return new Response(null, { status: 302, headers: { "Location": "/admin/tokens" } });
}

async function handleRenameTokenKey(request, env) {
  const body = await request.text();
  const params = new URLSearchParams(body);
  const id = parseInt(params.get("id"));
  const name = params.get("name")?.trim();
  if (!id || !name) return new Response("Missing fields", { status: 400 });

  await env.DB.prepare("UPDATE api_keys SET name = ? WHERE id = ?").bind(name, id).run();
  invalidateApiKeyCache();
  return new Response(null, { status: 302, headers: { "Location": "/admin/tokens" } });
}

// ─── Public Landing Page ─────────────────────────────────────────────────
// Served at "/" for browsers (requests with Accept: text/html). API clients
// asking for JSON still get the JSON status object from the root handler.
function landingHtml(host) {
  const h = escapeHtml(host);
  const base = `https://${h}/v1`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>CFRouter — AI Gateway</title>
<meta name="description" content="CFRouter is a self-hosted AI gateway on Cloudflare Workers. One OpenAI-compatible endpoint for every provider.">
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><rect width='32' height='32' rx='9' fill='%2338bdf8'/><path d='M16 7l8 9-8 9-8-9z' fill='%2306080f'/></svg>">
<style>
  *{margin:0;padding:0;box-sizing:border-box}
  body{font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#06080f;color:#e2e8f0;min-height:100vh;line-height:1.6}
  body::before{content:'';position:fixed;top:-50%;left:-50%;width:200%;height:200%;background:radial-gradient(ellipse at 20% 0%,rgba(56,189,248,0.12) 0%,transparent 55%),radial-gradient(ellipse at 85% 15%,rgba(244,114,182,0.09) 0%,transparent 55%),radial-gradient(ellipse at 50% 100%,rgba(45,212,191,0.07) 0%,transparent 55%);pointer-events:none;z-index:0}
  a{color:#7dd3fc}
  .wrap{position:relative;z-index:1;max-width:880px;margin:0 auto;padding:28px 22px 60px}
  .top{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:56px;flex-wrap:wrap}
  .brand{display:flex;align-items:center;gap:12px}
  .mark{width:42px;height:42px;border-radius:12px;display:flex;align-items:center;justify-content:center;font-size:21px;background:linear-gradient(140deg,#38bdf8,#f472b6 55%,#2dd4bf);box-shadow:0 8px 24px rgba(59,130,246,0.3)}
  .brand strong{display:block;font-size:17px;letter-spacing:-0.3px}
  .brand span{display:block;font-size:11px;color:#64748b;letter-spacing:1.5px;text-transform:uppercase}
  .top-right{display:flex;align-items:center;gap:10px}
  .pill{display:inline-flex;align-items:center;gap:7px;font-size:12px;font-weight:600;color:#6ee7b7;background:rgba(46,230,168,0.08);border:1px solid rgba(46,230,168,0.25);padding:8px 14px;border-radius:99px}
  .pill i{width:7px;height:7px;border-radius:50%;background:#2ee6a8;box-shadow:0 0 10px #2ee6a8}
  .btn{display:inline-block;padding:11px 22px;border-radius:12px;font-size:14px;font-weight:600;text-decoration:none;color:#f1f5f9;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);transition:all 0.2s;cursor:pointer;font-family:inherit}
  .btn:hover{border-color:rgba(255,255,255,0.2);transform:translateY(-1px)}
  .btn.pri{background:linear-gradient(135deg,#38bdf8,#f472b6);border:none;color:#fff}
  .btn.pri:hover{box-shadow:0 8px 24px rgba(59,130,246,0.35)}
  .hero{text-align:center;margin-bottom:56px}
  .hero h1{font-size:clamp(30px,5.4vw,48px);font-weight:800;letter-spacing:-1.5px;line-height:1.12;margin-bottom:16px;color:#f8fafc}
  .hero h1 .grad{background:linear-gradient(100deg,#38bdf8,#f472b6 55%,#2dd4bf);-webkit-background-clip:text;background-clip:text;color:transparent}
  .hero p{color:#94a3b8;font-size:16px;max-width:620px;margin:0 auto 28px}
  .cta{display:flex;gap:12px;justify-content:center;flex-wrap:wrap;margin-bottom:26px}
  .baseurl{display:inline-flex;align-items:center;gap:10px;background:rgba(0,0,0,0.45);border:1px solid rgba(255,255,255,0.09);border-radius:12px;padding:9px 9px 9px 16px;font-size:13px;max-width:100%}
  .baseurl span{font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:1px;font-weight:600}
  .baseurl code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:#2dd4bf;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .mini-btn{background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.1);color:#e2e8f0;font-size:12px;font-weight:600;padding:7px 14px;border-radius:8px;cursor:pointer;font-family:inherit;white-space:nowrap}
  .mini-btn:hover{background:rgba(255,255,255,0.1)}
  section{margin-bottom:52px}
  h2{font-size:20px;font-weight:700;letter-spacing:-0.4px;color:#f8fafc;margin-bottom:6px}
  .sec-sub{color:#64748b;font-size:13.5px;margin-bottom:20px}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:12px}
  .card{display:block;background:rgba(15,20,35,0.7);border:1px solid rgba(255,255,255,0.07);border-radius:14px;padding:18px;text-decoration:none;transition:all 0.2s}
  .card:hover{border-color:rgba(56,189,248,0.4);transform:translateY(-2px)}
  .card .ico{font-size:22px;margin-bottom:10px}
  .card strong{display:block;font-size:14px;color:#f1f5f9;margin-bottom:4px}
  .card p{font-size:12.5px;color:#7d8aa5;line-height:1.5}
  .card code{font-family:ui-monospace,Menlo,monospace;font-size:11px;color:#2dd4bf}
  .step{display:flex;gap:16px;background:rgba(15,20,35,0.7);border:1px solid rgba(255,255,255,0.07);border-radius:14px;padding:22px;margin-bottom:12px}
  .step .n{flex-shrink:0;width:34px;height:34px;border-radius:10px;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:15px;color:#fff;background:linear-gradient(135deg,#38bdf8,#f472b6)}
  .step h3{font-size:15px;color:#f1f5f9;margin-bottom:6px}
  .step p{font-size:13.5px;color:#94a3b8;margin-bottom:10px}
  .step p code,.note code{font-family:ui-monospace,Menlo,monospace;font-size:12px;color:#2dd4bf;background:rgba(45,212,191,0.08);padding:2px 7px;border-radius:6px}
  pre{background:#0a0f1e;border:1px solid rgba(255,255,255,0.09);border-radius:10px;padding:14px 16px;overflow:auto;font-size:12.5px;margin-bottom:10px}
  pre code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:#a5e8ff;white-space:pre}
  .note{background:rgba(59,130,246,0.07);border:1px solid rgba(59,130,246,0.22);border-radius:14px;padding:18px 20px;font-size:13px;color:#93c5fd}
  .note strong{color:#bfdbfe}
  .note ul{margin:8px 0 0 18px}
  .note li{margin-bottom:4px}
  footer{text-align:center;color:#334155;font-size:12px;padding-top:8px}
  @media(max-width:560px){.top{margin-bottom:40px}.step{padding:18px 16px}pre{font-size:11.5px}}
</style>
</head>
<body>
<div class="wrap">
  <header class="top">
    <div class="brand">
      <div class="mark">⚡</div>
      <div><strong>CFRouter</strong><span>AI Gateway</span></div>
    </div>
    <div class="top-right">
      <span class="pill"><i></i>Running</span>
      <a class="btn" href="/admin">Admin Panel</a>
    </div>
  </header>

  <div class="hero">
    <h1>One endpoint for <span class="grad">every AI provider.</span></h1>
    <p>CFRouter is a self-hosted gateway on Cloudflare Workers. Point your app or coding agent at one OpenAI-compatible URL — it routes, load-balances and observes traffic across all your providers.</p>
    <div class="cta">
      <a class="btn pri" href="/admin">Open Admin Panel</a>
      <a class="btn" href="/docs">API Docs</a>
    </div>
    <div class="baseurl"><span>Base URL</span><code id="base">${base}</code><button class="mini-btn" onclick="copy('base',this)">Copy</button></div>
  </div>

  <section>
    <h2>Start here</h2>
    <p class="sec-sub">The pages you will use most — click any card to open it.</p>
    <div class="grid">
      <a class="card" href="/admin"><div class="ico">📊</div><strong>Dashboard</strong><p>Traffic, requests and analytics at a glance.</p></a>
      <a class="card" href="/admin/providers"><div class="ico">🔌</div><strong>Providers</strong><p>Connect API keys and manage upstreams.</p></a>
      <a class="card" href="/admin/tokens"><div class="ico">🔑</div><strong>API Tokens</strong><p>Create the <code>sk-…</code> keys your apps use.</p></a>
      <a class="card" href="/admin/models"><div class="ico">🧩</div><strong>Models</strong><p>List or hide models in the public catalog.</p></a>
      <a class="card" href="/admin/aliases"><div class="ico">🏷️</div><strong>Aliases</strong><p>Short names for models — both names work.</p></a>
      <a class="card" href="/docs#egress"><div class="ico">🗺️</div><strong>Egress by country</strong><p>63 optional relays; rotate every N calls.</p></a>
      <a class="card" href="/admin/playground"><div class="ico">💬</div><strong>Playground</strong><p>Try a model right in the browser.</p></a>
      <a class="card" href="/docs"><div class="ico">📖</div><strong>API Docs</strong><p>Full endpoint reference with examples.</p></a>
      <a class="card" href="/v1/models"><div class="ico">📋</div><strong>Models (JSON)</strong><p>Live list of routable models.</p></a>
      <a class="card" href="/v1/health"><div class="ico">🩺</div><strong>Health</strong><p>Gateway and provider status.</p></a>
    </div>
  </section>

  <section>
    <h2>Use the router in 3 steps</h2>
    <p class="sec-sub">No install needed — the router is already running at this URL.</p>
    <div class="step">
      <div class="n">1</div>
      <div>
        <h3>Create an API token</h3>
        <p>Open <a href="/admin/tokens">Tokens</a> in the admin panel, create a token and copy it. Gateway tokens start with <code>sk-</code> — keep yours secret.</p>
      </div>
    </div>
    <div class="step">
      <div class="n">2</div>
      <div style="flex:1;min-width:0">
        <h3>List your models</h3>
        <p>Only <strong>aliases</strong> are listed — create them under Aliases, and each inherits its real model's metadata. Real provider IDs never appear here. See yours live:</p>
        <pre><code id="c1">curl ${base}/models</code></pre>
        <button class="mini-btn" onclick="copy('c1',this)">Copy</button>
      </div>
    </div>
    <div class="step">
      <div class="n">3</div>
      <div style="flex:1;min-width:0">
        <h3>Send a chat request</h3>
        <p>Any OpenAI-compatible client works — just swap the base URL and model:</p>
        <pre><code id="c2">curl -X POST ${base}/chat/completions \\
  -H "Authorization: Bearer sk-YOUR-TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"openai/gpt-4o","messages":[{"role":"user","content":"Hello!"}]}'</code></pre>
        <button class="mini-btn" onclick="copy('c2',this)">Copy</button>
      </div>
    </div>
    <div class="note">
      <strong>One key, three dialects.</strong> Your token works on every endpoint — send it as <code>Authorization: Bearer …</code>, <code>x-api-key</code> or <code>x-goog-api-key</code>.
      <ul>
        <li><code>POST /v1/chat/completions</code> — OpenAI dialect (Cline, Continue, OpenAI SDK)</li>
        <li><code>POST /v1/messages</code> — Anthropic dialect (Claude Code, Anthropic SDK)</li>
        <li><code>POST /v1beta/models/…:generateContent</code> — Gemini dialect (Gemini SDK)</li>
      </ul>
      <p style="margin-top:10px"><strong>Per-token quotas.</strong> Set TPM / TPD caps on any upstream key in <a href="/admin/providers">Providers</a> — at the cap it’s skipped <code>429</code>-safe and the next key serves the call.</p>
    </div>
  </section>

  <footer>CFRouter Gateway &middot; Powered by Cloudflare Workers</footer>
</div>
<script>
function copy(id,btn){
  var t=document.getElementById(id).innerText;
  function done(){var o=btn.textContent;btn.textContent='Copied!';setTimeout(function(){btn.textContent=o;},1500);}
  if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(t).then(done,done);}else{done();}
}
</script>
</body>
</html>`;
}


// ─── Setup Wizard Page ──────────────────────────────────────────────────

function setupHtml(errorMsg) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Setup - CFRouter</title>
<style>
  *{margin:0;padding:0;box-sizing:border-box}
  body{font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#06080f;color:#e2e8f0;min-height:100vh;display:flex;align-items:center;justify-content:center;overflow:hidden}
  body::before{content:'';position:fixed;top:-50%;left:-50%;width:200%;height:200%;background:radial-gradient(ellipse at 20% 0%,rgba(56,189,248,0.14) 0%,transparent 55%),radial-gradient(ellipse at 85% 15%,rgba(244,114,182,0.1) 0%,transparent 55%),radial-gradient(ellipse at 50% 100%,rgba(45,212,191,0.08) 0%,transparent 55%);pointer-events:none;z-index:0}
  .setup-wrap{position:relative;z-index:1;width:100%;max-width:460px;margin:20px}
  .setup-card{background:rgba(15,20,35,0.8);backdrop-filter:blur(20px);border:1px solid rgba(255,255,255,0.06);border-radius:20px;padding:44px 36px;box-shadow:0 25px 60px rgba(0,0,0,0.5)}
  .logo{text-align:center;margin-bottom:32px}
  .logo-icon{width:52px;height:52px;margin:0 auto 16px;background:linear-gradient(140deg,#38bdf8,#f472b6 55%,#2dd4bf);border-radius:14px;display:flex;align-items:center;justify-content:center;font-size:24px;box-shadow:0 8px 24px rgba(59,130,246,0.3)}
  .logo h1{font-size:22px;font-weight:700;color:#f8fafc;letter-spacing:-0.5px}
  .logo p{font-size:12px;color:#64748b;margin-top:6px;letter-spacing:0.3px}
  .field{margin-bottom:20px}
  .field label{display:block;font-size:11px;font-weight:600;color:#64748b;margin-bottom:8px;text-transform:uppercase;letter-spacing:1px}
  .field input{width:100%;padding:13px 16px;background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.08);border-radius:12px;color:#f1f5f9;font-size:14px;outline:none;transition:all 0.2s}
  .field input:focus{border-color:rgba(59,130,246,0.5);box-shadow:0 0 0 3px rgba(59,130,246,0.1)}
  .field input::placeholder{color:#475569}
  .field .hint{font-size:11px;color:#475569;margin-top:6px}
  .btn-setup{width:100%;padding:13px;background:linear-gradient(135deg,#38bdf8,#f472b6);color:#fff;border:none;border-radius:12px;font-size:14px;font-weight:600;cursor:pointer;transition:all 0.2s;letter-spacing:0.3px}
  .btn-setup:hover{transform:translateY(-1px);box-shadow:0 8px 24px rgba(59,130,246,0.3)}
  .btn-setup:active{transform:translateY(0)}
  .error{background:rgba(239,68,68,0.08);border:1px solid rgba(239,68,68,0.2);border-radius:12px;padding:12px 16px;margin-bottom:22px;font-size:13px;color:#fca5a5;display:flex;align-items:center;gap:8px}
  .info{background:rgba(59,130,246,0.08);border:1px solid rgba(59,130,246,0.2);border-radius:12px;padding:14px 16px;margin-bottom:24px;font-size:12px;color:#93c5fd;line-height:1.6}
  .info strong{color:#60a5fa}
  .footer{text-align:center;margin-top:28px;font-size:11px;color:#334155;letter-spacing:0.3px}
</style>
</head>
<body>
<div class="setup-wrap">
  <div class="setup-card">
    <div class="logo">
      <div class="logo-icon">⚡</div>
      <h1>CFRouter</h1>
      <p>Initial Setup</p>
    </div>
    <div class="info">
      <strong>Welcome!</strong> This appears to be your first time running CFRouter.<br>
      Please set your <strong>Admin Password</strong> to continue.
    </div>
    ${errorMsg ? `<div class="error"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>${escapeHtml(errorMsg)}</div>` : ''}
    <form method="POST" action="/setup">
      <div class="field">
        <label>Admin Password</label>
        <input type="password" name="admin_password" autofocus placeholder="Min 6 characters" required minlength="6">
      </div>
      <div class="field">
        <label>Confirm Password</label>
        <input type="password" name="confirm_password" placeholder="Repeat your password" required minlength="6">
      </div>
      <button type="submit" class="btn-setup">Complete Setup</button>
    </form>
    <div class="footer">CFRouter Gateway &middot; v3.0</div>
  </div>
</div>
</body>
</html>`;
}

// ─── Admin Login Page ────────────────────────────────────────────────────

function loginHtml(errorMsg) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Admin Login - CFRouter</title>
<style>
  *{margin:0;padding:0;box-sizing:border-box}
  body{font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#06080f;color:#e2e8f0;min-height:100vh;display:flex;align-items:center;justify-content:center;overflow:hidden}
  body::before{content:'';position:fixed;top:-50%;left:-50%;width:200%;height:200%;background:radial-gradient(ellipse at 20% 0%,rgba(56,189,248,0.14) 0%,transparent 55%),radial-gradient(ellipse at 85% 15%,rgba(244,114,182,0.1) 0%,transparent 55%),radial-gradient(ellipse at 50% 100%,rgba(45,212,191,0.08) 0%,transparent 55%);pointer-events:none;z-index:0}
  .login-wrap{position:relative;z-index:1;width:100%;max-width:400px;margin:20px}
  .login-card{background:rgba(15,20,35,0.8);backdrop-filter:blur(20px);border:1px solid rgba(255,255,255,0.06);border-radius:20px;padding:44px 36px;box-shadow:0 25px 60px rgba(0,0,0,0.5)}
  .logo{text-align:center;margin-bottom:36px}
  .logo-icon{width:52px;height:52px;margin:0 auto 16px;background:linear-gradient(140deg,#38bdf8,#f472b6 55%,#2dd4bf);border-radius:14px;display:flex;align-items:center;justify-content:center;font-size:24px;box-shadow:0 8px 24px rgba(59,130,246,0.3)}
  .logo h1{font-size:22px;font-weight:700;color:#f8fafc;letter-spacing:-0.5px}
  .logo p{font-size:12px;color:#64748b;margin-top:6px;letter-spacing:0.3px}
  .field{margin-bottom:22px}
  .field label{display:block;font-size:11px;font-weight:600;color:#64748b;margin-bottom:8px;text-transform:uppercase;letter-spacing:1px}
  .field input{width:100%;padding:13px 16px;background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.08);border-radius:12px;color:#f1f5f9;font-size:14px;outline:none;transition:all 0.2s}
  .field input:focus{border-color:rgba(59,130,246,0.5);box-shadow:0 0 0 3px rgba(59,130,246,0.1)}
  .field input::placeholder{color:#475569}
  .btn-login{width:100%;padding:13px;background:linear-gradient(135deg,#38bdf8,#f472b6);color:#fff;border:none;border-radius:12px;font-size:14px;font-weight:600;cursor:pointer;transition:all 0.2s;letter-spacing:0.3px}
  .btn-login:hover{transform:translateY(-1px);box-shadow:0 8px 24px rgba(59,130,246,0.3)}
  .btn-login:active{transform:translateY(0)}
  .error{background:rgba(239,68,68,0.08);border:1px solid rgba(239,68,68,0.2);border-radius:12px;padding:12px 16px;margin-bottom:22px;font-size:13px;color:#fca5a5;display:flex;align-items:center;gap:8px}
  .footer{text-align:center;margin-top:28px;font-size:11px;color:#334155;letter-spacing:0.3px}
</style>
</head>
<body>
<div class="login-wrap">
  <div class="login-card">
    <div class="logo">
      <div class="logo-icon">⚡</div>
      <h1>CFRouter</h1>
      <p>Gateway Control Center</p>
    </div>
    ${errorMsg ? `<div class="error"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>${escapeHtml(errorMsg)}</div>` : ''}
    <form method="POST" action="/admin/login">
      <div class="field">
        <label>Password</label>
        <input type="password" name="password" autofocus placeholder="Enter your password" required>
      </div>
      <button type="submit" class="btn-login">Sign In</button>
    </form>
    <div class="footer">CFRouter Gateway &middot; v3.0</div>
  </div>
</div>
</body>
</html>`;
}

// ─── Admin Dashboard Layout ──────────────────────────────────────────────

function adminLayout(title, activeTab, content) {
  const navItem = (tab, href, label, icon) =>
    `<a href="${href}" class="nav-item ${activeTab === tab ? 'active' : ''}">${icon}<span>${label}</span></a>`;
  const tabItem = (tab, href, label, icon) =>
    `<a href="${href}" class="${activeTab === tab ? 'on' : ''}" title="${label}">${icon}${label}</a>`;
  const icoAnalytics = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 20V10M12 20V4M6 20v-6"/></svg>';
  const icoHealth = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>';
  const icoProviders = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2" width="20" height="8" rx="2" ry="2"/><rect x="2" y="14" width="20" height="8" rx="2" ry="2"/><line x1="6" y1="6" x2="6.01" y2="6"/><line x1="6" y1="18" x2="6.01" y2="18"/></svg>';
  const icoModels = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/></svg>';
  const icoAlias = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z"/><circle cx="7.5" cy="7.5" r=".5" fill="currentColor"/></svg>';
  const icoPlayground = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';
  const icoTokens = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/></svg>';
  const icoDocs = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>';
  const icoOut = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>';
  return `<!DOCTYPE html>
<html lang="en" data-theme="prism">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<meta name="theme-color" content="#06080f">
<title>${escapeHtml(title)} - CFRouter</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet">
<style>
  *{margin:0;padding:0;box-sizing:border-box}
  :root{
    --bg:#06080f;
    --panel:rgba(17,22,38,0.62);
    --panel-solid:#111626;
    --panel-hi:rgba(26,33,54,0.85);
    --line:rgba(255,255,255,0.07);
    --line-strong:rgba(255,255,255,0.13);
    --ink:#eef2f9;
    --ink-2:#93a0b8;
    --ink-3:#5a6784;
    --blue:#38bdf8;
    --violet:#f472b6;
    --cyan:#2dd4bf;
    --green:#2ee6a8;
    --amber:#ffb020;
    --rose:#ff5c78;
    --r-sm:10px; --r:14px; --r-lg:20px; --r-xl:26px;
    --shadow:0 20px 50px -12px rgba(0,0,0,0.65);
    --ease:cubic-bezier(0.4,0,0.2,1);
    --nav-w:256px;
    --bg-primary:#06080f;
    --bg-secondary:rgba(17,22,38,0.8);
    --bg-card:rgba(17,22,38,0.6);
    --bg-card-hover:rgba(26,33,54,0.8);
    --bg-input:rgba(255,255,255,0.04);
    --border-subtle:rgba(255,255,255,0.07);
    --border-medium:rgba(255,255,255,0.13);
    --border-active:rgba(56,189,248,0.5);
    --text-primary:#eef2f9;
    --text-secondary:#93a0b8;
    --text-muted:#5a6784;
    --accent-blue:#38bdf8;
    --accent-purple:#8b5cf6;
    --accent-green:#2ee6a8;
    --accent-amber:#ffb020;
    --accent-rose:#ff5c78;
    --accent-cyan:#2dd4bf;
    --accent:#38bdf8;
    --glass-bg:rgba(17,22,38,0.8);
    --glass-border:rgba(255,255,255,0.07);
    --radius:14px;
    --radius-lg:20px;
    --radius-xl:26px;
    --shadow-card:0 20px 50px -12px rgba(0,0,0,0.65);
    --shadow-glow:0 8px 22px -8px rgba(56,189,248,0.85);
    --transition:all 0.2s cubic-bezier(0.4,0,0.2,1);
  }
  @media (prefers-reduced-motion:reduce){*{animation-duration:.01ms !important;transition-duration:.01ms !important}}
  html{-webkit-text-size-adjust:100%}
  body{font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:var(--bg);color:var(--ink);min-height:100vh;overflow-x:hidden;-webkit-font-smoothing:antialiased}
  ::selection{background:rgba(56,189,248,0.35)}
  :focus-visible{outline:2px solid rgba(56,189,248,0.65);outline-offset:2px;border-radius:6px}
  .aurora{position:fixed;inset:0;z-index:0;pointer-events:none;overflow:hidden}
  .aurora i{position:absolute;display:block;border-radius:50%;filter:blur(90px);opacity:.5}
  .aurora i:nth-child(1){width:620px;height:620px;top:-260px;left:-140px;background:radial-gradient(circle,rgba(56,189,248,.42),transparent 68%)}
  .aurora i:nth-child(2){width:560px;height:560px;top:8%;right:-200px;background:radial-gradient(circle,rgba(244,114,182,.34),transparent 68%)}
  .aurora i:nth-child(3){width:520px;height:520px;bottom:-240px;left:34%;background:radial-gradient(circle,rgba(45,212,191,.22),transparent 68%)}
  .aurora::after{content:'';position:absolute;top:-180px;left:50%;width:900px;height:340px;transform:translateX(-50%) rotate(-8deg);background:linear-gradient(90deg,transparent,rgba(45,212,191,.14) 25%,rgba(56,189,248,.16) 50%,rgba(244,114,182,.14) 75%,transparent);filter:blur(60px)}
  .grain{position:fixed;inset:0;z-index:1;pointer-events:none;opacity:.35;background-image:radial-gradient(rgba(255,255,255,.045) 1px,transparent 1px);background-size:22px 22px}
  .shell{position:relative;z-index:2;display:flex;min-height:100vh}

  /* ─── Sidebar ─── */
  .sidebar{width:var(--nav-w);flex-shrink:0;position:fixed;inset:0 auto 0 0;z-index:60;display:flex;flex-direction:column;background:linear-gradient(180deg,rgba(13,18,32,.92),rgba(9,12,22,.96));backdrop-filter:blur(26px);-webkit-backdrop-filter:blur(26px);border-right:1px solid var(--line);transition:transform .28s var(--ease)}
  .sidebar-brand{padding:20px 18px 18px;position:relative}
  .sidebar-brand::after{content:'';position:absolute;left:18px;right:18px;bottom:0;height:2px;border-radius:2px;background:linear-gradient(90deg,var(--cyan),var(--blue) 45%,var(--violet));opacity:.8}
  .brand-row{display:flex;align-items:center;gap:12px}
  .brand-icon{width:40px;height:40px;border-radius:13px;flex-shrink:0;display:grid;place-items:center;background:linear-gradient(140deg,var(--blue),var(--violet) 55%,var(--cyan));box-shadow:0 8px 26px -6px rgba(56,189,248,.6)}
  .brand-icon svg{width:21px;height:21px}
  .brand-text h1{font-size:15px;font-weight:750;letter-spacing:-.35px;line-height:1.2;color:var(--ink)}
  .brand-text p{font-size:10px;font-weight:600;color:var(--ink-3);letter-spacing:.14em;text-transform:uppercase;margin-top:2px}
  .nav-section{flex:1;padding:6px 12px 16px;overflow-y:auto;scrollbar-width:thin}
  .nav-label{font-size:10px;font-weight:700;color:var(--ink-3);letter-spacing:.14em;text-transform:uppercase;padding:18px 12px 8px}
  .nav-item{display:flex;align-items:center;gap:11px;padding:10px 12px;margin-bottom:2px;border-radius:11px;text-decoration:none;color:var(--ink-2);font-size:13.5px;font-weight:550;border:1px solid transparent;transition:all .18s var(--ease);position:relative}
  .nav-item:hover{background:rgba(255,255,255,.045);color:var(--ink)}
  .nav-item.active{background:linear-gradient(90deg,rgba(56,189,248,.16),rgba(244,114,182,.07));color:#fff;border-color:rgba(56,189,248,.28)}
  .nav-item.active::before{content:'';position:absolute;left:-12px;top:50%;transform:translateY(-50%);width:3px;height:20px;border-radius:0 3px 3px 0;background:linear-gradient(180deg,var(--blue),var(--violet))}
  .nav-item svg{width:18px;height:18px;flex-shrink:0;opacity:.75}
  .nav-item.active svg{opacity:1}
  .sidebar-bottom{padding:12px;border-top:1px solid var(--line)}
  .health-mini{display:flex;align-items:center;gap:9px;padding:11px 12px;border-radius:12px;background:rgba(46,230,168,.07);border:1px solid rgba(46,230,168,.16);margin-bottom:8px;text-decoration:none;transition:background .18s}
  .health-mini:hover{background:rgba(46,230,168,.12)}
  .dot-live{width:7px;height:7px;border-radius:50%;background:var(--green);box-shadow:0 0 0 0 rgba(46,230,168,.6);animation:pulse 2.4s infinite;flex-shrink:0}
  @keyframes pulse{70%{box-shadow:0 0 0 8px rgba(46,230,168,0)}100%{box-shadow:0 0 0 0 rgba(46,230,168,0)}}
  .health-mini b{font-size:11.5px;font-weight:650;color:var(--green)}
  .health-mini span{margin-left:auto;font-size:10.5px;color:var(--ink-3)}
  .who{display:flex;align-items:center;gap:10px;padding:9px 12px;border-radius:12px;transition:background .18s}
  .who:hover{background:rgba(255,255,255,.05)}
  .avatar{width:30px;height:30px;border-radius:9px;display:grid;place-items:center;font-size:12px;font-weight:700;background:linear-gradient(140deg,var(--violet),var(--blue));color:#fff;flex-shrink:0}
  .who-txt{min-width:0}
  .who-txt b{font-size:12.5px;font-weight:600;display:block;color:var(--ink)}
  .who-txt span{font-size:10.5px;color:var(--ink-3);display:block}
  .who .out{margin-left:auto;color:var(--ink-3);display:inline-grid;place-items:center;padding:6px;border-radius:8px;transition:all .18s}
  .who .out:hover{color:var(--rose);background:rgba(255,92,120,.1)}
  .who .out svg{width:15px;height:15px}
  .nav-item.signout{color:var(--text-muted);font-size:12px}
  .nav-item.signout:hover{color:var(--accent-rose);background:rgba(244,63,94,0.06);border-color:rgba(244,63,94,0.15)}
  .scrim{display:none}

  /* ─── Main + topbar ─── */
  .main{flex:1;margin-left:var(--nav-w);min-width:0;min-height:100vh;position:relative;z-index:2;display:flex;flex-direction:column}
  .topbar{position:sticky;top:0;z-index:50;display:flex;align-items:center;gap:14px;padding:14px 30px;background:rgba(6,8,15,.72);backdrop-filter:blur(22px);-webkit-backdrop-filter:blur(22px);border-bottom:1px solid var(--line)}
  .burger{display:none;width:40px;height:40px;min-width:40px;min-height:40px;border-radius:11px;border:1px solid var(--line);background:rgba(255,255,255,.04);color:var(--ink);cursor:pointer;place-items:center;flex-shrink:0}
  .burger svg{width:20px;height:20px}
  .crumbs{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--ink-2);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .crumbs b{color:var(--ink);font-weight:650}
  .crumbs .sep{color:var(--ink-3)}
  .topbar .spacer{flex:1}
  .icon-btn{width:38px;height:38px;min-width:38px;border-radius:11px;border:1px solid var(--line);background:rgba(255,255,255,.04);color:var(--ink-2);display:grid;place-items:center;cursor:pointer;position:relative;transition:all .18s;flex-shrink:0;text-decoration:none}
  .icon-btn:hover{color:var(--ink);border-color:var(--line-strong)}
  .icon-btn svg{width:17px;height:17px}
  .only-mobile{display:none}
  .page{padding:28px 30px 40px;max-width:1500px;width:100%;margin:0 auto;animation:fade .3s var(--ease)}
  @keyframes fade{from{opacity:0;transform:translateY(7px)}to{opacity:1;transform:none}}
  .page-header{margin-bottom:26px;display:flex;align-items:flex-end;justify-content:space-between;gap:18px;flex-wrap:wrap}
  .page-header-left h2,.page-title{font-size:27px;font-weight:790;letter-spacing:-.7px;line-height:1.15;color:var(--ink)}
  .page-header-left p,.page-desc{font-size:13.5px;color:var(--ink-2);margin-top:5px}
  .page-header-actions{display:flex;gap:8px;flex-wrap:wrap}

  /* ─── Stat Cards ─── */
  .stat-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:14px;margin-bottom:16px}
  .stat-card{background:var(--panel);backdrop-filter:blur(20px);-webkit-backdrop-filter:blur(20px);border:1px solid var(--line);border-radius:var(--r-lg);padding:20px;transition:all .25s var(--ease);position:relative;overflow:hidden}
  .stat-card::before{content:'';position:absolute;top:0;left:0;right:0;height:2px;background:linear-gradient(90deg,transparent,var(--blue),transparent);opacity:0;transition:opacity .25s}
  .stat-card::after{content:'';position:absolute;width:150px;height:150px;border-radius:50%;filter:blur(48px);opacity:.22;pointer-events:none;right:-30px;bottom:-50px;background:var(--blue)}
  .stat-card:hover{transform:translateY(-2px);border-color:var(--line-strong);box-shadow:var(--shadow)}
  .stat-card:hover::before{opacity:1}
  .stat-card .label{font-size:11px;font-weight:700;color:var(--ink-3);letter-spacing:.1em;text-transform:uppercase;margin-bottom:14px}
  .stat-card .value{font-size:31px;font-weight:800;letter-spacing:-1.2px;line-height:1;color:var(--ink);font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
  .stat-card .sub{font-size:11.5px;color:var(--ink-3);margin-top:11px}
  .stat-card.blue .value{color:#a8c6ff}
  .stat-card.blue::after{background:var(--blue)}
  .stat-card.blue::before{background:linear-gradient(90deg,transparent,var(--blue),transparent)}
  .stat-card.green .value{color:#8ff0cd}
  .stat-card.green::after{background:var(--green)}
  .stat-card.green::before{background:linear-gradient(90deg,transparent,var(--green),transparent)}
  .stat-card.amber .value{color:#ffd68a}
  .stat-card.amber::after{background:var(--amber)}
  .stat-card.amber::before{background:linear-gradient(90deg,transparent,var(--amber),transparent)}
  .stat-card.rose .value{color:#ff9aad}
  .stat-card.rose::after{background:var(--rose)}
  .stat-card.rose::before{background:linear-gradient(90deg,transparent,var(--rose),transparent)}
  .stat-card.purple .value{color:#c9b0ff}
  .stat-card.purple::after{background:var(--violet)}
  .stat-card.purple::before{background:linear-gradient(90deg,transparent,var(--violet),transparent)}
  .stat-card.cyan .value{color:#7ee7f5}
  .stat-card.cyan::after{background:var(--cyan)}
  .stat-card.cyan::before{background:linear-gradient(90deg,transparent,var(--cyan),transparent)}
  .stat-card.orange .value{color:#ffcd7a}
  .stat-card.orange::after{background:var(--amber)}
  .stat-card.orange::before{background:linear-gradient(90deg,transparent,var(--amber),transparent)}
  .stat-card.slate .value{color:var(--ink-2)}
  .stat-card.slate::after{background:rgba(255,255,255,.12)}
  .stat-card.slate::before{background:linear-gradient(90deg,transparent,var(--ink-2),transparent)}

  /* ─── Cards, tables ─── */
  .card{background:var(--panel);backdrop-filter:blur(20px);-webkit-backdrop-filter:blur(20px);border:1px solid var(--line);border-radius:var(--r-lg)}
  .card-pad{padding:22px}
  .card-head{display:flex;align-items:center;gap:12px;padding:18px 22px 0}
  .card-head h3{font-size:14.5px;font-weight:700;letter-spacing:-.2px;color:var(--ink)}
  .card-head .sub{font-size:11.5px;color:var(--ink-3);margin-top:3px}
  .card-head .right{margin-left:auto;display:flex;gap:6px;align-items:center}
  .table-wrap{background:var(--panel);backdrop-filter:blur(20px);-webkit-backdrop-filter:blur(20px);border:1px solid var(--line);border-radius:var(--r-lg);overflow:hidden}
  .table-scroll,.tbl-scroll{overflow-x:auto;-webkit-overflow-scrolling:touch}
  table{width:100%;border-collapse:collapse}
  thead{background:rgba(255,255,255,.025);border-bottom:1px solid var(--line)}
  thead th{padding:11px 16px;font-size:10.5px;font-weight:700;color:var(--ink-3);letter-spacing:.1em;text-transform:uppercase;text-align:left;white-space:nowrap}
  tbody td{padding:13px 16px;font-size:13px;color:var(--ink);border-bottom:1px solid rgba(255,255,255,.045);white-space:nowrap}
  tbody tr:last-child td{border-bottom:none}
  tbody tr{transition:background .16s}
  tbody tr:hover{background:rgba(255,255,255,.03)}

  /* ─── Badges ─── */
  .badge{display:inline-flex;align-items:center;gap:5px;padding:3px 9px;border-radius:7px;font-size:10.5px;font-weight:700;letter-spacing:.02em;border:1px solid var(--line);white-space:nowrap}
  .badge-green{background:rgba(46,230,168,.12);color:#7df0c6;border-color:rgba(46,230,168,.24)}
  .badge-rose{background:rgba(255,92,120,.12);color:#ff9aad;border-color:rgba(255,92,120,.24)}
  .badge-amber{background:rgba(255,176,32,.12);color:#ffcd7a;border-color:rgba(255,176,32,.24)}
  .badge-blue{background:rgba(56,189,248,.13);color:#9cc0ff;border-color:rgba(56,189,248,.24)}
  .badge-purple{background:rgba(244,114,182,.13);color:#c8b0ff;border-color:rgba(244,114,182,.24)}
  .badge-slate{background:rgba(255,255,255,.05);color:var(--ink-2);border-color:var(--line)}
  .badge-cyan{background:rgba(45,212,191,.13);color:#7ee7f5;border-color:rgba(45,212,191,.24)}

  /* ─── Toggle Switch ─── */
  .toggle{position:relative;width:40px;height:23px;min-width:40px;display:inline-block;flex-shrink:0;cursor:pointer}
  .toggle input{opacity:0;width:0;height:0;position:absolute}
  .toggle .slider{position:absolute;cursor:pointer;top:0;left:0;right:0;bottom:0;background:rgba(255,255,255,.09);border-radius:20px;transition:all .22s;border:1px solid var(--line)}
  .toggle .slider:before{content:"";position:absolute;height:17px;width:17px;left:2px;top:2px;background:var(--ink-3);border-radius:50%;transition:all .22s}
  .toggle input:checked+.slider{background:rgba(46,230,168,.2);border-color:rgba(46,230,168,.4)}
  .toggle input:checked+.slider:before{transform:translateX(17px);background:var(--green);box-shadow:0 0 10px rgba(46,230,168,.65)}
  .toggle-sm{width:36px;height:20px;min-width:36px}
  .toggle-sm .slider:before{height:14px;width:14px;left:2px;top:2px}
  .toggle-sm input:checked+.slider:before{transform:translateX(16px)}

  /* ─── Forms ─── */
  .form-card{background:var(--panel);backdrop-filter:blur(20px);-webkit-backdrop-filter:blur(20px);border:1px solid var(--line);border-radius:var(--r-lg);padding:22px;margin-bottom:16px}
  .form-card h3{font-size:14.5px;font-weight:700;color:var(--ink);margin-bottom:16px;display:flex;align-items:center;gap:8px}
  .form-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:16px}
  .form-group{display:flex;flex-direction:column;gap:6px;min-width:0}
  .form-group label{font-size:11px;font-weight:700;color:var(--ink-3);text-transform:uppercase;letter-spacing:.08em}
  .form-group input,.form-group textarea,.form-group select{padding:11px 14px;background:rgba(255,255,255,.04);border:1px solid var(--line);border-radius:11px;color:var(--ink);font-size:13px;font-family:inherit;outline:none;transition:all .18s;width:100%}
  .form-group input:focus,.form-group textarea:focus,.form-group select:focus{border-color:rgba(56,189,248,.5);box-shadow:0 0 0 3px rgba(56,189,248,.12)}
  .form-group input::placeholder,.form-group textarea::placeholder{color:var(--ink-3)}
  .form-group textarea{resize:vertical;min-height:80px}
  .form-group select{cursor:pointer;-webkit-appearance:none;appearance:none;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%235a6784' stroke-width='2'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 12px center;padding-right:34px}
  .form-group select option{background:#111626}
  .form-actions{margin-top:16px;display:flex;gap:8px;flex-wrap:wrap}

  /* ─── Buttons ─── */
  .btn{display:inline-flex;align-items:center;justify-content:center;gap:7px;padding:10px 17px;border-radius:11px;font:inherit;font-size:13px;font-weight:600;cursor:pointer;border:1px solid transparent;transition:all .18s var(--ease);text-decoration:none;min-height:40px}
  .btn:active{transform:translateY(1px)}
  .btn-primary{background:linear-gradient(135deg,var(--blue),var(--violet));color:#fff;box-shadow:0 8px 22px -8px rgba(56,189,248,.85)}
  .btn-primary:hover{box-shadow:0 12px 28px -8px rgba(56,189,248,1)}
  .btn-secondary{background:rgba(255,255,255,.045);color:var(--ink-2);border-color:var(--line)}
  .btn-secondary:hover{background:rgba(255,255,255,.07);color:var(--ink);border-color:var(--line-strong)}
  .btn-danger{background:rgba(255,92,120,.08);color:var(--rose);border-color:rgba(255,92,120,.15)}
  .btn-danger:hover{background:rgba(255,92,120,.15);border-color:rgba(255,92,120,.3)}
  .btn-ghost{background:rgba(255,255,255,.045);border-color:var(--line);color:var(--ink-2)}
  .btn-ghost:hover{color:var(--ink);border-color:var(--line-strong);background:rgba(255,255,255,.07)}
  .btn-sm{padding:7px 12px;font-size:12px;border-radius:9px;min-height:34px}
  .btn-icon{width:34px;height:34px;min-width:34px;padding:0;display:inline-flex;align-items:center;justify-content:center;border-radius:8px;background:rgba(255,255,255,.04);border:1px solid var(--line);color:var(--ink-2);cursor:pointer;transition:var(--transition);font-size:14px}
  .btn-icon:hover{background:rgba(255,255,255,.08);color:var(--ink);border-color:var(--line-strong)}
  .btn-icon.danger:hover{background:rgba(255,92,120,.1);color:var(--rose);border-color:rgba(255,92,120,.2)}
  .btn-icon.edit:hover{background:rgba(255,176,32,.1);color:var(--amber);border-color:rgba(255,176,32,.2)}
  .btn-icon.fetch:hover{background:rgba(45,212,191,.1);color:var(--cyan);border-color:rgba(45,212,191,.2)}
  .filter-btn{padding:6px 14px;border-radius:8px;font-size:12px;font-weight:600;background:var(--panel);border:1px solid var(--line);color:var(--ink-2);cursor:pointer;transition:var(--transition);font-family:inherit;min-height:34px}
  .filter-btn:hover{border-color:var(--line-strong);color:var(--ink)}
  .filter-btn.active{background:rgba(56,189,248,.1);border-color:rgba(56,189,248,.3);color:var(--blue)}

  /* ─── Section headers, alerts, mono ─── */
  .section-header{display:flex;align-items:center;gap:10px;margin:28px 0 14px;font-size:14px;font-weight:600;color:var(--ink)}
  .section-header .section-count{margin-left:auto;font-size:12px;font-weight:500;color:var(--ink-3)}
  .alert{padding:12px 16px;border-radius:var(--r);font-size:13px;margin-bottom:16px;display:flex;align-items:flex-start;gap:8px;line-height:1.6}
  .alert-green{background:rgba(46,230,168,.08);color:var(--green);border:1px solid rgba(46,230,168,.15)}
  .alert-blue{background:rgba(56,189,248,.08);color:var(--blue);border:1px solid rgba(56,189,248,.15)}
  .alert-amber,.alert-rose{background:rgba(255,92,120,.08);color:var(--rose);border:1px solid rgba(255,92,120,.15)}
  .mono{font-family:'JetBrains Mono','SF Mono',Consolas,Menlo,monospace;font-size:12px;font-variant-numeric:tabular-nums}

  /* ─── Modal ─── */
  .modal-overlay{display:none;position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.6);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);z-index:200;align-items:center;justify-content:center;padding:16px}
  .modal-overlay.show{display:flex}
  .modal{background:var(--panel-hi);backdrop-filter:blur(24px);-webkit-backdrop-filter:blur(24px);border:1px solid var(--line);border-radius:var(--r-lg);padding:28px;width:100%;max-width:500px;box-shadow:var(--shadow);max-height:calc(100vh - 32px);overflow-y:auto}
  .modal-header{display:flex;justify-content:space-between;align-items:center;margin-bottom:20px}
  .modal-header h3{margin:0;font-size:16px;font-weight:700;color:var(--ink)}
  .modal-close{background:none;border:none;color:var(--ink-3);font-size:24px;cursor:pointer;padding:4px;line-height:1;transition:var(--transition);min-width:34px;min-height:34px}
  .modal-close:hover{color:var(--ink)}

  /* ─── Mobile tab bar ─── */
  .tabbar{display:none}
  .split-2{display:grid;grid-template-columns:1fr 1fr;gap:16px}
  .pv-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:14px;margin-bottom:32px}
  .models-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}

  /* ─── Responsive ─── */
  @media(max-width:1180px){
    .split-2{grid-template-columns:1fr}
    .pv-top{flex-wrap:wrap}
    .burger{width:44px;height:44px;min-width:44px}
    input,select,textarea{font-size:16px !important}
  }
  @media(max-width:860px){
    .sidebar{transform:translateX(-100%);width:280px;box-shadow:var(--shadow)}
    body.nav-open .sidebar{transform:translateX(0)}
    .scrim{display:none;position:fixed;inset:0;background:rgba(0,0,0,.6);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);z-index:55}
    body.nav-open .scrim{display:block}
    .main{margin-left:0;padding-bottom:84px}
    .burger{display:grid}
    .only-mobile{display:grid}
    .topbar{padding:12px 16px;gap:10px}
    .page{padding:20px 16px 0}
    .page-header{align-items:flex-start;flex-direction:column}
    .page-header-left h2,.page-title{font-size:22px;letter-spacing:-.5px}
    .page-header-actions{margin-left:0;width:100%}
    .page-header-actions .btn{flex:1;justify-content:center}
    .stat-grid{grid-template-columns:1fr 1fr;gap:10px}
    .stat-card{padding:15px}
    .stat-card .value{font-size:25px}
    .stat-card .label{font-size:9.5px}
    thead th,tbody td{padding:11px 13px}
    .modal{padding:22px 18px}
    .form-card{padding:17px}
    .tabbar{display:flex;position:fixed;bottom:0;left:0;right:0;z-index:70;padding:7px 6px calc(7px + env(safe-area-inset-bottom));background:rgba(10,13,23,.93);backdrop-filter:blur(24px);-webkit-backdrop-filter:blur(24px);border-top:1px solid var(--line)}
    .tabbar a{flex:1;display:flex;flex-direction:column;align-items:center;gap:3px;padding:6px 2px;border-radius:12px;text-decoration:none;color:var(--ink-3);font-size:9.5px;font-weight:650;letter-spacing:.02em;transition:all .18s;min-height:46px;justify-content:center;min-width:0}
    .tabbar a svg{width:20px;height:20px}
    .tabbar a.on{color:var(--blue);background:rgba(56,189,248,.1)}
  }
</style>
</head>
<body>
<div class="aurora"><i></i><i></i><i></i></div>
<div class="grain"></div>
<div class="shell">
<nav class="sidebar" aria-label="Primary">
  <div class="sidebar-brand">
    <div class="brand-row">
      <div class="brand-icon"><svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"><circle cx="5" cy="5.5" r="1.7" fill="#fff" stroke="none"/><circle cx="5" cy="12" r="1.7" fill="#fff" stroke="none"/><circle cx="5" cy="18.5" r="1.7" fill="#fff" stroke="none"/><path d="M6.7 6.3c3.8 1.4 6.3 3.2 9.3 4.7M6.7 12h8.6M6.7 17.7c3.8-1.4 6.3-3.2 9.3-4.7"/><circle cx="18.5" cy="12" r="2.6" fill="#fff" stroke="none"/></svg></div>
      <div class="brand-text">
        <h1>CFRouter</h1>
        <p>Prism &middot; Gateway</p>
      </div>
    </div>
  </div>
  <div class="nav-section">
    <div class="nav-label">Overview</div>
    ${navItem('analytics', '/admin/analytics', 'Analytics', icoAnalytics)}
    ${navItem('health', '/admin/health', 'Health', icoHealth)}
    <div class="nav-label">Configuration</div>
    ${navItem('providers', '/admin/providers', 'Providers', icoProviders)}
    ${navItem('models', '/admin/models', 'Models', icoModels)}
    ${navItem('aliases', '/admin/aliases', 'Aliases', icoAlias)}
    ${navItem('tokens', '/admin/tokens', 'Tokens', icoTokens)}
    <div class="nav-label">Tools</div>
    ${navItem('playground', '/admin/playground', 'Playground', icoPlayground)}
    ${navItem('docs', '/admin/docs', 'API Docs', icoDocs)}
  </div>
  <div class="sidebar-bottom">
    <a href="/admin/health" class="health-mini"><i class="dot-live"></i><b>Health monitor</b><span>&rarr;</span></a>
    <div class="who">
      <div class="avatar">AD</div>
      <div class="who-txt"><b>admin</b><span>Owner</span></div>
      <a href="/admin/logout" class="out" title="Sign out">${icoOut}</a>
    </div>
  </div>
</nav>
<div class="scrim" onclick="document.body.classList.remove('nav-open')"></div>

<div class="main">
  <header class="topbar">
    <button class="burger" onclick="document.body.classList.toggle('nav-open')" aria-label="Open menu">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 6h18M3 12h18M3 18h18"/></svg>
    </button>
    <div class="crumbs"><span>CFRouter</span><span class="sep">/</span><b>${escapeHtml(title)}</b></div>
    <div class="spacer"></div>
    <a class="icon-btn only-mobile" href="/admin/logout" title="Sign out">${icoOut}</a>
  </header>
  <div class="page">
  ${content}
  </div>
</div>
</div>

<nav class="tabbar" aria-label="Primary">
  ${tabItem('analytics', '/admin/analytics', 'Stats', icoAnalytics)}
  ${tabItem('providers', '/admin/providers', 'Providers', icoProviders)}
  ${tabItem('models', '/admin/models', 'Models', icoModels)}
  ${tabItem('aliases', '/admin/aliases', 'Alias', icoAlias)}
  ${tabItem('playground', '/admin/playground', 'Chat', icoPlayground)}
  ${tabItem('tokens', '/admin/tokens', 'Keys', icoTokens)}
  ${tabItem('docs', '/admin/docs', 'Docs', icoDocs)}
</nav>

<script>
document.querySelectorAll('.sidebar .nav-item').forEach(function(a){a.addEventListener('click',function(){document.body.classList.remove('nav-open')})});
document.addEventListener('keydown',function(e){if(e.key==='Escape')document.body.classList.remove('nav-open')});
</script>

</body>
</html>`;
}

// ─── Admin: Analytics Tab ────────────────────────────────────────────────

async function renderAdminAnalytics(env, url) {
  const days = parseInt(url.searchParams.get("days") || "7", 10) || 7;

  // Flush queued usage first so this page is never a stale read of the
  // coalescing writer, then run the four aggregations as ONE batch
  // round-trip (was four sequential queries). endpoints_data is a nested
  // JSON object like {"/v1/chat:gpt-4o": {calls, tokens}}, so json_each()
  // iterates the keys.
  await flushUsageSummaries(env);
  await awaitPendingUsageWrites();
  // Price rows first (its own query, so a pre-migration DB without the
  // price columns degrades to "unpriced" instead of failing the batch).
  let priceRows = [];
  try {
    const { results } = await env.DB.prepare(
      "SELECT alias, model, price_input, price_cached_input, price_output FROM model_aliases"
    ).all();
    priceRows = results || [];
  } catch (e) { priceRows = []; }
  const batchResults = await env.DB.batch([
    env.DB.prepare(`
      SELECT date,
             SUM(CAST(json_extract(value, '$.calls') AS INTEGER)) as total_calls,
             SUM(CAST(json_extract(value, '$.total_tokens') AS INTEGER)) as total_tokens,
             SUM(CAST(json_extract(value, '$.prompt_tokens') AS INTEGER)) as prompt_tokens,
             SUM(CAST(json_extract(value, '$.completion_tokens') AS INTEGER)) as completion_tokens,
             COALESCE(SUM(CAST(json_extract(value, '$.cached_calls') AS INTEGER)), 0) as cached_calls,
             COALESCE(SUM(CAST(json_extract(value, '$.cached_tokens') AS INTEGER)), 0) as cached_tokens
      FROM usage_summary, json_each(endpoints_data)
      WHERE date >= date('now', '-' || ? || ' days')
      GROUP BY date
      ORDER BY date ASC
    `).bind(days),
    env.DB.prepare(`
      SELECT key,
             SUM(calls) as calls,
             SUM(tokens) as tokens,
             SUM(prompt_tokens) as prompt_tokens,
             SUM(completion_tokens) as completion_tokens,
             COALESCE(SUM(cached_calls), 0) as cached_calls,
             COALESCE(SUM(cached_tokens), 0) as cached_tokens
      FROM (
        SELECT key,
               CAST(json_extract(value, '$.calls') AS INTEGER) as calls,
               CAST(json_extract(value, '$.total_tokens') AS INTEGER) as tokens,
               CAST(json_extract(value, '$.prompt_tokens') AS INTEGER) as prompt_tokens,
               CAST(json_extract(value, '$.completion_tokens') AS INTEGER) as completion_tokens,
               CAST(json_extract(value, '$.cached_calls') AS INTEGER) as cached_calls,
               CAST(json_extract(value, '$.cached_tokens') AS INTEGER) as cached_tokens
        FROM usage_summary, json_each(endpoints_data)
        WHERE date >= date('now', '-' || ? || ' days')
      )
      GROUP BY key
      ORDER BY calls DESC
    `).bind(days),
    env.DB.prepare(`
      SELECT COALESCE(k.name, CASE WHEN u.api_key_id IS NULL THEN 'Playground' ELSE 'anonymous' END) as key_name,
             SUM(CAST(json_extract(uv.value, '$.calls') AS INTEGER)) as calls,
             SUM(CAST(json_extract(uv.value, '$.total_tokens') AS INTEGER)) as tokens,
             SUM(CAST(json_extract(uv.value, '$.prompt_tokens') AS INTEGER)) as prompt_tokens,
             SUM(CAST(json_extract(uv.value, '$.completion_tokens') AS INTEGER)) as completion_tokens,
             COALESCE(SUM(CAST(json_extract(uv.value, '$.cached_calls') AS INTEGER)), 0) as cached_calls,
             COALESCE(SUM(CAST(json_extract(uv.value, '$.cached_tokens') AS INTEGER)), 0) as cached_tokens
      FROM usage_summary u
      LEFT JOIN api_keys k ON u.api_key_id = k.id
      JOIN json_each(u.endpoints_data) uv
      WHERE u.date >= date('now', '-' || ? || ' days')
      GROUP BY u.api_key_id
      ORDER BY calls DESC
    `).bind(days),
    env.DB.prepare("SELECT COUNT(*) as count FROM api_keys WHERE enabled = 1"),
  ]);
  const batchRows = (r) => (r?.results || (r ? [r] : []));
  const dailyStats = batchRows(batchResults?.[0]);
  const modelStats = batchRows(batchResults?.[1]);
  const keyStats = batchRows(batchResults?.[2]);
  const activeKeys = batchRows(batchResults?.[3]);

  // ── Cost estimate (USD) ────────────────────────────────────────────────
  // Prices live on the alias row ($/1M: price_input=uncached input,
  // price_cached_input=cached input, price_output=output). Usage buckets
  // are keyed by the PUBLIC model name the caller used, so a bucket's
  // prices come from the alias whose name — or whose real model, via a
  // bare-name match — the bucket carries. Uncached input tokens =
  // prompt_tokens − cached_tokens (clamped ≥ 0); cached = cached_tokens.
  // Buckets with no matching price entry (real names never aliased,
  // playground, legacy) count as $0 and are flagged "unpriced" so a
  // missing price never masquerades as a measured zero.
  const priceByPublicName = new Map(); // public name as called -> {in, cached, out}
  const priceByRealModel = new Map();
  const bareToPrices = new Map();
  const setPriceKey = (map, key, val) => { if (key && !map.has(key)) map.set(key, val); };
  for (const p of priceRows) {
    const entry = {
      input: Number(p.price_input) || 0,
      cached: Number(p.price_cached_input) || 0,
      output: Number(p.price_output) || 0,
    };
    if (!entry.input && !entry.cached && !entry.output) continue;
    setPriceKey(priceByPublicName, p.alias, entry);
    setPriceKey(priceByRealModel, p.model, entry);
    const bare = bareModelId(p.model);
    if (bare) setPriceKey(bareToPrices, bare, entry);
  }
  const pricesForModel = (calledModel) => {
    if (!calledModel) return null;
    return priceByPublicName.get(calledModel)
      || priceByRealModel.get(calledModel)
      || bareToPrices.get(bareModelId(calledModel))
      || null;
  };
  const bucketCost = (prompt, cached, completion, prices) => {
    if (!prices) return { input_cost: 0, cached_cost: 0, output_cost: 0, total: 0, unpriced: true };
    const uncached = Math.max(0, (Number(prompt) || 0) - (Number(cached) || 0));
    const cachedTokens = Math.max(0, Number(cached) || 0);
    const outTokens = Math.max(0, Number(completion) || 0);
    const input_cost = (uncached / 1e6) * prices.input;
    const cached_cost = (cachedTokens / 1e6) * prices.cached;
    const output_cost = (outTokens / 1e6) * prices.output;
    return { input_cost, cached_cost, output_cost, total: input_cost + cached_cost + output_cost, unpriced: false };
  };

  // Calculate totals (costs fold in while mapping the per-model rows below)
  let totalCalls = 0, totalTokens = 0, totalPromptTokens = 0, totalCompletionTokens = 0;
  let totalCachedCalls = 0, totalCachedTokens = 0;
  let totalUncachedTokens = 0;
  let totalCost = 0, totalInputCost = 0, totalCachedCost = 0, totalOutputCost = 0;
  let unpricedCalls = 0;
  const maxDailyCalls = Math.max(...dailyStats.map(d => d.total_calls || 0), 1);

  const dailyBars = dailyStats.map(d => {
    const calls = d.total_calls || 0;
    const tokens = d.total_tokens || 0;
    const cachedCalls = d.cached_calls || 0;
    const cachedTokens = d.cached_tokens || 0;
    const normalCalls = Math.max(0, calls - cachedCalls);
    totalCalls += calls;
    totalTokens += tokens;
    totalPromptTokens += d.prompt_tokens || 0;
    totalCompletionTokens += d.completion_tokens || 0;
    totalCachedCalls += cachedCalls;
    totalCachedTokens += cachedTokens;
    const height = Math.max(2, (calls / maxDailyCalls) * 100);
    const cachedPct = calls > 0 ? (cachedCalls / calls) * 100 : 0;
    const normalPct = 100 - cachedPct;
    const dateShort = d.date ? d.date.substring(5) : '';
    return `<div class="chart-bar-wrap" title="${d.date}: ${calls} requests (${normalCalls.toLocaleString()} normal, ${cachedCalls.toLocaleString()} cached), ${tokens.toLocaleString()} tokens, ${cachedTokens.toLocaleString()} cached tokens">
      <div class="chart-bar" style="height:${height}%">
        <div style="height:${cachedPct}%;background:linear-gradient(180deg,#34d399,#059669)"></div>
        <div style="height:${normalPct}%;background:linear-gradient(180deg,var(--accent-blue),rgba(59,130,246,0.4))"></div>
      </div>
      <div class="chart-label">${dateShort}</div>
    </div>`;
  }).join('');

  const totalNormalCalls = Math.max(0, totalCalls - totalCachedCalls);
  const cachedCallPct = totalCalls > 0 ? ((totalCachedCalls / totalCalls) * 100).toFixed(1) : '0.0';
  const cachedTokenPct = totalPromptTokens > 0 ? ((totalCachedTokens / totalPromptTokens) * 100).toFixed(1) : '0.0';

  // Active keys count (4th statement of the batch above)
  const keyCount = activeKeys[0]?.count || 0;

  const modelRows = modelStats.map(m => {
    const [endpoint, ...modelParts] = (m.key || '').split(':');
    const model = modelParts.join(':') || 'unknown';
    const prices = pricesForModel(model);
    const cost = bucketCost(m.prompt_tokens || 0, m.cached_tokens || 0, m.completion_tokens || 0, prices);
    // Fold this row into the page totals (input split: uncached vs cached).
    totalUncachedTokens += Math.max(0, (m.prompt_tokens || 0) - (m.cached_tokens || 0));
    totalInputCost += cost.input_cost;
    totalCachedCost += cost.cached_cost;
    totalOutputCost += cost.output_cost;
    totalCost += cost.total;
    if (cost.unpriced) unpricedCalls += (m.calls || 0);
    const pct = totalCalls > 0 ? ((m.calls / totalCalls) * 100).toFixed(1) : 0;
    const mCachedCalls = m.cached_calls || 0;
    const mNormalCalls = Math.max(0, (m.calls || 0) - mCachedCalls);
    const uncached = Math.max(0, (m.prompt_tokens || 0) - (m.cached_tokens || 0));
    const unpricedBadge = cost.unpriced
      ? ` <span class="badge badge-amber" title="No price set for this model — set one on the Aliases page">unpriced</span>` : "";
    return `<tr>
      <td style="font-weight:500">${escapeHtml(model)}${unpricedBadge}</td>
      <td><span class="badge badge-slate">${escapeHtml(endpoint)}</span></td>
      <td style="text-align:center;font-weight:600">${m.calls}</td>
      <td class="mono" style="color:#ffcd7a" title="${mNormalCalls.toLocaleString()} normal calls">${mCachedCalls.toLocaleString()}</td>
      <td class="mono" style="color:#60a5fa">${(m.prompt_tokens || 0).toLocaleString()}</td>
      <td class="mono" style="color:#34d399" title="cached prompt tokens">${(m.cached_tokens || 0).toLocaleString()}</td>
      <td class="mono" style="color:#a78bfa">${(m.completion_tokens || 0).toLocaleString()}</td>
      <td class="mono" style="color:var(--text-secondary)">${(m.tokens || 0).toLocaleString()}</td>
      <td class="mono" title="Input $${cost.input_cost.toFixed(4)} · Cached input $${cost.cached_cost.toFixed(4)} · Output $${cost.output_cost.toFixed(4)}${cost.unpriced ? " (unpriced — $0)" : ""}">$${cost.total.toFixed(4)}<div style="font-size:10px;color:var(--text-muted)">in $${cost.input_cost.toFixed(4)} · cache $${cost.cached_cost.toFixed(4)} · out $${cost.output_cost.toFixed(4)}</div></td>
      <td>
        <div style="display:flex;align-items:center;gap:8px">
          <div style="flex:1;height:6px;background:rgba(255,255,255,0.05);border-radius:3px;overflow:hidden">
            <div style="width:${pct}%;height:100%;background:var(--accent-blue);border-radius:3px"></div>
          </div>
          <span style="font-size:11px;color:var(--text-muted);min-width:40px">${pct}%</span>
        </div>
      </td>
    </tr>`;
  }).join('');

  // Per-key cost: the keyStats query aggregates across models, so an exact
  // per-model split isn't available there — estimate from the key's own
  // token totals blended by the overall price mix is wrong; instead sum the
  // per-model costs weighted by each key's share is not derivable. Cost is a
  // per-MODEL concept (prices are per alias), so the By-Key table shows
  // tokens only; the cost split lives in By Model + the stat cards.
  const keyRows = keyStats.map(k => `<tr>
    <td style="font-weight:500">${escapeHtml(k.key_name)}</td>
    <td style="text-align:center;font-weight:600">${k.calls}</td>
    <td class="mono" style="color:#ffcd7a" title="${Math.max(0, (k.calls || 0) - (k.cached_calls || 0)).toLocaleString()} normal calls">${(k.cached_calls || 0).toLocaleString()}</td>
    <td class="mono" style="color:#60a5fa">${(k.prompt_tokens || 0).toLocaleString()}</td>
    <td class="mono" style="color:#34d399" title="cached prompt tokens">${(k.cached_tokens || 0).toLocaleString()}</td>
    <td class="mono" style="color:#a78bfa">${(k.completion_tokens || 0).toLocaleString()}</td>
    <td class="mono" style="color:var(--text-secondary)">${(k.tokens || 0).toLocaleString()}</td>
  </tr>`).join('');

  const content = `
    <div class="page-header">
      <div class="page-header-left">
        <h2>Analytics</h2>
        <p>Usage metrics and consumption insights</p>
      </div>
      <div class="page-header-actions">
        <a href="?days=7" class="btn btn-sm ${days === 7 ? 'btn-primary' : 'btn-secondary'}">7 Days</a>
        <a href="?days=30" class="btn btn-sm ${days === 30 ? 'btn-primary' : 'btn-secondary'}">30 Days</a>
      </div>
    </div>

    <div class="stat-grid">
      <div class="stat-card blue">
        <div class="label">Total Requests</div>
        <div class="value">${totalCalls.toLocaleString()}</div>
        <div class="sub">Last ${days} days</div>
      </div>
      <div class="stat-card slate">
        <div class="label">Normal Calls</div>
        <div class="value">${totalNormalCalls.toLocaleString()}</div>
        <div class="sub">No cached prompt tokens</div>
      </div>
      <div class="stat-card green">
        <div class="label">Cached Calls</div>
        <div class="value">${totalCachedCalls.toLocaleString()}</div>
        <div class="sub">${cachedCallPct}% of requests</div>
      </div>
      <div class="stat-card green">
        <div class="label">Cached Tokens</div>
        <div class="value">${totalCachedTokens.toLocaleString()}</div>
        <div class="sub">${cachedTokenPct}% of input tokens</div>
      </div>
      <div class="stat-card cyan">
        <div class="label">Total Tokens</div>
        <div class="value">${totalTokens.toLocaleString()}</div>
      </div>
      <div class="stat-card orange">
        <div class="label">Input Tokens</div>
        <div class="value">${totalPromptTokens.toLocaleString()}</div>
        <div class="sub">Prompt / Context</div>
      </div>
      <div class="stat-card purple">
        <div class="label">Output Tokens</div>
        <div class="value">${totalCompletionTokens.toLocaleString()}</div>
        <div class="sub">Generated</div>
      </div>
      <div class="stat-card cyan">
        <div class="label">Active Keys</div>
        <div class="value">${keyCount}</div>
      </div>
      <div class="stat-card slate">
        <div class="label">Models Used</div>
        <div class="value">${modelStats.length}</div>
      </div>
    </div>

    <!-- Cost estimate (per-alias prices, $/1M tokens) -->
    <div style="background:var(--bg-card);border:1px solid var(--border-subtle);border-radius:var(--radius);padding:20px 24px;margin-bottom:24px">
      <div style="display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:8px;margin-bottom:12px">
        <h3 style="font-size:14px;font-weight:600;color:var(--text-primary);margin:0">Estimated Cost <span style="font-size:11px;font-weight:500;color:var(--text-muted)">— from per-alias prices on the <a href="/admin/aliases" style="color:var(--accent-blue)">Aliases</a> page</span></h3>
        <span style="font-size:12px;color:var(--text-muted)">Last ${days} days</span>
      </div>
      <div style="display:flex;gap:28px;flex-wrap:wrap">
        <div>
          <div style="font-size:11px;color:var(--text-muted)">TOTAL</div>
          <div style="font-size:26px;font-weight:700;color:var(--text-primary)">${fmtUsd(totalCost)}</div>
          ${unpricedCalls > 0 ? `<div style="font-size:11px;color:#f59e0b">${unpricedCalls.toLocaleString()} calls unpriced (no price set) — counted $0</div>` : ""}
        </div>
        <div>
          <div style="font-size:11px;color:var(--text-muted)">INPUT (UNCACHED)</div>
          <div style="font-size:18px;font-weight:600">${fmtUsd(totalInputCost)}</div>
          <div style="font-size:11px;color:var(--text-muted)">${totalUncachedTokens.toLocaleString()} tokens</div>
        </div>
        <div>
          <div style="font-size:11px;color:var(--text-muted)">CACHED INPUT</div>
          <div style="font-size:18px;font-weight:600;color:#34d399">${fmtUsd(totalCachedCost)}</div>
          <div style="font-size:11px;color:var(--text-muted)">${totalCachedTokens.toLocaleString()} tokens</div>
        </div>
        <div>
          <div style="font-size:11px;color:var(--text-muted)">OUTPUT</div>
          <div style="font-size:18px;font-weight:600;color:#a78bfa">${fmtUsd(totalOutputCost)}</div>
          <div style="font-size:11px;color:var(--text-muted)">${totalCompletionTokens.toLocaleString()} tokens</div>
        </div>
        <div>
          <div style="font-size:11px;color:var(--text-muted)">INPUT SPLIT</div>
          <div style="font-size:18px;font-weight:600">${totalPromptTokens.toLocaleString()} <span style="font-size:12px;color:var(--text-muted)">total in</span></div>
          <div style="font-size:11px;color:var(--text-muted)">${totalUncachedTokens.toLocaleString()} uncached · ${totalCachedTokens.toLocaleString()} cached (${cachedTokenPct}%)</div>
        </div>
      </div>
    </div>

    <!-- Daily Usage Chart -->
    <div style="background:var(--bg-card);border:1px solid var(--border-subtle);border-radius:var(--radius);padding:24px;margin-bottom:24px">
      <h3 style="font-size:14px;font-weight:600;margin-bottom:20px;color:var(--text-primary)">Daily Requests <span style="font-size:11px;font-weight:500;color:var(--text-muted)">— <span style="color:#34d399">■ cached</span> · <span style="color:#60a5fa">■ normal</span></span></h3>
      <div class="chart-container">
        ${dailyStats.length === 0
          ? '<div style="text-align:center;padding:40px;color:var(--text-muted)">No data for this period</div>'
          : `<div class="chart-grid">
              <div class="chart-y-axis">
                <span>${maxDailyCalls}</span>
                <span>${Math.floor(maxDailyCalls / 2)}</span>
                <span>0</span>
              </div>
              <div class="chart-bars">${dailyBars}</div>
            </div>`
        }
      </div>
    </div>

    <div class="split-2">
      <!-- Per-Model Breakdown -->
      <div style="background:var(--bg-card);border:1px solid var(--border-subtle);border-radius:var(--radius);overflow:hidden">
        <div style="padding:16px 20px;border-bottom:1px solid var(--border-subtle)">
          <h3 style="font-size:14px;font-weight:600;color:var(--text-primary)">By Model</h3>
        </div>
        <div class="table-scroll">
          <table>
            <thead>
              <tr><th>Model</th><th>Endpoint</th><th style="text-align:center">Calls</th><th style="text-align:center" title="Calls served with cached prompt tokens">Cached calls</th><th>Input</th><th title="Prompt tokens served from provider cache">Cached tokens</th><th>Output</th><th>Total</th><th title="Estimated cost from alias prices: uncached input × input price + cached input × cached price + output × output price ($/1M)">Est. cost</th><th>Share</th></tr>
            </thead>
            <tbody>
              ${modelRows || '<tr><td colspan="10" style="text-align:center;padding:20px;color:var(--text-muted)">No data</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>

      <!-- Per-Key Breakdown -->
      <div style="background:var(--bg-card);border:1px solid var(--border-subtle);border-radius:var(--radius);overflow:hidden">
        <div style="padding:16px 20px;border-bottom:1px solid var(--border-subtle)">
          <h3 style="font-size:14px;font-weight:600;color:var(--text-primary)">By API Key</h3>
        </div>
        <div class="table-scroll">
          <table>
            <thead>
              <tr><th>Key Name</th><th style="text-align:center">Calls</th><th style="text-align:center" title="Calls served with cached prompt tokens">Cached calls</th><th>Input</th><th title="Prompt tokens served from provider cache">Cached tokens</th><th>Output</th><th>Total</th></tr>
            </thead>
            <tbody>
              ${keyRows || '<tr><td colspan="7" style="text-align:center;padding:20px;color:var(--text-muted)">No data</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <style>
      .chart-container{position:relative}
      .chart-grid{display:flex;gap:12px;height:200px;align-items:stretch}
      .chart-y-axis{display:flex;flex-direction:column;justify-content:space-between;font-size:10px;color:var(--text-muted);text-align:right;min-width:30px;padding-bottom:24px}
      .chart-bars{flex:1;display:flex;align-items:flex-end;gap:4px;padding-bottom:24px}
      .chart-bar-wrap{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;height:100%;min-width:0}
      .chart-bar{width:100%;background:linear-gradient(180deg,var(--accent-blue),rgba(59,130,246,0.4));border-radius:4px 4px 0 0;transition:var(--transition);min-height:2px}
      .chart-bar:hover{background:linear-gradient(180deg,var(--accent-purple),rgba(139,92,246,0.6));box-shadow:0 0 12px rgba(59,130,246,0.3)}
      .chart-label{font-size:9px;color:var(--text-muted);margin-top:8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%;text-align:center}
    </style>
  `;

  return new Response(adminLayout("Analytics", "analytics", content), {
    headers: { "Content-Type": "text/html; charset=UTF-8" }
  });
}

// ─── Admin: Health Tab ───────────────────────────────────────────────────

async function renderAdminHealth(env) {
  const { results: customProviders } = await env.DB.prepare(
    "SELECT * FROM custom_providers ORDER BY enabled ASC, name ASC"
  ).all();

  const total = customProviders ? customProviders.length : 0;
  const active = customProviders ? customProviders.filter(p => p.enabled === 1).length : 0;
  const disabledCount = customProviders ? customProviders.filter(p => p.enabled === 0).length : 0;

  // Calculate total tokens
  let totalTokens = 0;
  let activeTokens = 0;
  (customProviders || []).forEach(p => {
    const tokens = parseTokens(p.tokens);
    totalTokens += tokens.length;
    activeTokens += tokens.filter(t => t.enabled).length;
  });

  const providerRows = (customProviders || []).map(p => {
    const tokens = parseTokens(p.tokens);
    const models = JSON.parse(p.fetched_models || "[]");
    const modelCount = Array.isArray(models) ? models.length : 0;
    const enabledTokens = tokens.filter(t => t.enabled).length;

    let statusBadge;
    if (!p.enabled) statusBadge = '<span class="badge badge-slate">Disabled</span>';
    else statusBadge = '<span class="badge badge-green">Active</span>';

    return `<tr style="${p.enabled ? '' : 'opacity:0.5;'}">
      <td style="font-weight:600">${escapeHtml(p.name)}</td>
      <td class="mono" style="color:var(--text-secondary);font-size:12px">${escapeHtml(p.base_url)}</td>
      <td>${statusBadge}</td>
      <td style="text-align:center;font-weight:600">${modelCount}</td>
      <td style="text-align:center;font-weight:600;color:${enabledTokens > 0 ? 'var(--accent-green)' : 'var(--text-muted)'}">${enabledTokens}/${tokens.length}</td>
    </tr>`;
  }).join("");

  const content = `
    <div class="page-header">
      <div class="page-header-left">
        <h2>Health Monitor</h2>
        <p>Provider status and routing health</p>
      </div>
    </div>

    <div class="stat-grid">
      <div class="stat-card cyan">
        <div class="label">Total Providers</div>
        <div class="value">${total}</div>
      </div>
      <div class="stat-card green">
        <div class="label">Active</div>
        <div class="value">${active}</div>
      </div>
      <div class="stat-card amber">
        <div class="label">Disabled</div>
        <div class="value">${disabledCount}</div>
      </div>
      <div class="stat-card purple">
        <div class="label">API Tokens</div>
        <div class="value">${activeTokens}</div>
        <div class="sub">of ${totalTokens} total</div>
      </div>
    </div>

    <div class="table-wrap">
      <div class="table-scroll">
        <table>
          <thead>
            <tr><th>Provider</th><th>Base URL</th><th>Status</th><th style="text-align:center">Models</th><th style="text-align:center">Tokens</th></tr>
          </thead>
          <tbody>${providerRows || '<tr><td colspan="5" style="text-align:center;padding:40px;color:var(--text-muted)">No providers configured</td></tr>'}</tbody>
        </table>
      </div>
    </div>
  `;

  return new Response(adminLayout("Health", "health", content), {
    headers: { "Content-Type": "text/html; charset=UTF-8" }
  });
}

// ─── Admin: Providers Tab ────────────────────────────────────────────────

// Generate a URL-safe slug from provider name for model ID prefixing
// e.g. "My OpenAI Proxy" -> "my-openai-proxy", "CloudFlare" -> "cloudflare"
function providerSlug(name) {
  return (name || "provider")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .substring(0, 32) || "provider";
}

// ─── Provider logos ────────────────────────────────────────────────────
// Every catalog provider shows its own real logo: the official favicon of
// the provider's own website (64px, via Google's favicon cache). If the
// logo fails to load (offline, blocked, unknown domain) the <img> removes
// itself and the letter badge underneath shows through, so a card never
// renders empty.
function providerLogoDomain(website, baseUrl) {
  const hostOf = (u) => {
    try {
      const h = new URL(u).hostname.replace(/^www\./i, "").toLowerCase();
      return /^[a-z0-9.-]+$/i.test(h) ? h : "";
    } catch { return ""; }
  };
  // Reduce console/API subdomains to the registrable domain so the logo
  // matches the brand (console.groq.com -> groq.com, aistudio.google.com
  // -> google.com). Multi-part public suffixes (com.cn, co.uk, ...) keep
  // one extra label.
  const regDomain = (h) => {
    if (!h) return "";
    const multi = ["co.uk", "com.cn", "net.cn", "org.cn", "gov.cn", "com.au", "co.jp", "co.kr", "ac.cn"];
    const parts = h.split(".");
    if (parts.length <= 2) return h;
    if (multi.includes(parts.slice(-2).join("."))) return parts.slice(-3).join(".");
    return parts.slice(-2).join(".");
  };
  return regDomain(hostOf(website) || hostOf(baseUrl));
}

function providerLogoUrl(domain) {
  return "https://www.google.com/s2/favicons?domain=" + encodeURIComponent(domain) + "&sz=64";
}

// Catalog entry behind a saved provider (exact base URL first, else slug).
function catalogForProvider(slug, baseUrl) {
  return PROVIDER_CATALOG.find(c => c.baseUrl === baseUrl || c.slug === slug) || null;
}

// Logo for a catalog card (p = catalog entry). White mat + brand border,
// letter badge underneath as the load-failure fallback.
function catalogLogoHTML(p) {
  const domain = providerLogoDomain(p.website, p.baseUrl);
  const fallback = `<span style="color:${p.color};font-weight:800;font-size:${p.letter.length > 2 ? "11" : "14"}px">${p.letter}</span>`;
  if (!domain) return fallback;
  return `${fallback}<img src="${providerLogoUrl(domain)}" alt="${escapeHtml(p.name)} logo" loading="lazy" style="width:100%;height:100%;object-fit:contain;position:absolute;inset:0;background:#fff;padding:5px;" onerror="this.remove()">`;
}

// Logo for a saved "Your Providers" card (p = DB row, slug = its slug).
// Catalog match first (exact logo), else the hostname of its own base URL.
function customProviderLogoHTML(p, slug) {
  const cat = catalogForProvider(slug, p.base_url);
  const color = cat ? cat.color : "#38bdf8";
  const letters = escapeHtml((p.name || "?").trim().slice(0, 2).toUpperCase() || "?");
  const domain = providerLogoDomain(cat ? cat.website : "", p.base_url);
  const fallback = `<span style="color:${color};font-weight:800;font-size:16px">${cat ? cat.letter : letters}</span>`;
  if (!domain) return fallback;
  return `${fallback}<img src="${providerLogoUrl(domain)}" alt="" loading="lazy" style="width:100%;height:100%;object-fit:contain;position:absolute;inset:0;background:#fff;padding:6px;" onerror="this.remove()">`;
}

// Escape values that originate outside the worker (upstream error text, ...)
// before interpolating them into admin HTML.
function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Every admin page is a view of live DB state — a provider can be toggled off
// between two loads — so a cached copy is always wrong.
function noStore(response) {
  if (response && response.headers) response.headers.set("Cache-Control", "no-store");
  return response;
}

function parseTokens(tokensRaw) {
  try {
    const arr = JSON.parse(tokensRaw || "[]");
    if (!Array.isArray(arr)) return [];
    return arr.map(t => {
      if (typeof t === "string") return { value: t, enabled: true, name: "", extras: {}, tpm: 0, tpd: 0 };
      return {
        value: t.value || "",
        enabled: t.enabled !== false,
        name: t.name || "",
        extras: parseTokenExtras(t.extras),
        tpm: normalizeLimit(t.tpm),
        tpd: normalizeLimit(t.tpd),
      };
    });
  } catch (e) { return []; }
}

// Companion credential values stored beside a token (account id, GroupId, ...).
// Only non-empty strings survive, so a field the admin left blank reads as "not
// set" and the required-field check can catch it.
function parseTokenExtras(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const extras = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === null || value === undefined) continue;
    const text = String(value).trim();
    if (text) extras[key] = text;
  }
  return extras;
}

function tokensToJSON(tokens) {
  return JSON.stringify(tokens.map(t => {
    const out = { value: t.value, enabled: t.enabled, name: t.name || "" };
    const extras = parseTokenExtras(t.extras);
    if (Object.keys(extras).length) out.extras = extras;
    const tpm = normalizeLimit(t.tpm);
    if (tpm > 0) out.tpm = tpm;
    const tpd = normalizeLimit(t.tpd);
    if (tpd > 0) out.tpd = tpd;
    return out;
  }));
}

// ─── Credential Fields ───────────────────────────────────────────────────
// A token is not always enough on its own. Cloudflare Workers AI carries the
// account id in the URL path, MiniMax wants a GroupId query parameter, Modal
// authenticates with a Modal-Key/Modal-Secret header pair. Those companions
// differ per key, so each one is stored beside its token (token.extras) instead
// of being baked into the provider's base_url — which is what lets a single
// provider row round-robin across several accounts.
//
// A provider declares what it needs in `credential_fields`. Each entry says
// where the value goes:
//   target "url"    — replaces {key} in base_url
//   target "query"  — appended to the URL as name=value
//   target "header" — sent as the HTTP header `name`
// `auth_style` covers the other axis — where the token itself goes, since
// providers disagree (Azure wants `api-key`, Modal wants `Modal-Key`, Baidu a
// query parameter):
//   "bearer" (default) | "x-api-key" | "api-key" | "header:<Name>" |
//   "query:<param>" | "none"
const CREDENTIAL_FIELD_TARGETS = ["url", "query", "header"];

function normalizeCredentialField(field) {
  const key = String(field?.key || "").trim();
  const target = CREDENTIAL_FIELD_TARGETS.includes(field?.target) ? field.target : "url";
  return {
    key,
    label: String(field?.label || "").trim() || key,
    placeholder: String(field?.placeholder || "").trim(),
    target,
    // Header name, or query-parameter name for target "query". The wire name is
    // explicit rather than derived from the key because providers disagree about
    // casing (MiniMax wants GroupId, not group_id).
    name: String(field?.name || field?.header || key).trim(),
    required: field?.required !== false,
    secret: field?.secret === true,
  };
}

function parseCredentialFields(raw) {
  let arr;
  try { arr = JSON.parse(raw || "[]"); } catch (e) { return []; }
  if (!Array.isArray(arr)) return [];
  return arr
    .map(f => normalizeCredentialField(typeof f === "string" ? { key: f } : f))
    .filter(f => f.key);
}

function credentialFieldsToJSON(fields) {
  return JSON.stringify(parseCredentialFields(JSON.stringify(fields || [])));
}

// The Edit Provider modal posts one declaration per line:
//   key | Label | url|query|header | Wire-Name | optional,secret
// Only `key` is required — the rest default to the key itself, `url`, and a
// required, non-secret field. This is the escape hatch that lets any custom
// provider use companion credentials, not just the ones in the catalog.
function parseCredentialFieldsForm(text) {
  return String(text || "")
    .split("\n")
    .map(line => line.trim())
    .filter(line => line && !line.startsWith("#"))
    .map(line => {
      const [key, label, target, name, flags] = line.split("|").map(part => (part || "").trim());
      const flagList = String(flags || "").toLowerCase().split(",").map(f => f.trim());
      return normalizeCredentialField({
        key, label, target, name,
        required: !flagList.includes("optional"),
        secret: flagList.includes("secret"),
      });
    })
    .filter(f => f.key);
}

function credentialFieldsToForm(fields) {
  return parseCredentialFields(fields).map(f => {
    const flags = [!f.required && "optional", f.secret && "secret"].filter(Boolean).join(",");
    return [f.key, f.label, f.target, f.name, flags].join(" | ");
  }).join("\n");
}

// Bulk credential textarea → token records. With no declared fields each line is
// just a token, so the original paste-your-keys behaviour is unchanged. With
// them, a line is pipe-separated and each column after the first fills one
// declared field, in declaration order: `token | account_id | ...`.
function parseBulkTokens(text, fields) {
  const declared = fields || [];
  const tokens = [];
  const lines = String(text || "").split("\n").map(l => l.trim()).filter(l => l.length > 0);

  for (let i = 0; i < lines.length; i++) {
    const parts = lines[i].split("|").map(p => p.trim());
    const value = parts[0];
    if (!value) continue;
    if (parts.length > declared.length + 1) {
      const shape = ["token", ...declared.map(f => f.key)].join(" | ");
      return { error: `Line ${i + 1} has ${parts.length} columns; expected ${declared.length + 1}: ${shape}` };
    }
    const extras = {};
    for (let f = 0; f < declared.length; f++) {
      const filled = parts[f + 1] || "";
      // Reject rather than store a credential that cannot serve a request —
      // otherwise it is silently skipped at routing time as "no usable token".
      if (!filled && declared[f].required) {
        return { error: `Line ${i + 1} is missing required column "${declared[f].key}"` };
      }
      if (filled) extras[declared[f].key] = filled;
    }
    tokens.push({ value, enabled: true, name: "", extras });
  }
  return { tokens };
}

// Which {placeholders} does this provider's base_url still expect after the
// token's companions are applied? Turns "the request went to a host literally
// named {account_id}" into an error that names the missing field.
function unfilledCredentialFields(provider, token) {
  const extras = token?.extras || {};
  return (String(provider?.base_url || "").match(/\{([a-zA-Z0-9_.-]+)\}/g) || [])
    .map(m => m.slice(1, -1))
    .filter(key => !extras[key]);
}

// A token missing a required companion cannot serve a request, so it must never
// be picked ahead of a complete one.
function tokenUsable(token, fields) {
  if (!token || !token.value) return false;
  const extras = token.extras || {};
  return (fields || []).every(f => !f.required || extras[f.key]);
}

function authHeaderName(style) {
  if (!style || style === "bearer") return "Authorization";
  if (style === "x-api-key") return "x-api-key";
  if (style === "api-key") return "api-key";
  if (style.startsWith("header:")) return style.slice(7).trim() || null;
  return null;
}

// One provider + one of its tokens → the URL, headers and query parameters an
// upstream call needs. The single place credentials become a request.
//
// Query parameters are returned separately rather than glued onto `url`: callers
// compose the request path afterwards, and a `?GroupId=…` already on the end
// would stop the path join from recognising a trailing `/v1`.
function resolveCredentialTarget(provider, token, baseUrl) {
  const fields = parseCredentialFields(provider?.credential_fields);
  const extras = token?.extras || {};
  let url = String(baseUrl ?? provider?.base_url ?? "");
  const headers = {};
  const query = [];

  for (const field of fields) {
    const value = extras[field.key];
    if (!value) continue;
    if (field.target === "query") query.push([field.name, value]);
    else if (field.target === "header") headers[field.name] = value;
    else url = url.split(`{${field.key}}`).join(encodeURIComponent(value));
  }

  const style = provider?.auth_style || "bearer";
  if (token?.value && style !== "none") {
    if (style.startsWith("query:")) {
      query.push([style.slice(6).trim(), token.value]);
    } else {
      const name = authHeaderName(style);
      if (name) headers[name] = name === "Authorization" ? `Bearer ${token.value}` : token.value;
    }
  }

  return { url, headers, query: query.filter(([name]) => name) };
}

// Append a credential's query parameters to an already-composed URL.
function appendCredentialQuery(url, credential) {
  if (!credential?.query?.length) return url;
  const queryString = credential.query
    .map(([name, value]) => encodeURIComponent(name) + "=" + encodeURIComponent(value))
    .join("&");
  return url + (url.includes("?") ? "&" : "?") + queryString;
}

// The headers carrying the CALLER's gateway key. These must never travel
// upstream: the provider should see its own credentials, and a leftover
// `Authorization: Bearer sk-<gateway>` would both leak the gateway key and sit
// alongside the `api-key` header on providers that only accept the latter.
const INBOUND_AUTH_HEADERS = ["authorization", "x-api-key", "x-goog-api-key"];

function stripInboundAuth(headers) {
  if (headers instanceof Headers) {
    for (const name of INBOUND_AUTH_HEADERS) headers.delete(name);
    return headers;
  }
  for (const key of Object.keys(headers)) {
    if (INBOUND_AUTH_HEADERS.includes(key.toLowerCase())) delete headers[key];
  }
  return headers;
}

function applyCredentialHeaders(headers, credential) {
  stripInboundAuth(headers);
  for (const [name, value] of Object.entries(credential.headers)) {
    if (headers instanceof Headers) headers.set(name, value);
    else headers[name] = value;
  }
  return headers;
}

// ─── Token Selection Strategy ────────────────────────────────────────────
// In-memory round-robin counters (per-isolate, reset on cold start — acceptable for CF Workers)
const _roundRobinCounters = {};

async function selectToken(tokens, strategy, providerId, env, fields) {
  // Filter to enabled tokens, preserving original indices for least-used tracking.
  // Tokens missing a required companion credential are excluded too — picking one
  // would only produce a request that cannot succeed.
  let enabledTokens = tokens
    .map((t, i) => ({ ...t, _originalIndex: i }))
    .filter(t => t.enabled && tokenUsable(t, fields));

  if (enabledTokens.length === 0) return null;

  // Per-token token quotas: a token at or over its TPM/TPD limit is skipped
  // so another token on the same provider can serve the request. When every
  // token is exhausted this returns null and the caller reports the provider
  // as quota-exhausted instead of silently overshooting the limit.
  if (enabledTokens.some(t => normalizeLimit(t.tpm) > 0 || normalizeLimit(t.tpd) > 0)) {
    // One batch for every candidate token's minute+day usage (was two
    // sequential queries per token, fanned out with Promise.all — N tokens
    // cost 2N round-trips). A batch failure degrades to "unused" per token,
    // exactly as the old per-token catch did.
    const usageByIndex = {};
    try {
      const minuteKey = utcMinuteKey();
      const dayKey = utcDateKey();
      const stmts = [];
      const slots = []; // [kind, tokenIndex] per statement, in order
      for (const t of enabledTokens) {
        const ui = t._originalIndex;
        if (normalizeLimit(t.tpm) > 0) {
          stmts.push(env.DB.prepare(
            "SELECT total_tokens FROM token_minute_usage WHERE provider_id = ? AND token_index = ? AND minute = ?"
          ).bind(providerId, ui, minuteKey));
          slots.push(["minute", ui]);
        }
        if (normalizeLimit(t.tpd) > 0) {
          stmts.push(env.DB.prepare(
            "SELECT total_tokens FROM token_daily_usage WHERE provider_id = ? AND token_index = ? AND date = ?"
          ).bind(providerId, ui, dayKey));
          slots.push(["day", ui]);
        }
      }
      if (stmts.length) {
        const results = await env.DB.batch(stmts);
        for (let i = 0; i < slots.length; i++) {
          const [kind, ui] = slots[i];
          const slot = usageByIndex[ui] || (usageByIndex[ui] = { minute_tokens: 0, day_tokens: 0 });
          const r = results?.[i];
          const rows = r?.results || (r ? [r] : []);
          const total = rows?.[0]?.total_tokens;
          if (kind === "minute" && total != null) slot.minute_tokens = total || 0;
          if (kind === "day" && total != null) slot.day_tokens = total || 0;
        }
      }
    } catch (e) { /* quota tables not ready — treat as unused, same as before */ }
    enabledTokens = enabledTokens.filter(t => {
      const usage = usageByIndex[t._originalIndex] || { minute_tokens: 0, day_tokens: 0 };
      if (normalizeLimit(t.tpm) > 0 && usage.minute_tokens >= normalizeLimit(t.tpm)) return false;
      if (normalizeLimit(t.tpd) > 0 && usage.day_tokens >= normalizeLimit(t.tpd)) return false;
      return true;
    });
    if (enabledTokens.length === 0) return null;
  }

  if (enabledTokens.length === 1) return enabledTokens[0];

  switch (strategy) {
    case 'round-robin': {
      const counter = (_roundRobinCounters[providerId] || 0);
      const idx = counter % enabledTokens.length;
      _roundRobinCounters[providerId] = counter + 1;
      return enabledTokens[idx];
    }
    case 'random': {
      const idx = Math.floor(Math.random() * enabledTokens.length);
      return enabledTokens[idx];
    }
    case 'least-used': {
      try {
        const { results } = await env.DB.prepare(
          "SELECT token_index, calls FROM token_usage WHERE provider_id = ?"
        ).bind(providerId).all();
        const usageMap = {};
        (results || []).forEach(r => { usageMap[r.token_index] = r.calls || 0; });

        let minCalls = Infinity;
        let bestTokens = [];
        for (const t of enabledTokens) {
          const calls = usageMap[t._originalIndex] || 0;
          if (calls < minCalls) {
            minCalls = calls;
            bestTokens = [t];
          } else if (calls === minCalls) {
            bestTokens.push(t);
          }
        }
        return bestTokens[Math.floor(Math.random() * bestTokens.length)];
      } catch (e) {
        return enabledTokens[Math.floor(Math.random() * enabledTokens.length)];
      }
    }
    case 'sequential':
    default:
      return enabledTokens[0];
  }
}

// ─── Token failover ordering ─────────────────────────────────────────────
// selectToken() picks ONE token; the failover chain needs EVERY usable
// token of a provider, ordered so the strategy's first pick still leads
// (round-robin/random/least-used balance the first hit, the rest are the
// fallback order). Quota-exhausted and circuit-broken tokens are excluded;
// if that leaves nothing, the ordered remainder is returned anyway so the
// caller reports quota/credential failure instead of an empty pool.
const TOKEN_CIRCUIT_COOLDOWN_MS = 60000;
const _tokenCircuit = new Map(); // `${providerId}:${tokenIndex}` -> until ms

function tokenCircuitKey(providerId, tokenIndex) {
  return `${providerId}:${tokenIndex}`;
}

function tokenCircuitOpen(providerId, tokenIndex) {
  if (providerId == null || tokenIndex == null) return false;
  const until = _tokenCircuit.get(tokenCircuitKey(providerId, tokenIndex)) || 0;
  if (!until) return false;
  if (Date.now() < until) return true;
  _tokenCircuit.delete(tokenCircuitKey(providerId, tokenIndex));
  return false;
}

function tokenCircuitTrip(providerId, tokenIndex) {
  if (providerId == null || tokenIndex == null) return;
  _tokenCircuit.set(tokenCircuitKey(providerId, tokenIndex), Date.now() + TOKEN_CIRCUIT_COOLDOWN_MS);
}

function tokenCircuitReset(providerId, tokenIndex) {
  if (providerId == null || tokenIndex == null) return;
  _tokenCircuit.delete(tokenCircuitKey(providerId, tokenIndex));
}

async function orderedProviderTokens(provider, env) {
  const fields = parseCredentialFields(provider.credential_fields);
  const tokens = parseTokens(provider.tokens);
  let enabledTokens = tokens
    .map((t, i) => ({ ...t, _originalIndex: i }))
    .filter(t => t.enabled && tokenUsable(t, fields));
  if (!enabledTokens.length) return { tokens: [], fields };

  // Quota filter (one batch for all candidates, same as selectToken).
  if (enabledTokens.some(t => normalizeLimit(t.tpm) > 0 || normalizeLimit(t.tpd) > 0)) {
    const usageByIndex = {};
    try {
      const minuteKey = utcMinuteKey();
      const dayKey = utcDateKey();
      const stmts = []; const slots = [];
      for (const t of enabledTokens) {
        const ui = t._originalIndex;
        if (normalizeLimit(t.tpm) > 0) { stmts.push(env.DB.prepare("SELECT total_tokens FROM token_minute_usage WHERE provider_id = ? AND token_index = ? AND minute = ?").bind(provider.id, ui, minuteKey)); slots.push(["minute", ui]); }
        if (normalizeLimit(t.tpd) > 0) { stmts.push(env.DB.prepare("SELECT total_tokens FROM token_daily_usage WHERE provider_id = ? AND token_index = ? AND date = ?").bind(provider.id, ui, dayKey)); slots.push(["day", ui]); }
      }
      if (stmts.length) {
        const results = await env.DB.batch(stmts);
        for (let i = 0; i < slots.length; i++) {
          const [kind, ui] = slots[i];
          const slot = usageByIndex[ui] || (usageByIndex[ui] = { minute_tokens: 0, day_tokens: 0 });
          const r = results?.[i];
          const rows = r?.results || (r ? [r] : []);
          const total = rows?.[0]?.total_tokens;
          if (kind === "minute" && total != null) slot.minute_tokens = total || 0;
          if (kind === "day" && total != null) slot.day_tokens = total || 0;
        }
      }
    } catch (e) { /* quota tables not ready — treat as unused */ }
    const usable = enabledTokens.filter(t => {
      const u = usageByIndex[t._originalIndex] || { minute_tokens: 0, day_tokens: 0 };
      if (normalizeLimit(t.tpm) > 0 && u.minute_tokens >= normalizeLimit(t.tpm)) return false;
      if (normalizeLimit(t.tpd) > 0 && u.day_tokens >= normalizeLimit(t.tpd)) return false;
      return true;
    });
    // Every token quota-exhausted: empty chain so the caller reports the
    // provider's quota failure (429) instead of overshooting the limit.
    // (A batch failure above keeps usageByIndex empty -> all usable, which
    // is the pre-existing degrade-to-unused behavior.)
    if (usable.length === 0 && Object.keys(usageByIndex).length > 0) {
      return { tokens: [], fields, quotaExhausted: true };
    }
    if (usable.length) enabledTokens = usable;
  }

  // Order: strategy's pick first, then the rest in strategy order.
  const strategy = provider.token_selection || "round-robin";
  let ordered;
  if (strategy === "least-used") {
    let callsByIndex = {};
    try {
      const { results } = await env.DB.prepare("SELECT token_index, calls FROM token_usage WHERE provider_id = ?").bind(provider.id).all();
      for (const r of (results || [])) callsByIndex[r.token_index] = r.calls || 0;
    } catch (e) { /* fall back to listed order */ }
    ordered = [...enabledTokens].sort((a, b) => (callsByIndex[a._originalIndex] || 0) - (callsByIndex[b._originalIndex] || 0));
  } else if (strategy === "random") {
    ordered = [...enabledTokens];
    for (let i = ordered.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [ordered[i], ordered[j]] = [ordered[j], ordered[i]];
    }
  } else if (strategy === "round-robin") {
    const counter = (_roundRobinCounters[provider.id] || 0);
    _roundRobinCounters[provider.id] = counter + 1;
    const start = enabledTokens.length ? counter % enabledTokens.length : 0;
    ordered = [...enabledTokens.slice(start), ...enabledTokens.slice(0, start)];
  } else {
    ordered = enabledTokens; // sequential
  }

  // Circuit-broken tokens go last (still tried if everything else fails).
  const healthy = ordered.filter(t => !tokenCircuitOpen(provider.id, t._originalIndex));
  const broken = ordered.filter(t => tokenCircuitOpen(provider.id, t._originalIndex));
  return { tokens: [...healthy, ...broken], fields };
}

// Every usable token of a provider as a failover target chain (in order).
// Empty when the provider has no usable token at all.
async function selectProviderTargets(provider, env, extra) {
  const { tokens, quotaExhausted } = await orderedProviderTokens(provider, env);
  const targets = tokens.map(t => buildTarget(provider, { ...t, _originalIndex: t._originalIndex }, extra));
  targets.quotaExhausted = !!quotaExhausted;
  return targets;
}

// One provider + one token → the target an upstream call is built from. The base
// URL already has this token's companion values substituted (Cloudflare's account
// id, MiniMax's GroupId) and `headers` holds the credentials, so callers no longer
// hand-roll `Authorization: Bearer <token>` — which is what made every non-Bearer
// provider impossible to route.
function buildTarget(provider, token, extra = {}) {
  const credential = resolveCredentialTarget(provider, token);
  return {
    url: credential.url.replace(/\/$/, ""),
    headers: credential.headers,
    query: credential.query,
    providerId: provider.id,
    providerName: provider.name,
    tokenIndex: token?._originalIndex,
    // A base_url {placeholder} that no declared field filled cannot be served;
    // naming it beats sending a request to a host literally called {account_id}.
    missingFields: unfilledCredentialFields(provider, token),
    egressEnabled: provider.egress_enabled === 1 || provider.egress_enabled === true,
    egressCountries: parseEgressCountries(provider.egress_countries),
    egressRotateEvery: normalizeLimit(provider.egress_rotate_every) || 100,
    egressMode: ["chain", "subscription"].includes(String(provider.egress_mode || "placement").trim().toLowerCase())
      ? String(provider.egress_mode).trim().toLowerCase() : "placement",
    egressChainProxies: String(provider.egress_chain_proxies || "").trim(),
    egressSubUrl: String(provider.egress_sub_url || "").trim(),
    egressSubConfigs: parseSubConfigs(provider.egress_sub_configs),
    egressSubSelected: parseSubSelected(provider.egress_sub_selected),
    ...extra,
  };
}

// Pick a token that can actually serve a request and build its target. Returns
// null when the provider has no such token.
async function selectProviderTarget(provider, env, extra) {
  const fields = parseCredentialFields(provider.credential_fields);
  const token = await selectToken(
    parseTokens(provider.tokens), provider.token_selection || 'round-robin', provider.id, env, fields
  );
  if (!token) return null;
  return buildTarget(provider, token, extra);
}

// ─── Egress-country rotation (Cloudflare-relay) ─────────────────────────
// Workers cannot choose the country/colo their outbound fetch() leaves from,
// so egress rotation goes through the relay Workers in relay/: one per
// country, each pinned by a placement hint, bound here as Service Bindings
// (EGRESS_<CC> per country in wrangler.toml; see EGRESS_NODES). The relay
// executes in its region, so the upstream sees that region's colo.
//
// A provider opts in with egress_enabled = 1 and a country list. Rotation is
// counted in D1 (egress_usage), not in memory: the in-memory round-robin
// counters reset on cold start and are per-isolate, which would make "every
// 100 calls" meaningless. The counter is incremented BEFORE picking the
// node, so calls 1..N go to countries[0], N+1..2N to countries[1], and so on,
// wrapping around. Each relayed call bumps it exactly once — the count lives
// in egressFetch, the single funnel every upstream call passes through.

const EGRESS_NODES = [
  { code: "it", label: "Italy", city: "Milan", colo: "MXP", region: "gcp:europe-west8", conf: "high", binding: "EGRESS_IT" },
  { code: "fr", label: "France", city: "Paris", colo: "CDG", region: "gcp:europe-west9", conf: "high", binding: "EGRESS_FR" },
  { code: "gb", label: "United Kingdom", city: "London", colo: "LHR", region: "gcp:europe-west2", conf: "high", binding: "EGRESS_GB" },
  { code: "us", label: "United States", city: "N. Virginia", colo: "IAD", region: "aws:us-east-1", conf: "high", binding: "EGRESS_US" },
  { code: "de", label: "Germany", city: "Frankfurt", colo: "FRA", region: "aws:eu-central-1", conf: "high", binding: "EGRESS_DE" },
  { code: "nl", label: "Netherlands", city: "Amsterdam", colo: "AMS", region: "gcp:europe-west4", conf: "high", binding: "EGRESS_NL" },
  { code: "ie", label: "Ireland", city: "Dublin", colo: "DUB", region: "aws:eu-west-1", conf: "high", binding: "EGRESS_IE" },
  { code: "es", label: "Spain", city: "Madrid", colo: "MAD", region: "aws:eu-south-2", conf: "city", binding: "EGRESS_ES" },
  { code: "pl", label: "Poland", city: "Warsaw", colo: "WAW", region: "azure:polandcentral", conf: "city", binding: "EGRESS_PL" },
  { code: "se", label: "Sweden", city: "Stockholm", colo: "ARN", region: "azure:swedencentral", conf: "city", binding: "EGRESS_SE" },
  { code: "ch", label: "Switzerland", city: "Zurich", colo: "ZRH", region: "aws:eu-central-2", conf: "city", binding: "EGRESS_CH" },
  { code: "be", label: "Belgium", city: "Brussels", colo: "BRU", region: "gcp:europe-west1", conf: "city", binding: "EGRESS_BE" },
  { code: "at", label: "Austria", city: "Vienna", colo: "VIE", region: "aws:eu-central-2", conf: "region", binding: "EGRESS_AT" },
  { code: "cz", label: "Czechia", city: "Prague", colo: "PRG", region: "aws:eu-central-2", conf: "region", binding: "EGRESS_CZ" },
  { code: "hu", label: "Hungary", city: "Budapest", colo: "BUD", region: "aws:eu-central-2", conf: "region", binding: "EGRESS_HU" },
  { code: "pt", label: "Portugal", city: "Lisbon", colo: "LIS", region: "azure:portugaleast", conf: "city", binding: "EGRESS_PT" },
  { code: "gr", label: "Greece", city: "Athens", colo: "ATH", region: "azure:greececentral", conf: "city", binding: "EGRESS_GR" },
  { code: "ro", label: "Romania", city: "Bucharest", colo: "OTP", region: "azure:romaniacentral", conf: "city", binding: "EGRESS_RO" },
  { code: "bg", label: "Bulgaria", city: "Sofia", colo: "SOF", region: "gcp:europe-west3", conf: "region", binding: "EGRESS_BG" },
  { code: "hr", label: "Croatia", city: "Zagreb", colo: "ZAG", region: "gcp:europe-west3", conf: "region", binding: "EGRESS_HR" },
  { code: "si", label: "Slovenia", city: "Ljubljana", colo: "LJU", region: "gcp:europe-west3", conf: "region", binding: "EGRESS_SI" },
  { code: "sk", label: "Slovakia", city: "Bratislava", colo: "BTS", region: "gcp:europe-west3", conf: "region", binding: "EGRESS_SK" },
  { code: "rs", label: "Serbia", city: "Belgrade", colo: "BEG", region: "gcp:europe-west3", conf: "region", binding: "EGRESS_RS" },
  { code: "ua", label: "Ukraine", city: "Kyiv", colo: "IEV", region: "azure:europenorth", conf: "region", binding: "EGRESS_UA" },
  { code: "ee", label: "Estonia", city: "Tallinn", colo: "TLL", region: "azure:europenorth", conf: "city", binding: "EGRESS_EE" },
  { code: "lv", label: "Latvia", city: "Riga", colo: "RIX", region: "azure:europenorth", conf: "city", binding: "EGRESS_LV" },
  { code: "lt", label: "Lithuania", city: "Vilnius", colo: "VNO", region: "azure:europenorth", conf: "city", binding: "EGRESS_LT" },
  { code: "fi", label: "Finland", city: "Helsinki", colo: "HEL", region: "azure:finlandcentral", conf: "city", binding: "EGRESS_FI" },
  { code: "dk", label: "Denmark", city: "Copenhagen", colo: "CPH", region: "azure:denmarkeast", conf: "city", binding: "EGRESS_DK" },
  { code: "no", label: "Norway", city: "Oslo", colo: "OSL", region: "azure:norwayeast", conf: "city", binding: "EGRESS_NO" },
  { code: "is", label: "Iceland", city: "Reykjavik", colo: "KEF", region: "azure:westeurope", conf: "region", binding: "EGRESS_IS" },
  { code: "tr", label: "Türkiye", city: "Istanbul", colo: "IST", region: "azure:turkeycentral", conf: "city", binding: "EGRESS_TR" },
  { code: "il", label: "Israel", city: "Tel Aviv", colo: "TLV", region: "aws:il-central-1", conf: "city", binding: "EGRESS_IL" },
  { code: "ae", label: "UAE", city: "Dubai", colo: "DXB", region: "aws:me-central-1", conf: "city", binding: "EGRESS_AE" },
  { code: "qa", label: "Qatar", city: "Doha", colo: "DOH", region: "gcp:me-central1", conf: "city", binding: "EGRESS_QA" },
  { code: "sa", label: "Saudi Arabia", city: "Riyadh", colo: "RUH", region: "gcp:me-central2", conf: "city", binding: "EGRESS_SA" },
  { code: "eg", label: "Egypt", city: "Cairo", colo: "CAI", region: "azure:egyptcentral", conf: "city", binding: "EGRESS_EG" },
  { code: "ng", label: "Nigeria", city: "Lagos", colo: "LOS", region: "azure:southafricanorth", conf: "region", binding: "EGRESS_NG" },
  { code: "ke", label: "Kenya", city: "Nairobi", colo: "NBO", region: "aws:af-south-1", conf: "region", binding: "EGRESS_KE" },
  { code: "za", label: "South Africa", city: "Johannesburg", colo: "JNB", region: "aws:af-south-1", conf: "city", binding: "EGRESS_ZA" },
  { code: "ma", label: "Morocco", city: "Casablanca", colo: "CMN", region: "aws:eu-south-1", conf: "region", binding: "EGRESS_MA" },
  { code: "in", label: "India", city: "Mumbai", colo: "BOM", region: "aws:ap-south-1", conf: "high", binding: "EGRESS_IN" },
  { code: "jp", label: "Japan", city: "Tokyo", colo: "NRT", region: "aws:ap-northeast-1", conf: "high", binding: "EGRESS_JP" },
  { code: "sg", label: "Singapore", city: "Singapore", colo: "SIN", region: "aws:ap-southeast-1", conf: "high", binding: "EGRESS_SG" },
  { code: "au", label: "Australia", city: "Sydney", colo: "SYD", region: "aws:ap-southeast-2", conf: "high", binding: "EGRESS_AU" },
  { code: "kr", label: "South Korea", city: "Seoul", colo: "ICN", region: "aws:ap-northeast-2", conf: "high", binding: "EGRESS_KR" },
  { code: "cn", label: "China", city: "Shanghai", colo: "PVG", region: "azure:chinaeast2", conf: "region", binding: "EGRESS_CN" },
  { code: "tw", label: "Taiwan", city: "Taipei", colo: "TPE", region: "azure:eastasia", conf: "region", binding: "EGRESS_TW" },
  { code: "hk", label: "Hong Kong", city: "Hong Kong", colo: "HKG", region: "gcp:asia-east2", conf: "city", binding: "EGRESS_HK" },
  { code: "my", label: "Malaysia", city: "Kuala Lumpur", colo: "KUL", region: "azure:malaysiawest", conf: "city", binding: "EGRESS_MY" },
  { code: "id", label: "Indonesia", city: "Jakarta", colo: "CGK", region: "aws:ap-southeast-3", conf: "city", binding: "EGRESS_ID" },
  { code: "th", label: "Thailand", city: "Bangkok", colo: "BKK", region: "aws:ap-southeast-7", conf: "city", binding: "EGRESS_TH" },
  { code: "vn", label: "Vietnam", city: "Hanoi", colo: "HAN", region: "azure:vietnamcentral", conf: "city", binding: "EGRESS_VN" },
  { code: "ph", label: "Philippines", city: "Manila", colo: "MNL", region: "azure:southeastasia", conf: "region", binding: "EGRESS_PH" },
  { code: "nz", label: "New Zealand", city: "Auckland", colo: "AKL", region: "azure:newzealandnorth", conf: "city", binding: "EGRESS_NZ" },
  { code: "ca", label: "Canada", city: "Toronto", colo: "YYZ", region: "azure:canadacentral", conf: "high", binding: "EGRESS_CA" },
  { code: "mx", label: "Mexico", city: "Mexico City", colo: "MEX", region: "azure:mexicocentral", conf: "region", binding: "EGRESS_MX" },
  { code: "br", label: "Brazil", city: "São Paulo", colo: "GRU", region: "aws:sa-east-1", conf: "high", binding: "EGRESS_BR" },
  { code: "ar", label: "Argentina", city: "Buenos Aires", colo: "EZE", region: "aws:sa-east-1", conf: "region", binding: "EGRESS_AR" },
  { code: "cl", label: "Chile", city: "Santiago", colo: "SCL", region: "aws:sa-east-1", conf: "region", binding: "EGRESS_CL" },
  { code: "co", label: "Colombia", city: "Bogotá", colo: "BOG", region: "aws:sa-east-1", conf: "region", binding: "EGRESS_CO" },
  { code: "pe", label: "Peru", city: "Lima", colo: "LIM", region: "aws:sa-east-1", conf: "region", binding: "EGRESS_PE" },
  { code: "uy", label: "Uruguay", city: "Montevideo", colo: "MVD", region: "aws:sa-east-1", conf: "region", binding: "EGRESS_UY" },
];

function parseEgressCountries(raw) {
  let parsed;
  try { parsed = JSON.parse(raw || "[]"); } catch (e) { return []; }
  if (!Array.isArray(parsed)) return [];
  const known = new Set(EGRESS_NODES.map(n => n.code));
  const seen = new Set();
  const out = [];
  for (const c of parsed) {
    const code = String(c || "").trim().toLowerCase();
    if (known.has(code) && !seen.has(code)) { seen.add(code); out.push(code); }
  }
  return out;
}

function egressBinding(env, code) {
  const node = EGRESS_NODES.find(n => n.code === code);
  if (!node) return null;
  const b = env?.[node.binding];
  return b && typeof b.fetch === "function" ? b : null;
}

function relayScriptName(code) {
  return `cfrouter-relay-${String(code || "").toLowerCase()}`;
}

// Public URL of a relay Worker. Placement only applies when the relay runs
// as an independent fetch handler (public request): a Service Binding call
// executes on the CALLER's colo by default ("both Workers run on the same
// thread of the same Cloudflare server"), so a bound relay inherits the
// main Worker's country and placement is silently ignored — exactly the
// failure the probe showed (every relay reporting EWR/US). Calling the
// relay's own workers.dev URL makes it a first-class fetch event in ITS
// placement colo, which is what placement hints actually steer.
//
// The subdomain is whatever the account already uses for its other workers
// (*.workers.dev). Override per install with env RELAY_BASE_URL (full base,
// e.g. https://cfrouter-relay-it.you.workers.dev) or RELAY_SUBDOMAIN.
function relayPublicUrl(env, code, path) {
  const script = relayScriptName(code);
  const base = (env?.RELAY_BASE_URL || "").trim().replace(/\/$/, "");
  if (base) return `${base}${path.startsWith("/") ? path : "/" + path}`;
  const sub = normalizeRelaySubdomain(env?.RELAY_SUBDOMAIN);
  if (sub) return `https://${script}.${sub}/${path.replace(/^\//, "")}`;
  return `https://${script}.workers.dev${path.startsWith("/") ? path : "/" + path}`;
}

// Async URL for actual calls: RELAY_BASE_URL wins, else the account's real
// subdomain from the API (cached), else the RELAY_SUBDOMAIN/guess fallback
// of relayPublicUrl. This is the difference between placement applying
// and every relay silently running in the main worker's colo.
async function relayPublicUrlAsync(env, code, path) {
  const base = (env?.RELAY_BASE_URL || "").trim().replace(/\/$/, "");
  if (base) return `${base}${path.startsWith("/") ? path : "/" + path}`;
  const sub = await cfAccountSubdomain(env);
  if (sub) {
    return `https://${relayScriptName(code)}.${sub}/${String(path).replace(/^\//, "")}`;
  }
  return relayPublicUrl(env, code, path);
}

// Call a relay the way placement expects: public URL first (independent
// execution in the relay's own colo), Service Binding only as fallback when
// the public route does not answer. `path` is "/forward", "/health", …
async function callRelay(env, code, path, init = {}) {
  const binding = egressBinding(env, code);
  const errors = [];
  const url = await relayPublicUrlAsync(env, code, path);
  const stamp = (response, transport, extra) => {
    const h = new Headers(response.headers);
    h.set("x-relay-transport", transport);
    h.set("x-relay-called-url", url);
    if (extra) h.set("x-relay-public-error", extra.slice(0, 480));
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers: h });
  };

  // Placement mechanics (from the official docs, verified this session):
  //  - A Service Binding call runs on the CALLER's colo by default ("both
  //    Workers run on the same thread of the same Cloudflare server").
  //  - Placement only affects an independent fetch-handler execution, and
  //    only forwards when that execution is significantly faster; targeted
  //    placement over a binding was empirically IGNORED in every probe
  //    (all relays reported the main worker's EWR colo).
  // Therefore the PUBLIC URL is the primary path now: a public request is
  // a fresh fetch event that placement can route to the relay's own colo.
  // The binding remains as fallback so a missing/slow route never breaks
  // traffic outright — it just runs in the wrong country, visibly stamped.
  try {
    const res = await fetch(url, init);
    if (res.ok) return stamp(res, "public");
    const errBody = (await res.clone().text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 160);
    errors.push(`public ${url} → HTTP ${res.status}${errBody ? ` | body: ${errBody}` : ""}`);
    await res.text().catch(() => "");
  } catch (e) {
    errors.push(`public ${url}: ${e.message || e}`);
  }

  if (binding) {
    try {
      const res2 = await binding.fetch(`https://relay${path.startsWith("/") ? path : "/" + path}`, init);
      const pubErr = errors.find(x => x.startsWith("public"));
      return stamp(res2, "binding", pubErr);
    } catch (e) {
      errors.push(`binding ${code}: ${e.message || e}`);
    }
  }
  const err = new Error(errors.join("; ") || `relay ${code} unreachable`);
  err.relayPublicError = errors.find(x => x.startsWith("public")) || null;
  err.relayUrl = url;
  err.relayErrors = errors;
  throw err;
}

// The bound countries for a target, plus the countries the admin ticked but
// that have no binding here. The second list matters: a ticked-but-unbound
// country used to fail silently to a direct fetch, which looks exactly like
// "egress is on" while doing nothing. Callers surface it instead.
function availableEgressCountries(target, env) {
  const ticked = (target?.egressCountries || []);
  // Primary transport is now the relay's PUBLIC workers.dev URL (placement
  // only steers an independent fetch handler; a Service Binding call runs
  // on the caller's colo). So every ticked country counts as reachable;
  // `unbound` now means "no Service Binding fallback" — informational only.
  return {
    bound: [...ticked],
    unbound: ticked.filter(c => !egressBinding(env, c)),
  };
}

function egressNode(code) {
  return EGRESS_NODES.find(n => n.code === code) || null;
}

// Bump the provider's egress counter and return the new count. D1-backed so
// rotation survives cold starts and is shared across isolates; in-memory
// fallback only if the table is not migrated yet.
async function bumpEgressCounter(target, env) {
  try {
    return (await env.DB.prepare(
      "INSERT INTO egress_usage (provider_id, calls) VALUES (?, 1) " +
      "ON CONFLICT(provider_id) DO UPDATE SET calls = calls + 1 RETURNING calls"
    ).bind(target.providerId).first())?.calls || 0;
  } catch (e) {
    const k = `egress:${target.providerId}`;
    return ((_roundRobinCounters[k] = (_roundRobinCounters[k] || 0) + 1));
  }
}

// Pick the relay for this call. `offset` walks to the NEXT country — used by
// egressFetch's 429 retry so a rate-limited egress IP fails over within the
// same client request instead of surfacing the 429 to the caller.
//
// Returns null in exactly three cases, each surfaced by egressFetch:
//   - egress off (target.egressEnabled false) → plain direct fetch, as before
//   - no countries ticked → direct fetch (nothing to rotate through)
//   - countries ticked but none bound → caller decides (see egressFetch)
async function pickEgressCountry(target, env, offset = 0) {
  if (!target || !target.egressEnabled) return null;
  const { bound } = availableEgressCountries(target, env);
  if (!bound.length || !target.providerId) return null;
  const every = target.egressRotateEvery > 0 ? target.egressRotateEvery : 100;
  const calls = await bumpEgressCounter(target, env);
  const idx = Math.floor((calls - 1) / every) + offset;
  return bound[((idx % bound.length) + bound.length) % bound.length];
}

// Subscription rotation: pick the next SELECTED config by the same D1
// counter + rotate-every rule as countries (every N calls). offset walks
// forward for 429 failover within one client request.
async function pickSubConfig(target, env, offset = 0) {
  if (!target || !target.egressEnabled || target.egressMode !== "subscription") return null;
  const configs = target.egressSubConfigs || [];
  const selected = (target.egressSubSelected || []).filter(i => configs[i]);
  if (!selected.length || !target.providerId) return null;
  const every = target.egressRotateEvery > 0 ? target.egressRotateEvery : 100;
  const calls = await bumpEgressCounter(target, env);
  const idx = Math.floor((calls - 1) / every) + offset;
  const cfgIdx = selected[((idx % selected.length) + selected.length) % selected.length];
  return { cfg: configs[cfgIdx], index: cfgIdx };
}

// Statuses where a different egress IP can plausibly succeed: the upstream
// rate-limited (or briefly refused) THIS source IP. Deliberately excludes
// 400/401/403/404 — those are about the request/credentials and would fail
// identically from every country, so retrying only hides them.
const EGRESS_RETRY_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const EGRESS_MAX_ATTEMPTS = 3;

// The single funnel for upstream calls. When the target has egress rotation
// on, the request is handed to that country's relay Worker over its Service
// Binding (no public URL, no extra hop over the Internet); otherwise it is a
// plain fetch. Body may be a string, ArrayBuffer/Uint8Array, or null.
//
// Failure policy (this is the part the old version got wrong):
//  - egress OFF → direct fetch. Unchanged behaviour.
//  - egress ON but no binding/token for any ticked country → the response
//    carries `x-egress-warning` explaining why it went direct, instead of
//    silently pretending the relay was used. Requests still succeed.
//  - relay returns a retryable status (429/5xx…) and another bound country
//    exists → retry ONCE per additional country (max EGRESS_MAX_ATTEMPTS
//    total), because a shared Cloudflare egress IP can be rate-limited by
//    other tenants' traffic, not yours. The final response is the last
//    attempt's, with `x-egress-attempts` saying which countries were tried.
async function egressFetch(target, url, init, env) {
  if (!target?.egressEnabled) return fetch(url, init);

  const { bound, unbound } = availableEgressCountries(target, env);
  const relayToken = (env.EGRESS_RELAY_TOKEN || "").trim();

  const direct = (warning) => {
    const p = fetch(url, init);
    // fetch() resolves to a Response whose headers are immutable on some
    // runtimes; wrap only when we actually have a warning to attach.
    if (!warning) return p;
    return p.then(res => {
      const h = new Headers(res.headers);
      h.set("x-egress-warning", warning);
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
    });
  };

  // Subscription mode: rotate through the admin-selected configs. The
  // relay needs at least one bound relay to tunnel through (any country’s
  // relay works — the config itself carries host/path; country checkboxes
  // are ignored in this mode). If no relay is reachable, go direct loudly.
  if (target.egressMode === "subscription") {
    if (!relayToken) {
      return direct("egress subscription on but EGRESS_RELAY_TOKEN is not set — went direct");
    }
    const relayCountry = bound[0] || (availableEgressCountries(target, env).bound[0]) || null;
    // The relay to call is chosen round-robin by pickEgressCountry below,
    // but in subscription mode ANY bound relay can carry any config.
    // Fall through to the shared loop with countries = bound relays when
    // ticked; when none ticked, borrow the first EGRESS_* binding present.
    if (!bound.length) {
      const anyBound = EGRESS_NODES.map(n => n.code).find(c => egressBinding(env, c));
      if (!anyBound) {
        return direct("egress subscription on but no relay binding deployed — went direct");
      }
      // Pretend that relay is the sole "country" for this provider.
      target = { ...target, egressCountries: [anyBound] };
    }
  }

  if (!bound.length && target.egressMode !== "subscription") {
    return direct("egress on but no countries ticked — went direct");
  }
  if (!relayToken) {
    return direct("egress on but EGRESS_RELAY_TOKEN is not set — relay would reject with 401, went direct");
  }

  const headers = {};
  new Headers(init.headers || {}).forEach((v, k) => { headers[k] = v; });
  let body = init.body ?? null;
  if (body != null && typeof body !== "string") {
    // Buffers arrive here only from the OpenAI-format path, which rebuilds
    // the body as JSON for the relay. Binary upstream bodies are not
    // expected on these routes; decode lossily rather than fail the call.
    try { body = new TextDecoder().decode(body); } catch (e) { body = null; }
  }
  const buildPayload = (pickedCfg) => {
    const base = { url, method: init.method || "GET", headers, body };
    if (target.egressMode === "chain" && target.egressChainProxies) {
      base.chain = target.egressChainProxies;
    }
    if (pickedCfg) base.config = pickedCfg;
    return JSON.stringify(base);
  };

  // Resolve the rotation counter ONCE: pickEgressCountry/pickSubConfig each
  // bump the D1 egress counter, so per-attempt picks used to cost one
  // counter write per attempt (and advance the rotation on retries). One
  // bump per client request, attempts walk offsets from that single value.
  const counterCalls = await bumpEgressCounter(target, env).catch(() => 0);
  const every = target.egressRotateEvery > 0 ? target.egressRotateEvery : 100;
  const baseIdx = bound.length ? Math.floor((counterCalls - 1) / every) : 0;

  const attempts = Math.min(bound.length, EGRESS_MAX_ATTEMPTS);
  const tried = [];
  let lastResponse = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const country = bound.length
      ? bound[(((baseIdx + attempt) % bound.length) + bound.length) % bound.length]
      : null;
    if (!country) break;
    tried.push(country.toUpperCase());
    let pickedCfg = null;
    if (target.egressMode === "subscription") {
      const configs = target.egressSubConfigs || [];
      const selected = (target.egressSubSelected || []).filter(i => configs[i]);
      if (selected.length) {
        const cfgIdx = selected[(((baseIdx + attempt) % selected.length) + selected.length) % selected.length];
        pickedCfg = configs[cfgIdx];
      }
    }
    const relayInit = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Relay-Token": relayToken,
      },
      body: buildPayload(pickedCfg),
    };
    if (init.signal) relayInit.signal = init.signal;

    let response;
    try {
      // callRelay tries the relay's public URL first (placement only steers
      // an independent fetch handler) and falls back to the Service Binding.
      response = await callRelay(env, country, "/forward", relayInit);
    } catch (e) {
      // The relay binding itself failed (not deployed/broken). One more
      // country may work; if none does, surface the last response we have.
      if (attempt === attempts - 1) throw e;
      continue;
    }
    lastResponse = response;

    const retryable = EGRESS_RETRY_STATUSES.has(response.status);
    const hasNext = attempt < attempts - 1;
    if (!retryable || !hasNext) {
      const h = new Headers(response.headers);
      h.set("x-egress-attempts", tried.join(","));
      if (unbound.length) h.set("x-egress-warning", `no Service Binding fallback for: ${unbound.map(c => c.toUpperCase()).join(", ")} (public URL used)`);
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers: h });
    }
    // Retryable (likely per-IP rate limit): drain before discarding so the
    // relay/upstream connection is released, then try the next country.
    await response.text().catch(() => "");
  }
  return lastResponse;
}

// Human-readable reason a provider could not be used, so a routing failure says
// which credential field is missing instead of "all providers failed".
function credentialProblem(target) {
  if (!target?.missingFields?.length) return "";
  return `${target.providerName || "provider"} is missing credential field(s): ${target.missingFields.join(", ")}`;
}

async function renderAdminProviders(env) {
  const { results: customProviders } = await env.DB.prepare(
    "SELECT * FROM custom_providers ORDER BY created_at DESC"
  ).all();

  const customTotal = customProviders ? customProviders.length : 0;
  const customEnabled = customProviders ? customProviders.filter(p => p.enabled === 1).length : 0;

  // Calculate total models and tokens across all providers
  let totalModels = 0;
  let totalTokens = 0;
  (customProviders || []).forEach(p => {
    try {
      const models = JSON.parse(p.fetched_models || "[]");
      if (Array.isArray(models)) totalModels += models.length;
    } catch (e) {}
    const tokens = parseTokens(p.tokens);
    totalTokens += tokens.filter(t => t.enabled).length;
  });

  // Build provider cards
  const providerCards = (customProviders || []).map(p => {
    const tokens = parseTokens(p.tokens);
    const models = JSON.parse(p.fetched_models || "[]");
    const enabledCount = tokens.filter(t => t.enabled).length;
    const totalCount = tokens.length;
    const modelCount = Array.isArray(models) ? models.length : 0;
    const slug = p.slug || providerSlug(p.name);

    return `
    <div class="provider-card" data-provider-id="${p.id}" data-name="${escapeHtml(p.name)}" data-slug="${escapeHtml(slug)}" data-enabled="${p.enabled}" style="background:var(--bg-card);backdrop-filter:blur(12px);border:1px solid var(--border-subtle);border-radius:var(--radius-lg);overflow:hidden;transition:var(--transition);${p.enabled ? '' : 'opacity:0.55;'}">
      <a href="/admin/providers/${p.id}" style="text-decoration:none;color:inherit;display:block;padding:20px 24px;">
        <div class="pv-top" style="display:flex;align-items:center;gap:16px">
          <div style="width:48px;height:48px;border-radius:14px;background:#fff;display:flex;align-items:center;justify-content:center;flex-shrink:0;border:1px solid ${p.enabled ? 'rgba(16,185,129,0.25)' : 'rgba(148,163,184,0.2)'};position:relative;overflow:hidden">
            ${customProviderLogoHTML(p, slug)}
          </div>
          <div style="flex:1;min-width:0">
            <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px">
              <div style="font-size:15px;font-weight:700;color:var(--text-primary)">${escapeHtml(p.name)}</div>
              <span class="badge ${p.enabled ? 'badge-green' : 'badge-slate'}" style="font-size:9px">${p.enabled ? 'Active' : 'Disabled'}</span>
            </div>
            <div style="font-size:11px;color:var(--text-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:'SF Mono',Consolas,monospace">${escapeHtml(p.base_url)}</div>
          </div>
          <div class="pv-counts" style="display:flex;align-items:center;gap:16px;flex-shrink:0">
            <div style="text-align:center">
              <div style="font-size:18px;font-weight:800;color:var(--accent-blue)">${modelCount}</div>
              <div style="font-size:9px;color:var(--text-muted);text-transform:uppercase;letter-spacing:0.5px">Models</div>
            </div>
            <div style="text-align:center">
              <div style="font-size:18px;font-weight:800;color:${enabledCount > 0 ? 'var(--accent-green)' : 'var(--text-muted)'}">${enabledCount}/${totalCount}</div>
              <div style="font-size:9px;color:var(--text-muted);text-transform:uppercase;letter-spacing:0.5px">Tokens</div>
            </div>
          </div>
        </div>
      </a>
      <div style="padding:0 24px 16px;display:flex;align-items:center;gap:10px">
        <form method="POST" action="/admin/providers/toggle-custom" style="display:inline">
          <input type="hidden" name="id" value="${p.id}">
          <label class="toggle toggle-sm">
            <input type="submit" style="display:none">
            <input type="checkbox" ${p.enabled ? 'checked' : ''} onchange="this.form.submit()">
            <span class="slider"></span>
          </label>
        </form>
        <button type="button" class="btn btn-sm btn-secondary" onclick="testProvider('${p.id}')" style="font-size:11px;padding:4px 12px;border-radius:8px">Test</button>
        <div style="margin-left:auto;display:flex;gap:6px">
          <form method="POST" action="/admin/providers/delete" onsubmit="return confirm('Delete this provider? This cannot be undone.')" style="display:inline">
            <input type="hidden" name="id" value="${p.id}">
            <button type="submit" class="btn-icon danger" title="Delete" style="font-size:12px;padding:4px 8px">✕</button>
          </form>
        </div>
      </div>
    </div>`;
  }).join("");

  // Build catalog cards HTML
  const catalogCardsHTML = PROVIDER_CATALOG.map(p => `
    <div class="catalog-card" data-cat-id="${p.id}" data-cat="${p.category}" data-cat-name="${p.name.toLowerCase()}" data-cat-slug="${p.slug}" onclick="selectCatalogProvider('${p.id}')">
      <div class="catalog-card-inner">
        <div class="catalog-logo" style="background:#fff;border-color:${p.color}40">
          ${catalogLogoHTML(p)}
        </div>
        <div class="catalog-card-body">
          <div class="catalog-card-name">${p.name}</div>
          <div class="catalog-card-desc">${p.description}</div>
        </div>
        <div class="catalog-card-meta">
          ${p.hasFree ? '<span class="catalog-free-badge">★ Free</span>' : ''}
          <a href="${p.website}" target="_blank" rel="noopener" class="catalog-get-key" onclick="event.stopPropagation()">Get API Key →</a>
        </div>
      </div>
    </div>`).join("");

  const content = `
    <div class="page-header">
      <div class="page-header-left">
        <h2>Providers</h2>
        <p>Manage AI providers, API keys, and load balancing</p>
      </div>
      <div class="page-header-actions">
        <button class="btn btn-primary" onclick="toggleManualForm()">+ Add Custom Provider</button>
      </div>
    </div>

    <div class="stat-grid">
      <div class="stat-card blue">
        <div class="label">Total Providers</div>
        <div class="value">${customTotal}</div>
        <div class="sub">${customEnabled} active</div>
      </div>
      <div class="stat-card green">
        <div class="label">Active</div>
        <div class="value">${customEnabled}</div>
      </div>
      <div class="stat-card purple">
        <div class="label">Models</div>
        <div class="value">${totalModels}</div>
        <div class="sub">fetched from providers</div>
      </div>
      <div class="stat-card amber">
        <div class="label">Tokens</div>
        <div class="value">${totalTokens}</div>
        <div class="sub">API keys enabled</div>
      </div>
    </div>

    <!-- ═══ Your Providers ═══ -->
    <div>
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:16px">
        <h3 style="font-size:15px;font-weight:700;color:var(--text-primary);margin:0">Your Providers</h3>
      </div>

      <!-- Search & Filter Bar -->
      <div style="display:flex;gap:12px;margin-bottom:20px;flex-wrap:wrap;align-items:center">
        <div style="flex:1;min-width:240px;position:relative">
          <svg style="position:absolute;left:14px;top:50%;transform:translateY(-50%);opacity:0.4" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
          <input type="text" id="provider-search" placeholder="Search your providers..." style="width:100%;padding:10px 14px 10px 40px;background:var(--bg-card);border:1px solid var(--border-subtle);border-radius:var(--radius);color:var(--text-primary);font-size:13px;font-family:'Inter',sans-serif;outline:none;transition:var(--transition)" onfocus="this.style.borderColor='var(--border-active)'" onblur="this.style.borderColor='var(--border-subtle)'" oninput="filterProviders()">
        </div>
        <div style="display:flex;gap:6px">
          <button class="btn btn-sm filter-btn active" data-filter="all" onclick="setFilter('all')">All</button>
          <button class="btn btn-sm filter-btn" data-filter="active" onclick="setFilter('active')">Active</button>
          <button class="btn btn-sm filter-btn" data-filter="disabled" onclick="setFilter('disabled')">Disabled</button>
        </div>
      </div>

      <!-- Add Provider Form -->
      <div id="addProviderSection" style="display:none;margin-bottom:24px;background:var(--bg-card);backdrop-filter:blur(12px);border:1px solid var(--border-subtle);border-radius:var(--radius-lg);padding:24px">
        <div id="catalog-prefill-banner" style="display:none;margin-bottom:16px;padding:12px 16px;background:rgba(59,130,246,0.08);border:1px solid rgba(59,130,246,0.2);border-radius:10px;align-items:center;gap:12px">
          <div id="prefill-logo" style="width:36px;height:36px;border-radius:10px;background:#fff;display:flex;align-items:center;justify-content:center;flex-shrink:0;position:relative;overflow:hidden"></div>
          <div style="flex:1;min-width:0">
            <div id="prefill-name" style="font-size:14px;font-weight:700;color:var(--text-primary)"></div>
            <div id="prefill-desc" style="font-size:11px;color:var(--text-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap"></div>
          </div>
          <a id="prefill-link" href="#" target="_blank" rel="noopener" class="btn btn-sm btn-secondary" style="white-space:nowrap;font-size:11px;text-decoration:none">Get API Key →</a>
        </div>
        <h3 style="font-size:15px;font-weight:700;color:var(--text-primary);margin-bottom:16px">
          <span id="form-title-text">Add New Provider</span>
        </h3>
        <form method="POST" action="/admin/providers/add" id="add-provider-form">
          <input type="hidden" name="catalog_id" id="catalog-id-field" value="">
          <div class="split-2">
            <div class="form-group">
              <label>Provider Name</label>
              <input type="text" name="name" id="provider-name-input" placeholder="e.g. My OpenAI Proxy" required>
            </div>
            <div class="form-group">
              <label>Provider ID (slug)</label>
              <input type="text" name="slug" id="provider-slug-input" placeholder="e.g. my-openai-proxy" pattern="[a-z0-9-]+" title="Lowercase letters, numbers, and hyphens only">
              <small style="color:var(--text-muted);font-size:11px;margin-top:4px;display:block">Used in model IDs: <code id="slug-preview">slug/model-name</code></small>
            </div>
            <div class="form-group" style="grid-column:1/-1">
              <label>Base URL</label>
              <input type="url" name="base_url" id="provider-url-input" placeholder="https://api.example.com/v1" required>
            </div>
            <div class="form-group" style="grid-column:1/-1">
              <label id="tokens-label">API Tokens (one per line)</label>
              <textarea name="tokens" id="provider-tokens-input" placeholder="sk-token-1&#10;sk-token-2&#10;sk-token-3" required></textarea>
              <small id="tokens-hint" style="color:var(--text-muted);font-size:11px;margin-top:6px;display:none"></small>
            </div>
            <details id="cred-fields-details" style="grid-column:1/-1">
              <summary style="cursor:pointer;font-size:12px;color:var(--text-muted);user-select:none">Companion credentials (advanced)</summary>
              <div class="form-group" style="margin-top:10px">
                <label>Credential fields</label>
                <textarea name="credential_fields" id="provider-fields-input" rows="3" placeholder="key | Label | url|query|header | Wire-Name | optional,secret"></textarea>
                <small style="color:var(--text-muted);font-size:11px;margin-top:6px;display:block">
                  One per line. Extra values typed after each token, in this order. Only <code>key</code> is required;
                  <code>url</code> fills a <code>{key}</code> placeholder in the Base URL, <code>query</code> appends a
                  parameter, <code>header</code> sends a header. Fields marked <code>optional</code> may be left blank.
                </small>
              </div>
            </details>
            <div class="form-group" style="grid-column:1/-1">
              <label>Token auth style</label>
              <select name="auth_style" id="provider-auth-style">
                <option value="bearer">Authorization: Bearer &lt;token&gt;</option>
                <option value="x-api-key">x-api-key: &lt;token&gt;</option>
                <option value="api-key">api-key: &lt;token&gt;</option>
                <option value="none">No auth header (token is a companion field)</option>
              </select>
            </div>
          </div>
          <div class="form-actions">
            <button type="submit" class="btn btn-primary">Add Provider</button>
            <button type="button" class="btn btn-secondary" onclick="document.getElementById('addProviderSection').style.display='none'">Cancel</button>
          </div>
        </form>
      </div>

      <!-- Provider Cards Grid -->
      <div id="provider-grid" class="pv-grid">
        ${providerCards || '<div style="text-align:center;padding:40px;color:var(--text-muted);font-size:13px;background:var(--bg-card);border-radius:var(--radius-lg);border:1px dashed var(--border-medium);grid-column:1/-1">No providers yet. Pick one from the catalog below or click "+ Add Custom Provider".</div>'}
      </div>
    </div>

    <!-- ═══ Provider Catalog — Quick Start ═══ -->
    <div class="catalog-section">
      <div class="catalog-header">
        <div>
          <h3 style="font-size:16px;font-weight:700;color:var(--text-primary);margin:0 0 4px 0">⚡ Quick Start — Pick a Provider</h3>
          <p style="font-size:12px;color:var(--text-muted);margin:0">Choose a provider below, get your API key from their website, then paste it here.</p>
        </div>
      </div>

      <!-- Catalog Search -->
      <div style="position:relative;margin-bottom:12px">
        <svg style="position:absolute;left:12px;top:50%;transform:translateY(-50%);opacity:0.4" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
        <input type="text" id="catalog-search" placeholder="Search catalog providers..." oninput="filterCatalog()" style="width:100%;padding:8px 12px 8px 34px;background:rgba(255,255,255,0.03);border:1px solid var(--border-subtle);border-radius:var(--radius);color:var(--text-primary);font-size:12px;font-family:'Inter',sans-serif;outline:none;transition:var(--transition)">
      </div>

      <!-- Category Tabs -->
      <div class="catalog-tabs">
        <button class="catalog-tab active" data-cat-filter="all" onclick="setCatalogFilter('all',this)">All</button>
        <button class="catalog-tab" data-cat-filter="frontier" onclick="setCatalogFilter('frontier',this)">Frontier</button>
        <button class="catalog-tab" data-cat-filter="inference" onclick="setCatalogFilter('inference',this)">Inference</button>
        <button class="catalog-tab" data-cat-filter="gateway" onclick="setCatalogFilter('gateway',this)">Gateway</button>
        <button class="catalog-tab" data-cat-filter="regional" onclick="setCatalogFilter('regional',this)">Regional</button>
        <button class="catalog-tab" data-cat-filter="enterprise" onclick="setCatalogFilter('enterprise',this)">Enterprise</button>
        <button class="catalog-tab" data-cat-filter="media" onclick="setCatalogFilter('media',this)">Media</button>
        <button class="catalog-tab" data-cat-filter="free" onclick="setCatalogFilter('free',this)">★ Free Tier</button>
      </div>

      <!-- Catalog Grid -->
      <div class="catalog-grid" id="catalog-grid">
        ${catalogCardsHTML}
      </div>
    </div>



    <script>
    // ── Your Providers filter ──
    var currentFilter = 'all';
    function setFilter(f) {
      currentFilter = f;
      document.querySelectorAll('.filter-btn').forEach(b => b.classList.toggle('active', b.dataset.filter === f));
      filterProviders();
    }
    function filterProviders() {
      var q = (document.getElementById('provider-search').value || '').toLowerCase();
      document.querySelectorAll('.provider-card').forEach(card => {
        var name = (card.dataset.name || '').toLowerCase();
        var slug = (card.dataset.slug || '').toLowerCase();
        var enabled = card.dataset.enabled === '1';
        var matchSearch = !q || name.includes(q) || slug.includes(q);
        var matchFilter = currentFilter === 'all' || (currentFilter === 'active' && enabled) || (currentFilter === 'disabled' && !enabled);
        card.style.display = (matchSearch && matchFilter) ? '' : 'none';
      });
    }
    function testProvider(id) {
      fetch('/admin/providers/test', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:id})})
        .then(r => r.json()).then(d => { alert(d.ok ? 'Provider is reachable!' : ('Error: ' + (d.error || 'Unknown error'))); })
        .catch(e => { alert('Test failed: ' + e.message); });
    }

    // ── Manual form toggle (resets any catalog prefill) ──
    function toggleManualForm() {
      var section = document.getElementById('addProviderSection');
      if (section.style.display === 'none' || !section.style.display) {
        document.getElementById('catalog-prefill-banner').style.display = 'none';
        document.getElementById('provider-name-input').value = '';
        document.getElementById('provider-slug-input').value = '';
        delete document.getElementById('provider-slug-input').dataset.touched;
        document.getElementById('provider-url-input').value = '';
        document.getElementById('provider-tokens-input').value = '';
        document.getElementById('catalog-id-field').value = '';
        document.getElementById('form-title-text').textContent = 'Add New Provider';
        document.getElementById('slug-preview').textContent = 'slug/model-name';
        applyCredentialColumns([], 'bearer');
        document.getElementById('provider-fields-input').value = '';
        section.style.display = 'block';
        section.scrollIntoView({ behavior: 'smooth', block: 'start' });
        document.getElementById('provider-name-input').focus();
      } else {
        section.style.display = 'none';
      }
    }

    // ── Catalog filter & search ──
    function logoDomain(website, baseUrl) {
      function host(u){ try { var h = new URL(u).hostname.replace(/^www\./i, '').toLowerCase(); return /^[a-z0-9.-]+$/i.test(h) ? h : ''; } catch(e){ return ''; } }
      var h = host(website) || host(baseUrl);
      if (!h) return '';
      var multi = ['co.uk','com.cn','net.cn','org.cn','gov.cn','com.au','co.jp','co.kr','ac.cn'];
      var parts = h.split('.');
      if (parts.length <= 2) return h;
      if (multi.indexOf(parts.slice(-2).join('.')) >= 0) return parts.slice(-3).join('.');
      return parts.slice(-2).join('.');
    }
    function logoImg(domain, pad) {
      return '<img src="https://www.google.com/s2/favicons?domain=' + encodeURIComponent(domain) + '&sz=64" alt="" loading="lazy" style="width:100%;height:100%;object-fit:contain;position:absolute;inset:0;background:#fff;padding:' + pad + 'px;" onerror="this.remove()">';
    }
    var CATALOG_DATA = ${JSON.stringify(PROVIDER_CATALOG)};
    var currentCatalogFilter = 'all';

    function setCatalogFilter(cat, btn) {
      currentCatalogFilter = cat;
      document.querySelectorAll('.catalog-tab').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      filterCatalog();
    }

    function filterCatalog() {
      var q = (document.getElementById('catalog-search').value || '').toLowerCase();
      document.querySelectorAll('.catalog-card').forEach(card => {
        var name = (card.dataset.catName || '');
        var slug = (card.dataset.catSlug || '');
        var cat = card.dataset.cat || '';
        var isFree = card.querySelector('.catalog-free-badge') !== null;
        var matchSearch = !q || name.includes(q) || slug.includes(q);
        var matchCat = currentCatalogFilter === 'all' || cat === currentCatalogFilter || (currentCatalogFilter === 'free' && isFree);
        card.style.display = (matchSearch && matchCat) ? '' : 'none';
      });
    }

    // ── Select catalog provider → open form pre-filled ──
    // Spell out what each pasted line must contain when a provider needs
    // companion credentials (Cloudflare: "token | account_id"). With no declared
    // fields the form reads exactly as it did before.
    function applyCredentialColumns(fields, authStyle) {
      var list = fields || [];
      var ta = document.getElementById('provider-tokens-input');
      var hint = document.getElementById('tokens-hint');
      var label = document.getElementById('tokens-label');
      var keyInput = document.getElementById('provider-fields-input');
      var authSel = document.getElementById('provider-auth-style');

      if (list.length) {
        var shape = ['sk-...'].concat(list.map(function(f) { return f.key; })).join(' | ');
        ta.placeholder = shape + '\\n' + shape;
        hint.textContent = 'One credential per line: ' + ['token'].concat(list.map(function(f) {
          return f.key + (f.required === false ? ' (optional)' : '');
        })).join(' | ');
        hint.style.display = 'block';
        label.textContent = 'Credentials (one per line)';
      } else {
        ta.placeholder = 'sk-token-1\\nsk-token-2\\nsk-token-3';
        hint.style.display = 'none';
        label.textContent = 'API Tokens (one per line)';
      }

      if (keyInput && fields) {
        keyInput.value = list.map(function(f) {
          var flags = [f.required === false ? 'optional' : '', f.secret ? 'secret' : ''].filter(Boolean).join(',');
          return [f.key, f.label || f.key, f.target || 'url', f.name || f.key, flags].join(' | ');
        }).join('\\n');
      }
      if (authSel && authStyle) authSel.value = authStyle;
    }

    function selectCatalogProvider(id) {
      var p = CATALOG_DATA.find(x => x.id === id);
      if (!p) return;

      // Show form
      var section = document.getElementById('addProviderSection');
      section.style.display = 'block';

      // Show prefill banner
      var banner = document.getElementById('catalog-prefill-banner');
      banner.style.display = 'flex';
      document.getElementById('prefill-logo').style.background = p.color + '20';
      document.getElementById('prefill-logo').style.border = '1px solid ' + p.color + '40';
      (function(){ var d = logoDomain(p.website, p.baseUrl); var letter = '<span style="color:' + p.color + ';font-weight:800;font-size:12px">' + p.letter + '</span>'; document.getElementById('prefill-logo').innerHTML = d ? (letter + logoImg(d, 5)) : letter; })();
      document.getElementById('prefill-name').textContent = p.name;
      document.getElementById('prefill-desc').textContent = p.description;
      var link = document.getElementById('prefill-link');
      link.href = p.website;

      // Fill form fields
      document.getElementById('provider-name-input').value = p.name;
      document.getElementById('provider-slug-input').value = p.slug;
      document.getElementById('provider-slug-input').dataset.touched = 'true';
      document.getElementById('provider-url-input').value = p.baseUrl;
      document.getElementById('catalog-id-field').value = p.id;
      document.getElementById('form-title-text').textContent = 'Add ' + p.name;
      document.getElementById('slug-preview').textContent = p.slug + '/model-name';
      applyCredentialColumns(p.fields, p.authStyle);

      // Focus tokens field
      document.getElementById('provider-tokens-input').focus();

      // Scroll to form
      section.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    // ── Form slug auto-generation ──
    document.querySelector('#addProviderSection input[name="name"]').addEventListener('input', function() {
      if (document.getElementById('provider-slug-input').dataset.touched) return;
      const slug = this.value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').substring(0, 32) || 'provider';
      document.getElementById('slug-preview').textContent = slug + '/model-name';
      document.getElementById('provider-slug-input').value = slug;
    });
    document.querySelector('#addProviderSection input[name="slug"]').addEventListener('input', function() {
      this.dataset.touched = 'true';
      document.getElementById('slug-preview').textContent = this.value + '/model-name';
    });
    </script>

    <style>
      /* ── Existing filter buttons ── */
      .filter-btn{padding:6px 14px;border-radius:8px;font-size:12px;font-weight:500;background:var(--bg-card);border:1px solid var(--border-subtle);color:var(--text-secondary);cursor:pointer;transition:var(--transition)}
      .filter-btn:hover{border-color:var(--border-medium);color:var(--text-primary)}
      .filter-btn.active{background:rgba(59,130,246,0.1);border-color:rgba(59,130,246,0.3);color:var(--accent-blue)}

      /* ── Catalog Section ── */
      .catalog-section{margin-bottom:28px;background:var(--bg-card);backdrop-filter:blur(12px);border:1px solid var(--border-subtle);border-radius:var(--radius-lg);padding:20px 24px}
      .catalog-header{display:flex;align-items:center;justify-content:space-between;margin-bottom:14px}

      /* ── Catalog Tabs ── */
      .catalog-tabs{display:flex;gap:6px;margin-bottom:14px;flex-wrap:wrap}
      .catalog-tab{padding:5px 12px;border-radius:7px;font-size:11px;font-weight:600;background:transparent;border:1px solid var(--border-subtle);color:var(--text-secondary);cursor:pointer;transition:var(--transition);font-family:'Inter',sans-serif}
      .catalog-tab:hover{border-color:var(--border-medium);color:var(--text-primary)}
      .catalog-tab.active{background:rgba(59,130,246,0.1);border-color:rgba(59,130,246,0.3);color:var(--accent-blue)}

      /* ── Catalog Grid ── */
      .catalog-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:10px}
      .catalog-card{background:rgba(255,255,255,0.02);border:1px solid var(--border-subtle);border-radius:10px;cursor:pointer;transition:all 0.2s cubic-bezier(0.4,0,0.2,1);overflow:hidden}
      .catalog-card:hover{border-color:var(--border-active);transform:translateY(-2px);box-shadow:0 8px 25px rgba(0,0,0,0.3)}
      .catalog-card-inner{padding:14px 16px;display:flex;align-items:flex-start;gap:12px}

      /* ── Catalog Logo ── */
      .catalog-logo{width:40px;height:40px;border-radius:10px;border:1px solid;display:flex;align-items:center;justify-content:center;flex-shrink:0;position:relative;overflow:hidden;background:#fff}

      /* ── Catalog Card Body ── */
      .catalog-card-body{flex:1;min-width:0}
      .catalog-card-name{font-size:13px;font-weight:700;color:var(--text-primary);margin-bottom:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .catalog-card-desc{font-size:10px;color:var(--text-muted);line-height:1.4;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}

      /* ── Catalog Meta ── */
      .catalog-card-meta{display:flex;flex-direction:column;align-items:flex-end;gap:4px;flex-shrink:0}
      .catalog-free-badge{font-size:9px;font-weight:700;color:#10b981;background:rgba(16,185,129,0.1);padding:2px 6px;border-radius:5px;white-space:nowrap}
      .catalog-get-key{font-size:9px;font-weight:600;color:var(--accent-blue);text-decoration:none;white-space:nowrap;opacity:0.7;transition:opacity 0.2s}
      .catalog-get-key:hover{opacity:1}

      /* ── Responsive ── */
      @media(max-width:1100px){#provider-grid{grid-template-columns:repeat(2,1fr)}}
      @media(max-width:900px){.catalog-grid{grid-template-columns:repeat(auto-fill,minmax(180px,1fr))}}
      @media(max-width:700px){#provider-grid{grid-template-columns:1fr}.catalog-grid{grid-template-columns:1fr}}
  `;

  return new Response(adminLayout("Providers", "providers", content), {
    headers: { "Content-Type": "text/html; charset=UTF-8" }
  });
}

// ─── Admin: Models Tab (curate what /models advertises) ──────────────────

async function renderAdminModels(env, url) {
  // Providers + enabled aliases come from the isolate catalog cache; the
  // full alias table (incl. disabled/unlisted rows this page manages) is
  // still read live below. Disabled providers stay counted for the banner.
  const catalog = await loadCatalog(env);
  const providers = [...(catalog.providers || [])].sort((a, b) =>
    ((b.enabled === 1) - (a.enabled === 1)) || String(a.name || "").localeCompare(String(b.name || "")));
  const aliasMap = catalog.aliasMap;
  // Every alias row (enabled or not) by its real model id, so the page can
  // expand one real model into one entry per public name: the real id, then
  // each alias. Each entry has its own listing switch.
  let aliasRows = [];
  try {
    const { results } = await env.DB.prepare(
      "SELECT id, alias, model, enabled, listed FROM model_aliases ORDER BY alias ASC"
    ).all();
    aliasRows = results || [];
  } catch (e) {
    // Legacy DB without `listed` yet: retry without it (all listed) rather
    // than rendering zero alias rows — a missing column must never hide
    // every alias from this page.
    try {
      const { results } = await env.DB.prepare(
        "SELECT id, alias, model, enabled FROM model_aliases ORDER BY alias ASC"
      ).all();
      aliasRows = (results || []).map(a => ({ ...a, listed: 1 }));
    } catch (e2) { aliasRows = []; }
  }
  const aliasesByModel = {};
  for (const a of aliasRows) {
    (aliasesByModel[a.model] ||= []).push(a);
  }
  // Attached via bare-id match too (slug-prefixed typed names), and every
  // alias that matched NO provider row is appended below as a standalone
  // row under the first enabled provider — otherwise an alias whose real
  // model isn't in any provider's fetched list silently vanishes here.
  const matchedAliasIds = new Set();

  // A disabled provider has no models in the live catalog — /models and the
  // playground both skip the provider outright — so its models are left out
  // here too. Listing them would only offer switches that change nothing.
  // They are counted in the banner below so the provider's models never look
  // like they vanished.
  const offProviders = (providers || []).filter(p => p.enabled !== 1);
  const offModels = offProviders.reduce((n, p) => n + modelIdsOf(p.fetched_models).length, 0);

  // One flat row per public name. `fetched_models` is a string[] when written by
  // handleFetchModels and an object array when written by handleAddProvider /
  // handleModelsEndpoint, so normalize both shapes here.
  const rows = [];
  for (const p of (providers || [])) {
    if (p.enabled !== 1) continue;
    const slug = p.slug || providerSlug(p.name);
    const raw = JSON.parse(p.fetched_models || "[]");
    if (!Array.isArray(raw)) continue;
    let disabled;
    try { disabled = new Set(JSON.parse(p.disabled_models || "[]")); } catch { disabled = new Set(); }
    for (const m of raw) {
      const mid = typeof m === "string" ? m : m?.id;
      if (typeof mid !== "string" || mid.length === 0) continue;
      const ctx = (typeof m === "object" && m && Number(m.context_window)) || 0;
      const modelCaps = (typeof m === "object" && m && m.capabilities && typeof m.capabilities === "object") ? m.capabilities : {};
      // The catalog is alias-only: a real provider id never gets a public
      // row of its own, covered or not. Only alias rows appear — inheriting
      // this model's context/capabilities — so unhiding a real model can
      // never leak its id into /models. A real model hidden via
      // disabled_models suppresses its aliases here too (underlyingHidden).
      const underlyingHidden = disabled.has(mid);
      for (const a of (aliasesByModel[mid] || [])) {
        matchedAliasIds.add(a.id);
        rows.push({
          kind: "alias",
          pid: p.id,
          pslug: slug,
          pname: p.name,
          mid: a.alias,
          realMid: mid,
          aliasId: a.id,
          alias: a.alias,
          disabled: a.listed === 0,
          aliasEnabled: a.enabled === 1,
          underlyingHidden,
          ctx,
          caps: modelCaps
        });
      }
      // Bare-id attach: typed `model` may carry the slug prefix the cached
      // id doesn't (or vice versa).
      for (const a of aliasRows) {
        if (matchedAliasIds.has(a.id)) continue;
        if (!aliasMatchesModel(a.model, mid)) continue;
        matchedAliasIds.add(a.id);
        rows.push({
          kind: "alias",
          pid: p.id,
          pslug: slug,
          pname: p.name,
          mid: a.alias,
          realMid: mid,
          aliasId: a.id,
          alias: a.alias,
          disabled: a.listed === 0,
          aliasEnabled: a.enabled === 1,
          underlyingHidden,
          ctx,
          caps: modelCaps
        });
      }
    }
  }

  // Standalone rows for aliases no estimated provider row matched (empty
  // fetched list, unadvertised real model, prefixed mismatch): show them
  // under the first enabled provider so they can be listed/unlisted here
  // instead of being invisible on this page.
  for (const a of aliasRows) {
    if (matchedAliasIds.has(a.id)) continue;
    const host = (providers || []).find(p => p.enabled === 1);
    if (!host) break;
    // Inherit context/capabilities from whichever enabled provider serves
    // the real model, even when this alias never attached to that
    // provider's row above (e.g. the real id is a string-form cache entry).
    const inherited = findModelMetadata(providers, a.model, host.slug || providerSlug(host.name));
    rows.push({
      kind: "alias",
      pid: host.id,
      pslug: host.slug || providerSlug(host.name),
      pname: host.name,
      mid: a.alias,
      realMid: a.model,
      aliasId: a.id,
      alias: a.alias,
      disabled: a.listed === 0,
      aliasEnabled: a.enabled === 1,
      ctx: inherited ? (Number(inherited.context_window) || 0) : 0,
      caps: inherited ? (inherited.capabilities || {}) : {},
    });
  }

  const totalModels = rows.length;
  const disabledModels = rows.filter(r => r.disabled).length;
  const enabledModels = totalModels - disabledModels;
  const providerCount = new Set(rows.map(r => r.pid)).size;

  const providerOptions = (providers || [])
    .filter(p => p.enabled === 1 && rows.some(r => r.pid === p.id))
    .map(p => `<option value="${p.id}">${escapeHtml(p.name)}</option>`)
    .join("");

  const offBanner = offProviders.length === 0 ? "" : `
    <div class="alert alert-blue" style="margin-bottom:16px">
      <span>i</span>
      <span>${offModels} model${offModels === 1 ? '' : 's'} from ${offProviders.length} disabled provider${offProviders.length === 1 ? '' : 's'} (${escapeHtml(offProviders.map(p => p.name).join(', '))}) ${offProviders.length === 1 ? 'is' : 'are'} not listed here — a disabled provider serves no models. Enable it at <a href="/admin/providers" style="color:var(--accent-blue)">Providers</a> to manage its models again.</span>
    </div>`;

  // Server-render the first page only so the page is readable without JS; the
  // client takes over filtering and pagination from the same DATA blob.
  const FIRST_PAGE = 100;

  const renderRow = (r, idx) => `
    <tr data-idx="${idx}" style="${r.disabled ? 'opacity:0.5;' : ''}">
      <td class="sel-cell"><input type="checkbox" class="sel-box" data-i="${idx}" onchange="toggleSelect(this)"></td>
      <td><span class="badge badge-slate">${escapeHtml(r.pname)}</span></td>
      <td><span class="mono" style="color:var(--text-secondary)">${escapeHtml(r.pslug)}/</span><span class="mono" style="color:var(--accent-blue);font-weight:600">${escapeHtml(r.mid)}</span>${r.kind === 'alias' ? `<span class="badge badge-purple" style="font-size:10px;margin-left:6px">alias → ${escapeHtml(r.realMid || '')}</span>${r.underlyingHidden ? `<span class="badge badge-amber" style="font-size:10px;margin-left:6px">underlying model hidden</span>` : ''}` : ''}</td>
      <td class="mono" style="color:var(--text-muted)">${r.ctx ? (r.ctx / 1000).toFixed(0) + 'k' : '—'}</td>
      <td style="font-size:13px" title="${escapeHtml(MODEL_CAPABILITIES.filter(c => r.caps && r.caps[c.key]).map(c => c.label).join(', '))}">${MODEL_CAPABILITIES.filter(c => r.caps && r.caps[c.key]).map(c => `<span title="${escapeHtml(c.label)}">${c.icon}</span>`).join(' ') || '<span style="color:var(--text-muted)">—</span>'}</td>
      <td style="text-align:center">
        <span class="model-state" style="font-size:11px;font-weight:600;color:${r.disabled ? 'var(--accent-amber)' : 'var(--accent-green)'}">${r.disabled ? 'Hidden' : 'Listed'}</span>
      </td>
      <td style="text-align:center">
        <label class="toggle toggle-sm">
          <input type="checkbox" data-kind="${escapeHtml(r.kind || 'real')}" data-pid="${r.pid}" data-mid="${escapeHtml(r.mid)}" ${r.disabled ? '' : 'checked'} onchange="toggleModel(this)">
          <span class="slider"></span>
        </label>
      </td>
      <td style="text-align:center"><button type="button" class="btn-icon" data-i="${idx}" onclick="openModelEdit(this)" title="Edit context window &amp; capabilities">✏️</button></td>
    </tr>`;

  const firstPageRows = rows.slice(0, FIRST_PAGE).map(renderRow).join("");

  // Escape "<" so an upstream-supplied model name can never close this script tag
  const dataBlob = JSON.stringify(rows).replace(/</g, "\\u003c");

  const content = `
    <div class="page-header">
      <div class="page-header-left">
        <h2>Models</h2>
        <p>Only <strong>aliases</strong> appear at <span class="mono">/models</span> — real provider model IDs are never listed here. Each alias inherits its real model's context window and capabilities. Hidden aliases stay callable by name.</p>
      </div>
      <div class="page-header-actions">
        <button class="btn btn-secondary btn-sm" onclick="bulkModels(false)">Hide all filtered</button>
        <button class="btn btn-secondary btn-sm" onclick="bulkModels(true)">Show all filtered</button>
      </div>
    </div>

    ${offBanner}

    <div class="stat-grid">
      <div class="stat-card blue">
        <div class="label">Total Aliases</div>
        <div class="value" id="stat-total">${totalModels}</div>
        <div class="sub">across ${providerCount} provider${providerCount === 1 ? '' : 's'}</div>
      </div>
      <div class="stat-card green">
        <div class="label">Listed</div>
        <div class="value" id="stat-enabled">${enabledModels}</div>
        <div class="sub">visible at /models</div>
      </div>
      <div class="stat-card amber">
        <div class="label">Hidden</div>
        <div class="value" id="stat-disabled">${disabledModels}</div>
        <div class="sub">routing unaffected</div>
      </div>
    </div>

    <div class="form-card" style="padding:16px 20px">
      <div class="model-filters">
        <div class="form-group">
          <label>Provider</label>
          <select id="f-provider" onchange="applyFilters()">
            <option value="">All providers</option>
            ${providerOptions}
          </select>
        </div>
        <div class="form-group">
          <label>Search</label>
          <input type="text" id="f-search" placeholder="Filter by model ID…" oninput="applyFilters()" style="font-family:'SF Mono',Consolas,monospace">
        </div>
        <div class="form-group">
          <label>Show</label>
          <select id="f-state" onchange="applyFilters()">
            <option value="all">All models</option>
            <option value="on">Listed only</option>
            <option value="off">Hidden only</option>
          </select>
        </div>
      </div>
    </div>

    <!-- Selection bar — only rendered when something is checked -->
    <div class="sel-bar" id="sel-bar" style="display:none">
      <span class="sel-count" id="sel-count">0 selected</span>
      <button class="btn btn-secondary btn-sm" id="sel-all-filtered" onclick="selectAllFiltered()">Select all filtered</button>
      <button class="btn btn-secondary btn-sm" onclick="clearSelection()">Clear</button>
      <span class="sel-spacer"></span>
      <button class="btn btn-secondary btn-sm" onclick="bulkSelection(false)">Hide selected</button>
      <button class="btn btn-secondary btn-sm" onclick="bulkSelection(true)">Show selected</button>
    </div>

    <div class="table-wrap">
      <div class="table-scroll">
        <table>
          <thead>
            <tr>
              <th class="sel-cell"><input type="checkbox" class="sel-box" id="sel-all" title="Select every model on this page" onchange="toggleSelectPage(this)"></th>
              <th>Provider</th>
              <th>Model ID</th>
              <th>Context</th>
              <th>Capabilities</th>
              <th style="text-align:center">Status</th>
              <th style="text-align:center">Listed</th>
              <th style="text-align:center">Edit</th>
            </tr>
          </thead>
          <tbody id="models-tbody">
            ${firstPageRows || '<tr><td colspan="8" style="text-align:center;padding:40px;color:var(--text-muted)">No models yet. Add a provider and fetch its models first.</td></tr>'}
          </tbody>
        </table>
      </div>
      <div id="models-pager" class="models-pager"></div>
    </div>

    <div style="margin-top:20px;padding:16px 20px;background:rgba(245,158,11,0.06);border:1px solid rgba(245,158,11,0.15);border-radius:var(--radius);font-size:13px;color:var(--text-secondary);line-height:1.6">
      <strong style="color:var(--accent-amber)">i️ Alias-only catalog.</strong><br>
      Real provider model IDs never appear at <span class="mono">/models</span> — only aliases do, each inheriting its underlying model's context window and capabilities. Create one at <a href="/admin/aliases" style="color:var(--accent-blue)">Aliases</a>. Hiding an alias only affects the public list: <span class="mono">POST /v1/chat/completions</span> with the alias keeps working, so existing callers never break.
    </div>

    <style>
      .model-filters{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:14px}
      .sel-cell{width:38px;padding-left:16px;padding-right:0}
      .sel-box{width:15px;height:15px;accent-color:var(--accent-blue);cursor:pointer;vertical-align:middle}
      .sel-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:12px;padding:10px 16px;border-radius:var(--radius);background:rgba(59,130,246,0.08);border:1px solid rgba(59,130,246,0.22);font-size:12px;color:var(--text-secondary)}
      .sel-bar .sel-count{font-weight:700;color:var(--accent-blue)}
      .sel-bar .sel-spacer{flex:1;min-width:8px}
      .models-pager{display:flex;align-items:center;gap:10px;padding:12px 16px;border-top:1px solid var(--border-subtle);font-size:12px;color:var(--text-muted);flex-wrap:wrap}
      .models-pager button{padding:5px 11px;border-radius:7px;background:rgba(255,255,255,0.04);border:1px solid var(--border-subtle);color:var(--text-secondary);font-size:12px;font-weight:600;cursor:pointer;font-family:inherit;transition:var(--transition)}
      .models-pager button:hover:not(:disabled){background:rgba(255,255,255,0.08);color:var(--text-primary)}
      .models-pager button:disabled{opacity:0.35;cursor:not-allowed}
      @media(max-width:768px){.model-filters{grid-template-columns:1fr}}
    </style>

    <script>
    var DATA = ${dataBlob};
    var PAGE_SIZE = 50;
    var page = 0;
    var filtered = DATA.slice();
    // Selection is tracked by index into DATA, not by row position, so it
    // survives paging and changes to the filters.
    var selected = {};
    DATA.forEach(function (r, i) { r.i = i; });

    function showToast(message, type) {
      var existing = document.querySelector('.toast');
      if (existing) existing.remove();
      var t = document.createElement('div');
      t.className = 'toast';
      var ok = type !== 'error';
      t.style.cssText = 'position:fixed;bottom:24px;right:24px;z-index:500;padding:12px 18px;border-radius:10px;font-size:13px;font-weight:600;backdrop-filter:blur(12px);box-shadow:0 8px 32px rgba(0,0,0,0.4);' +
        (ok ? 'background:rgba(16,185,129,0.15);color:#10b981;border:1px solid rgba(16,185,129,0.3)'
            : 'background:rgba(244,63,94,0.15);color:#f43f5e;border:1px solid rgba(244,63,94,0.3)');
      t.textContent = message; // textContent — never innerHTML
      document.body.appendChild(t);
      setTimeout(function () { t.remove(); }, 2500);
    }

    // Recompute the visible set from the controls. Kept separate from
    // applyFilters so a bulk edit can refresh the rows without also throwing
    // away the page the user is reading.
    function computeFiltered() {
      var pid = document.getElementById('f-provider').value;
      var term = document.getElementById('f-search').value.trim().toLowerCase();
      var state = document.getElementById('f-state').value;
      filtered = DATA.filter(function (r) {
        if (pid && String(r.pid) !== pid) return false;
        if (term && r.mid.toLowerCase().indexOf(term) === -1) return false;
        if (state === 'on' && r.disabled) return false;
        if (state === 'off' && !r.disabled) return false;
        return true;
      });
    }

    function applyFilters() {
      computeFiltered();
      page = 0;
      renderPage();
    }

    function renderPage() {
      var tbody = document.getElementById('models-tbody');
      var pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
      if (page >= pages) page = pages - 1;
      var slice = filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
      if (slice.length === 0) {
        tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;padding:40px;color:var(--text-muted)">No models match these filters.</td></tr>';
      } else {
        tbody.innerHTML = slice.map(function (r) {
          var ctx = r.ctx ? (r.ctx / 1000).toFixed(0) + 'k' : '—';
          var stateColor = r.disabled ? 'var(--accent-amber)' : 'var(--accent-green)';
          return '<tr style="' + (r.disabled ? 'opacity:0.5;' : '') + '">' +
            '<td class="sel-cell"><input type="checkbox" class="sel-box" data-i="' + r.i + '"' +
              (selected[r.i] ? ' checked' : '') + ' onchange="toggleSelect(this)"></td>' +
            '<td><span class="badge badge-slate">' + esc(r.pname) + '</span></td>' +
            '<td><span class="mono" style="color:var(--text-secondary)">' + esc(r.pslug) + '/</span>' +
              '<span class="mono" style="color:var(--accent-blue);font-weight:600">' + esc(r.mid) + '</span>' +
              (r.kind === 'alias' ? '<span class="badge badge-purple" style="font-size:10px;margin-left:6px">alias → ' + esc(r.realMid || '') + '</span>' : '') + '</td>' +
            '<td class="mono" style="color:var(--text-muted)">' + ctx + '</td>' +
            '<td style="font-size:13px" title="' + esc(capLabels(r.caps)) + '">' + capIcons(r.caps) + '</td>' +
            '<td style="text-align:center"><span class="model-state" style="font-size:11px;font-weight:600;color:' + stateColor + '">' +
              (r.disabled ? 'Hidden' : 'Listed') + '</span></td>' +
            '<td style="text-align:center"><label class="toggle toggle-sm">' +
              '<input type="checkbox" data-kind="' + esc(r.kind || 'real') + '" data-pid="' + r.pid + '" data-mid="' + esc(r.mid) + '" ' +
              (r.disabled ? '' : 'checked') + ' onchange="toggleModel(this)"><span class="slider"></span></label></td>' +
            '<td style="text-align:center"><button type="button" class="btn-icon" data-i="' + r.i + '" onclick="openModelEdit(this)" title="Edit context window & capabilities">✏️</button></td>' +
            '</tr>';
        }).join('');
      }
      var pager = document.getElementById('models-pager');
      pager.innerHTML = filtered.length === 0 ? '' :
        '<span>' + filtered.length + ' model' + (filtered.length === 1 ? '' : 's') +
        ' · page ' + (page + 1) + ' of ' + pages + '</span>' +
        '<button onclick="gotoPage(' + (page - 1) + ')" ' + (page === 0 ? 'disabled' : '') + '>‹ Prev</button>' +
        '<button onclick="gotoPage(' + (page + 1) + ')" ' + (page >= pages - 1 ? 'disabled' : '') + '>Next ›</button>';
      syncSelection();
    }

    // ── Selection ──────────────────────────────────────────────────────────
    function selectedIndices() {
      return Object.keys(selected).filter(function (k) { return selected[k]; }).map(Number);
    }

    function toggleSelect(checkbox) {
      var i = Number(checkbox.dataset.i);
      if (checkbox.checked) selected[i] = true; else delete selected[i];
      syncSelection();
    }

    function toggleSelectPage(checkbox) {
      var slice = filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
      slice.forEach(function (r) {
        if (checkbox.checked) selected[r.i] = true; else delete selected[r.i];
      });
      renderPage();
    }

    function selectAllFiltered() {
      filtered.forEach(function (r) { selected[r.i] = true; });
      renderPage();
    }

    function clearSelection() {
      selected = {};
      renderPage();
    }

    // Refresh the header checkbox, the bar's count and the bar's visibility.
    // Called after every render so the three never drift apart.
    function syncSelection() {
      var count = selectedIndices().length;
      var bar = document.getElementById('sel-bar');
      bar.style.display = count === 0 ? 'none' : 'flex';
      document.getElementById('sel-count').textContent = count + ' selected';
      var allFiltered = filtered.length > 0 && filtered.every(function (r) { return selected[r.i]; });
      var btn = document.getElementById('sel-all-filtered');
      // Nothing to offer once everything visible is already selected (or there
      // is nothing visible at all).
      btn.style.display = (allFiltered || filtered.length === 0) ? 'none' : '';
      btn.textContent = 'Select all ' + filtered.length + ' filtered';

      var slice = filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
      var onPage = slice.filter(function (r) { return selected[r.i]; }).length;
      var head = document.getElementById('sel-all');
      head.checked = slice.length > 0 && onPage === slice.length;
      head.indeterminate = onPage > 0 && onPage < slice.length;
    }

    // Act on exactly what is checked — not on the whole filter.
    // Real ids go through /admin/models/bulk; alias names go through the
    // per-alias listed endpoint (separate switch, same bulk semantics).
    async function setAliasListed(alias, listed) {
      var res = await fetch('/admin/models/alias-listed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ alias: alias, listed: listed })
      });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
      return data.listed === true ? 1 : 0;
    }

    async function bulkSelection(enabled) {
      var idx = selectedIndices();
      if (idx.length === 0) { showToast('Nothing selected', 'error'); return; }

      var byProvider = {};
      var aliasNames = [];
      idx.forEach(function (i) {
        var r = DATA[i];
        if (!r) return;
        if ((r.kind || 'real') === 'alias') { aliasNames.push(r.mid); return; }
        if (!byProvider[r.pid]) byProvider[r.pid] = [];
        byProvider[r.pid].push(r.mid);
      });
      var pids = Object.keys(byProvider);
      if (!confirm((enabled ? 'Show ' : 'Hide ') + idx.length + ' selected model(s)?')) return;

      var totalChanged = 0;
      try {
        for (var i = 0; i < pids.length; i++) {
          var res = await fetch('/admin/models/bulk', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider_id: Number(pids[i]), enabled: enabled, model_ids: byProvider[pids[i]] })
          });
          var data = await res.json().catch(function () { return {}; });
          if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
          totalChanged += data.changed || 0;
        }
        for (var a = 0; a < aliasNames.length; a++) {
          totalChanged += await setAliasListed(aliasNames[a], enabled);
        }
        idx.forEach(function (i) { if (DATA[i]) DATA[i].disabled = !enabled; });
        selected = {};
        refreshStats();
        // The edited rows may no longer match the active filter — "Only hidden"
        // after a Show, say — so recompute rather than leaving stale rows up.
        computeFiltered();
        renderPage();
        showToast((enabled ? 'Listed ' : 'Hidden ') + totalChanged + ' model' + (totalChanged === 1 ? '' : 's'), 'success');
      } catch (e) {
        showToast('Bulk update failed: ' + e.message, 'error');
        // Server state is unknown after a partial run — reload to resync
        setTimeout(function () { location.reload(); }, 1500);
      }
    }

    function gotoPage(n) {
      var pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
      page = Math.min(pages - 1, Math.max(0, n));
      renderPage();
    }

    // Model IDs come from upstream providers, so escape everything interpolated
    // into the table markup above.
    function esc(s) {
      return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
        .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function refreshStats() {
      var dis = DATA.filter(function (r) { return r.disabled; }).length;
      document.getElementById('stat-total').textContent = DATA.length;
      document.getElementById('stat-enabled').textContent = DATA.length - dis;
      document.getElementById('stat-disabled').textContent = dis;
    }

    async function toggleModel(checkbox) {
      var pid = parseInt(checkbox.dataset.pid, 10);
      var mid = checkbox.dataset.mid;
      var kind = checkbox.dataset.kind || 'real';
      var wanted = checkbox.checked;
      var row = DATA.filter(function (r) { return r.pid === pid && r.mid === mid && (r.kind || 'real') === kind; })[0];
      checkbox.disabled = true;
      try {
        var res, data;
        if (kind === 'alias') {
          res = await fetch('/admin/models/alias-listed', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ alias: mid, listed: wanted })
          });
          data = await res.json().catch(function () { return {}; });
          if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
          if (row) row.disabled = data.listed === false;
          checkbox.checked = data.listed !== false;
          refreshStats();
          renderPage();
          showToast(data.listed === false ? 'Alias hidden from /models' : 'Alias listed at /models', 'success');
          return;
        }
        res = await fetch('/admin/models/toggle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider_id: pid, model_id: mid, enabled: wanted })
        });
        data = await res.json().catch(function () { return {}; });
        if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
        if (row) row.disabled = data.disabled === true;
        checkbox.checked = !(data.disabled === true);
        refreshStats();
        renderPage();
        showToast(data.disabled ? 'Hidden from /models' : 'Listed at /models', 'success');
      } catch (e) {
        checkbox.checked = !wanted; // revert the optimistic flip
        showToast('Failed: ' + e.message, 'error');
      } finally {
        checkbox.disabled = false;
      }
    }

    async function bulkModels(enabled) {
      // Group the *filtered* rows by provider and send the explicit IDs, so a
      // search or state filter narrows the action instead of hitting every
      // model the provider reports. Alias rows use their own listed switch.
      var byProvider = {};
      var aliasNames = [];
      filtered.forEach(function (r) {
        if ((r.kind || 'real') === 'alias') { aliasNames.push(r.mid); return; }
        if (!byProvider[r.pid]) byProvider[r.pid] = [];
        byProvider[r.pid].push(r.mid);
      });
      var pids = Object.keys(byProvider);
      if (pids.length === 0 && aliasNames.length === 0) { showToast('Nothing to change', 'error'); return; }
      var verb = enabled ? 'show' : 'hide';
      if (!confirm('This will ' + verb + ' ' + filtered.length + ' public name(s) in the current filter.')) return;

      var totalChanged = 0;
      try {
        for (var i = 0; i < pids.length; i++) {
          var res = await fetch('/admin/models/bulk', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider_id: Number(pids[i]), enabled: enabled, model_ids: byProvider[pids[i]] })
          });
          var data = await res.json().catch(function () { return {}; });
          if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
          totalChanged += data.changed || 0;
        }
        for (var a = 0; a < aliasNames.length; a++) {
          totalChanged += await setAliasListed(aliasNames[a], enabled);
        }
        // Only the filtered rows were touched, so mirror that locally
        DATA.forEach(function (r) {
          var inFilter = (r.kind || 'real') === 'alias'
            ? aliasNames.indexOf(r.mid) !== -1
            : (byProvider[r.pid] && byProvider[r.pid].indexOf(r.mid) !== -1);
          if (inFilter) r.disabled = !enabled;
        });
        refreshStats();
        applyFilters();
        showToast((enabled ? 'Listed ' : 'Hidden ') + totalChanged + ' model' + (totalChanged === 1 ? '' : 's'), 'success');
      } catch (e) {
        showToast('Bulk update failed: ' + e.message, 'error');
        // Server state is unknown after a partial run — reload to resync
        setTimeout(function () { location.reload(); }, 1500);
      }
    }
    </script>

    <div class="modal-overlay" id="modelEditModal">
      <div class="modal-card" style="max-width:440px;width:100%">
        <div class="modal-header">
          <h3>Edit model</h3>
          <button type="button" class="modal-close" onclick="closeModelEdit()">&times;</button>
        </div>
        <div class="modal-body">
          <p style="font-size:12px;color:var(--text-muted);font-family:'SF Mono',Consolas,monospace;word-break:break-all;margin-bottom:16px" id="me-model-id"></p>
          <div class="form-group" style="margin-bottom:16px">
            <label>Context window (tokens)</label>
            <input type="number" id="me-context" min="1" step="1" placeholder="e.g. 200000 — empty = unknown" style="font-family:'SF Mono',Consolas,monospace">
            <span style="font-size:11px;color:var(--text-muted)">Shown at /models. Leave empty if the upstream doesn’t report it.</span>
          </div>
          <div class="form-group" style="margin-bottom:20px">
            <label>Capabilities — what this model accepts</label>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px" id="me-caps">
              ${MODEL_CAPABILITIES.map(c => `<label class="cap-check"><input type="checkbox" data-cap="${c.key}" style="accent-color:var(--accent-blue);width:15px;height:15px;cursor:pointer"> ${c.icon} ${c.label}</label>`).join("")}
            </div>
          </div>
          <div style="display:flex;gap:10px;justify-content:flex-end">
            <button type="button" class="btn btn-secondary btn-sm" onclick="closeModelEdit()">Cancel</button>
            <button type="button" class="btn btn-primary btn-sm" id="me-save-btn" onclick="saveModelEdit()">Save</button>
          </div>
          <p style="font-size:11px;color:var(--text-muted);margin-top:12px">Edits live on the real model — aliases of it show the same values, and Fetch Models won’t overwrite them.</p>
        </div>
      </div>
    </div>
    <style>
      .cap-check{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--text-primary);background:rgba(255,255,255,0.03);border:1px solid var(--border-subtle);border-radius:10px;padding:9px 12px;cursor:pointer;transition:var(--transition)}
      .cap-check:hover{background:rgba(255,255,255,0.06)}
      .cap-check:has(input:checked){border-color:rgba(56,189,248,0.45);background:rgba(56,189,248,0.08)}
    </style>
    <script>
    var CAP_DEFS = ${JSON.stringify(MODEL_CAPABILITIES).replace(/</g, "\u003c")};
    function capIcons(caps) {
      var out = CAP_DEFS.filter(function (c) { return caps && caps[c.key]; })
        .map(function (c) { return '<span title="' + esc(c.label) + '">' + c.icon + '</span>'; });
      return out.length ? out.join(' ') : '<span style="color:var(--text-muted)">—</span>';
    }
    function capLabels(caps) {
      return CAP_DEFS.filter(function (c) { return caps && caps[c.key]; }).map(function (c) { return c.label; }).join(', ');
    }
    var _meRow = null;
    function openModelEdit(btn) {
      _meRow = DATA[Number(btn.dataset.i)] || null;
      if (!_meRow) return;
      // Alias rows edit the real model they point at — one metadata record.
      var displayId = _meRow.pslug + '/' + (_meRow.kind === 'alias' ? (_meRow.realMid || _meRow.mid) : _meRow.mid);
      document.getElementById('me-model-id').textContent = displayId;
      document.getElementById('me-context').value = _meRow.ctx || '';
      document.querySelectorAll('#me-caps input[data-cap]').forEach(function (cb) {
        cb.checked = !!(_meRow.caps && _meRow.caps[cb.dataset.cap]);
      });
      document.getElementById('modelEditModal').classList.add('show');
    }
    function closeModelEdit() {
      document.getElementById('modelEditModal').classList.remove('show');
    }
    async function saveModelEdit() {
      if (!_meRow) return;
      var raw = document.getElementById('me-context').value.trim();
      var ctx = raw === '' ? null : parseInt(raw, 10);
      if (raw !== '' && (!Number.isFinite(ctx) || ctx <= 0)) {
        showToast('Context window must be a positive number (or empty)', 'error');
        return;
      }
      var caps = {};
      document.querySelectorAll('#me-caps input[data-cap]:checked').forEach(function (cb) {
        caps[cb.dataset.cap] = true;
      });
      // The stored record is the real model id under its owning provider —
      // for an alias row that is realMid, never the alias name itself.
      var realId = _meRow.kind === 'alias' ? (_meRow.realMid || _meRow.mid) : _meRow.mid;
      var btn = document.getElementById('me-save-btn');
      btn.disabled = true;
      try {
        var res = await fetch('/admin/models/edit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider_id: _meRow.pid, model_id: realId, context_window: ctx, capabilities: caps })
        });
        var data = await res.json().catch(function () { return {}; });
        if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
        _meRow.ctx = data.context_window || 0;
        _meRow.caps = data.capabilities || {};
        showToast('Model updated — ' + document.getElementById('me-model-id').textContent, 'success');
        closeModelEdit();
        renderPage();
      } catch (e) {
        showToast('Failed: ' + e.message, 'error');
      } finally {
        btn.disabled = false;
      }
    }
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeModelEdit();
    });

    renderPage();
    </script>
  `;

  return new Response(adminLayout("Models", "models", content), {
    headers: { "Content-Type": "text/html; charset=UTF-8" }
  });
}

// ─── Admin: Aliases Tab (global model name mappings) ──────────────────────
// Aliases live here, panel-wide — not on individual providers. The admin
// types a real model name and the public alias for it; both names then work
// everywhere (OpenAI, Anthropic, Gemini, Playground, /models). Each alias has
// its own on/off switch: off disables only the alias, never the real model.

async function renderAdminAliases(env, url) {
  // Price columns were added after `listed`; SELECT ... with a fallback keeps
  // a pre-migration DB rendering (prices show blank = unpriced).
  let aliasRows = [];
  try {
    const { results } = await env.DB.prepare(
      "SELECT id, alias, model, enabled, created_at, price_input, price_cached_input, price_output FROM model_aliases ORDER BY enabled DESC, alias ASC"
    ).all();
    aliasRows = results || [];
  } catch (e) {
    const { results } = await env.DB.prepare(
      "SELECT id, alias, model, enabled, created_at FROM model_aliases ORDER BY enabled DESC, alias ASC"
    ).all();
    aliasRows = (results || []).map(a => ({ ...a, price_input: 0, price_cached_input: 0, price_output: 0 }));
  }
  const rows = aliasRows || [];
  const enabledCount = rows.filter(a => a.enabled === 1).length;
  const disabledCount = rows.length - enabledCount;
  const pricedCount = rows.filter(a => Number(a.price_input) > 0 || Number(a.price_cached_input) > 0 || Number(a.price_output) > 0).length;

  const priceCell = (a) => `
      <td style="text-align:center">
        <div style="display:flex;gap:6px;justify-content:center;align-items:center" title="USD per 1M tokens">
          <input type="number" min="0" step="any" class="alias-price-input" data-alias-id="${a.id}" data-price-field="price_input" value="${escapeHtml(formatPriceInput(a.price_input))}" placeholder="Input" style="width:74px;text-align:right;font-size:12px;padding:5px 6px" title="Input (uncached) — $ / 1M tokens">
          <input type="number" min="0" step="any" class="alias-price-input" data-alias-id="${a.id}" data-price-field="price_cached_input" value="${escapeHtml(formatPriceInput(a.price_cached_input))}" placeholder="Cached / input" style="width:88px;text-align:right;font-size:12px;padding:5px 6px" title="Cached input — $ / 1M tokens">
          <input type="number" min="0" step="any" class="alias-price-input" data-alias-id="${a.id}" data-price-field="price_output" value="${escapeHtml(formatPriceInput(a.price_output))}" placeholder="Output" style="width:74px;text-align:right;font-size:12px;padding:5px 6px" title="Output — $ / 1M tokens">
          <button type="button" class="btn btn-secondary btn-sm alias-price-save" data-alias-id="${a.id}" onclick="saveAliasPrice(this)" title="Save prices for this alias">Save</button>
        </div>
      </td>`;

  const tableRows = rows.map(a => `
    <tr data-alias-id="${a.id}" style="${a.enabled === 1 ? '' : 'opacity:0.55;'}">
      <td><span class="mono" style="color:var(--accent-blue);font-weight:600">${escapeHtml(a.alias)}</span></td>
      <td><span class="mono" style="color:var(--text-secondary)">${escapeHtml(a.model)}</span></td>
      <td style="text-align:center">
        <span class="alias-state" style="font-size:11px;font-weight:600;color:${a.enabled === 1 ? 'var(--accent-green)' : 'var(--accent-amber)'}">${a.enabled === 1 ? 'Active' : 'Off'}</span>
      </td>
      <td style="text-align:center">
        <label class="toggle toggle-sm" title="${a.enabled === 1 ? 'Alias is on — click to turn it off' : 'Alias is off — click to turn it on'}">
          <input type="checkbox" data-alias-id="${a.id}" ${a.enabled === 1 ? 'checked' : ''} onchange="toggleAlias(this)">
          <span class="slider"></span>
        </label>
      </td>
      ${priceCell(a)}
      <td class="mono" style="color:var(--text-muted);font-size:12px">${escapeHtml(String(a.created_at || '').slice(0, 16).replace('T', ' '))}</td>
      <td style="text-align:center">
        <button type="button" class="btn-icon danger" data-alias-id="${a.id}" data-alias-name="${escapeHtml(a.alias)}" onclick="deleteAlias(this)" title="Delete alias">✕</button>
      </td>
    </tr>`).join("");

  const content = `
    <div class="page-header">
      <div class="page-header-left">
        <h2>Model Aliases</h2>
        <p>Give any model a second, public name. Only aliases appear in <span class="mono">/models</span> and the Playground — real provider IDs never do. The alias inherits its real model's context window and capabilities. Both names still work in API calls.</p>
      </div>
      <div class="page-header-actions">
        <a class="btn btn-secondary btn-sm" href="/admin/models">Manage listed models</a>
      </div>
    </div>

    <div class="stat-grid">
      <div class="stat-card blue">
        <div class="label">Total Aliases</div>
        <div class="value">${rows.length}</div>
        <div class="sub">panel-wide mappings</div>
      </div>
      <div class="stat-card green">
        <div class="label">Active</div>
        <div class="value">${enabledCount}</div>
        <div class="sub">resolving right now</div>
      </div>
      <div class="stat-card amber">
        <div class="label">Off</div>
        <div class="value">${disabledCount}</div>
        <div class="sub">alias paused, routed by real ID if sent</div>
      </div>
    </div>

    <div class="form-card">
      <h3 style="margin:0 0 6px">Add an alias</h3>
      <p style="margin:0 0 16px;font-size:12px;color:var(--text-muted);line-height:1.6">
        Enter the <strong style="color:var(--text-secondary)">real model name</strong> exactly as the provider knows it
        (e.g. <span class="mono">deepseek-chat</span>), and the <strong style="color:var(--text-secondary)">alias</strong> callers
        will use instead (e.g. <span class="mono">deepseek-v4.1</span>). Only the alias is listed at <span class="mono">/models</span> — the real provider ID never appears there, and the alias inherits its context window and capabilities. In API calls either name works:
        <span class="mono">deepseek-v4.1</span>, <span class="mono">naga/deepseek-v4.1</span> or <span class="mono">deepseek-chat</span>
        all reach the same model. Each alias can be switched off independently below.
      </p>
      <form id="alias-form" onsubmit="return createAlias(event)" autocomplete="off">
        <div style="display:grid;grid-template-columns:1fr 1fr auto;gap:12px;align-items:end">
          <div class="form-group" style="margin:0">
            <label>Real model name</label>
            <input type="text" id="alias-model" required placeholder="e.g. deepseek-chat" style="font-family:'SF Mono',Consolas,monospace;font-size:12px">
          </div>
          <div class="form-group" style="margin:0">
            <label>Alias (public name)</label>
            <input type="text" id="alias-name" required placeholder="e.g. deepseek-v4.1" style="font-family:'SF Mono',Consolas,monospace;font-size:12px">
          </div>
          <button type="submit" class="btn btn-primary" id="alias-create-btn">+ Add Alias</button>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;margin-top:12px">
          <div class="form-group" style="margin:0">
            <label>Input price ($ / 1M tokens)</label>
            <input type="number" id="alias-price-input" min="0" step="any" placeholder="e.g. 0.25" style="text-align:right">
          </div>
          <div class="form-group" style="margin:0">
            <label>Cached input price ($ / 1M)</label>
            <input type="number" id="alias-price-cached" min="0" step="any" placeholder="e.g. 0.03" style="text-align:right">
          </div>
          <div class="form-group" style="margin:0">
            <label>Output price ($ / 1M tokens)</label>
            <input type="number" id="alias-price-output" min="0" step="any" placeholder="e.g. 1.25" style="text-align:right">
          </div>
        </div>
        <p style="margin:8px 0 0;font-size:11px;color:var(--text-muted)">Prices are optional and feed the cost estimate in Analytics. Leave blank = unpriced.</p>
      </form>
    </div>

    <div class="form-card">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:16px">
        <h3 style="margin:0">Aliases</h3>
        <span style="font-size:12px;color:var(--text-muted)">${rows.length} total</span>
      </div>
      <div class="table-wrap">
        <div class="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Alias</th>
                <th>Real model name</th>
                <th style="text-align:center">Status</th>
                <th style="text-align:center">On / Off</th>
                <th style="text-align:center" title="USD per 1M tokens: input · cached input · output">Price $/1M (in · cached · out)</th>
                <th>Created</th>
                <th style="text-align:center">Delete</th>
              </tr>
            </thead>
            <tbody>
              ${tableRows || '<tr><td colspan="7" style="text-align:center;padding:40px;color:var(--text-muted)">No aliases yet. Add one above — both names will work from that moment.</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>
      <div style="margin-top:14px;padding:12px 16px;background:rgba(99,102,241,0.06);border:1px solid rgba(99,102,241,0.15);border-radius:8px;font-size:12px;color:var(--text-secondary);line-height:1.6">
        <strong style="color:var(--accent)">How it works:</strong> turning an alias <strong>off</strong> stops only that alias —
        requests using it fall through as a literal model name, and it disappears from <span class="mono">/models</span>.
        The real model name keeps working either way. Deleting an alias removes the mapping entirely.
      </div>
    </div>

    <style>
      @media(max-width:700px){#alias-form > div{grid-template-columns:1fr !important}}
    </style>

    <script>
    function esc(s) { return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }
    function showToast(message, type) {
      var existing = document.getElementById('alias-toast');
      if (existing) existing.remove();
      var t = document.createElement('div');
      t.id = 'alias-toast';
      t.style.cssText = 'position:fixed;top:24px;right:24px;z-index:999;padding:14px 20px;border-radius:12px;font-size:13px;font-weight:500;color:#fff;box-shadow:0 8px 32px rgba(0,0,0,0.4);animation:toastIn 0.3s ease;max-width:400px;word-break:break-word';
      t.style.background = type === 'success' ? 'rgba(16,185,129,0.9)' : 'rgba(244,63,94,0.9)';
      t.textContent = (type === 'success' ? '✅ ' : '❌ ') + message;
      document.body.appendChild(t);
      setTimeout(function () { t.remove(); }, 3500);
    }
    async function createAlias(event) {
      event.preventDefault();
      var model = document.getElementById('alias-model').value.trim();
      var alias = document.getElementById('alias-name').value.trim();
      var pIn = parseFloat(document.getElementById('alias-price-input').value);
      var pCached = parseFloat(document.getElementById('alias-price-cached').value);
      var pOut = parseFloat(document.getElementById('alias-price-output').value);
      var btn = document.getElementById('alias-create-btn');
      btn.disabled = true;
      try {
        var res = await fetch('/admin/aliases/create', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            alias: alias, model: model,
            price_input: isFinite(pIn) && pIn >= 0 ? pIn : 0,
            price_cached_input: isFinite(pCached) && pCached >= 0 ? pCached : 0,
            price_output: isFinite(pOut) && pOut >= 0 ? pOut : 0
          })
        });
        var data = await res.json().catch(function () { return {}; });
        if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
        showToast('Alias "' + alias + '" → ' + model, 'success');
        setTimeout(function () { location.reload(); }, 600);
      } catch (e) {
        showToast('Failed: ' + e.message, 'error');
      } finally {
        btn.disabled = false;
      }
      return false;
    }
    async function toggleAlias(checkbox) {
      var id = Number((checkbox && checkbox.dataset && checkbox.dataset.aliasId) || 0);
      var wanted = checkbox.checked;
      checkbox.disabled = true;
      try {
        var res = await fetch('/admin/aliases/toggle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: id, enabled: wanted })
        });
        var data = await res.json().catch(function () { return {}; });
        if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
        showToast(wanted ? 'Alias turned on' : 'Alias turned off', 'success');
        setTimeout(function () { location.reload(); }, 500);
      } catch (e) {
        checkbox.checked = !wanted;
        showToast('Failed: ' + e.message, 'error');
      } finally {
        checkbox.disabled = false;
      }
    }
    async function saveAliasPrice(btn) {
      var id = Number((btn && btn.dataset && btn.dataset.aliasId) || 0);
      if (!id) return;
      var row = btn.closest('tr');
      function readPrice(field) {
        var el = row ? row.querySelector('input[data-price-field="' + field + '"]') : null;
        if (!el) return 0;
        var v = parseFloat(String(el.value || '').trim());
        return isFinite(v) && v >= 0 ? v : 0;
      }
      btn.disabled = true;
      try {
        var res = await fetch('/admin/aliases/price', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: id,
            price_input: readPrice('price_input'),
            price_cached_input: readPrice('price_cached_input'),
            price_output: readPrice('price_output')
          })
        });
        var data = await res.json().catch(function () { return {}; });
        if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
        showToast('Prices saved — Analytics cost updated', 'success');
      } catch (e) {
        showToast('Failed: ' + e.message, 'error');
      } finally {
        btn.disabled = false;
      }
    }
    async function deleteAlias(btn) {
      var id = Number((btn && btn.dataset && btn.dataset.aliasId) || 0);
      var name = (btn && btn.dataset && btn.dataset.aliasName) || '';
      if (!id || !confirm('Delete alias "' + name + '"? The real model name keeps working.')) return;
      try {
        var res = await fetch('/admin/aliases/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: id })
        });
        var data = await res.json().catch(function () { return {}; });
        if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
        showToast('Alias "' + name + '" deleted', 'success');
        setTimeout(function () { location.reload(); }, 500);
      } catch (e) {
        showToast('Failed: ' + e.message, 'error');
      }
    }
    </script>
  `;

  return new Response(adminLayout("Aliases", "aliases", content), {
    headers: { "Content-Type": "text/html; charset=UTF-8" }
  });
}

// ─── Admin: Playground (chat against a chosen provider/model) ────────────

async function renderAdminPlayground(env, url) {
  // Enabled providers + aliases from the isolate catalog cache (the page
  // only ever lists enabled providers — a disabled provider's models must
  // be absent, exactly as in /models and routing).
  const catalog = await loadCatalog(env);
  const providers = [...(catalog.providers || [])].sort((a, b) =>
    String(a.name || "").localeCompare(String(b.name || "")));
  const aliasMap = catalog.aliasMap;

  const groups = [];
  for (const p of (providers || [])) {
    const slug = p.slug || providerSlug(p.name);
    const raw = JSON.parse(p.fetched_models || "[]");
    if (!Array.isArray(raw)) continue;
    let disabled;
    try { disabled = new Set(JSON.parse(p.disabled_models || "[]")); } catch { disabled = new Set(); }
    const models = [];
    for (const m of raw) {
      const mid = typeof m === "string" ? m : m?.id;
      if (typeof mid !== "string" || mid.length === 0) continue;
      // Alias-only catalog: offer ONLY the public aliases of this real id —
      // the raw upstream id must not appear in this picker at all. A real
      // model with no alias is not offered; create one at /admin/aliases.
      const covering = Object.keys(aliasMap).filter(a => aliasMatchesModel(aliasMap[a], mid));
      for (const a of covering) models.push({ mid: a, hidden: disabled.has(mid), alias: "" });
    }
    if (models.length === 0) continue;
    groups.push({ name: p.name, slug, models });
  }

  const totalModels = groups.reduce((n, g) => n + g.models.length, 0);

  // Hidden models are deliberately included: the point of a playground is to
  // try a model before publishing it to /models. They are marked, not omitted.
  const optionGroups = groups.map(g => `
    <optgroup label="${escapeHtml(g.name)} (${escapeHtml(g.slug)})">
      ${g.models.map(m => `<option value="${escapeHtml(g.slug + "/" + m.mid)}">${escapeHtml(m.mid)}${m.hidden ? ' · hidden' : ''}</option>`).join("")}
    </optgroup>`).join("");

  const content = `
    <div class="page-header">
      <div class="page-header-left">
        <h2>Playground</h2>
        <p>Send a message to any model on an enabled provider and watch the reply stream back</p>
      </div>
      <div class="page-header-actions">
        <button class="btn btn-secondary btn-sm" id="clear-btn" title="Clear the conversation">Clear</button>
      </div>
    </div>

    ${totalModels === 0 ? `
    <div class="alert alert-blue">
      <span>ⓘ</span>
      <span>No models available yet. Add a provider at <a href="/admin/providers" style="color:var(--accent-blue)">Providers</a> and fetch its models first.</span>
    </div>` : ""}

    <div class="pg-grid">
      <div class="pg-chat-card">
        <div class="pg-toolbar">
          <div class="form-group pg-model-group">
            <label>Model</label>
            <select id="pg-model" ${totalModels === 0 ? 'disabled' : ''}>
              ${optionGroups || '<option value="">No models available</option>'}
            </select>
          </div>
          <div class="pg-toolbar-right">
            <span class="pg-meta" id="pg-meta"></span>
            <button class="btn btn-secondary btn-sm" id="settings-toggle" title="Show or hide settings">⚙︎ Settings</button>
          </div>
        </div>

        <div class="pg-messages" id="pg-messages">
          <div class="pg-empty" id="pg-empty">
            <div class="pg-empty-icon">💬</div>
            <div>Pick a model and send your first message.</div>
            <div class="pg-empty-hint">Switch on <strong>Stream</strong> in Settings to watch tokens arrive live.</div>
          </div>
        </div>

        <form class="pg-composer" id="pg-form" onsubmit="sendMessage(event)">
          <textarea id="pg-input" rows="1" placeholder="Type a message…  (Enter to send, Shift+Enter for a new line)"
            ${totalModels === 0 ? 'disabled' : ''}></textarea>
          <button type="submit" class="btn btn-primary" id="pg-send" ${totalModels === 0 ? 'disabled' : ''}>Send</button>
          <button type="button" class="btn btn-danger" id="pg-stop" style="display:none" onclick="stopMessage()">Stop</button>
        </form>
      </div>

      <aside class="pg-settings" id="pg-settings">
        <h3>⚙︎ Settings</h3>
        <div class="pg-settings-body">
          <div class="form-group">
            <label>System prompt</label>
            <textarea id="s-system" rows="3" placeholder="Optional — prepended to every request"></textarea>
          </div>
          <div class="form-group">
            <label>Temperature <span class="pg-val" id="v-temp">0.7</span></label>
            <input type="range" id="s-temp" min="0" max="2" step="0.1" value="0.7" oninput="document.getElementById('v-temp').textContent=this.value">
          </div>
          <div class="form-group">
            <label>Max tokens</label>
            <input type="number" id="s-maxtok" min="1" max="32000" value="1024">
          </div>
          <div class="form-group">
            <label>Top P</label>
            <input type="number" id="s-topp" min="0.01" max="1" step="0.01" value="1">
          </div>
          <label class="pg-check">
            <input type="checkbox" id="s-stream" checked>
            <span>Stream response</span>
          </label>
          <div class="pg-note">
            These settings apply to the next message you send. Numeric values are clamped server-side.
          </div>
        </div>
      </aside>
    </div>

    <style>
      .pg-grid{display:grid;grid-template-columns:1fr 300px;gap:20px;align-items:start}
      .pg-chat-card{background:var(--bg-card);backdrop-filter:blur(12px);border:1px solid var(--border-subtle);border-radius:var(--radius);display:flex;flex-direction:column;height:calc(100vh - 220px);min-height:420px;overflow:hidden}
      .pg-toolbar{display:flex;align-items:flex-end;gap:12px;padding:16px;border-bottom:1px solid var(--border-subtle);flex-wrap:wrap}
      .pg-model-group{flex:1;min-width:200px}
      .pg-toolbar-right{display:flex;align-items:center;gap:10px}
      .pg-meta{font-size:11px;color:var(--text-muted);font-family:'SF Mono',Consolas,monospace;white-space:nowrap}
      .pg-messages{flex:1;min-height:0;overflow-y:auto;padding:20px;display:flex;flex-direction:column;gap:14px}
      .pg-empty{margin:auto;text-align:center;color:var(--text-muted);font-size:13px;line-height:1.8}
      .pg-empty-icon{font-size:32px;margin-bottom:8px;opacity:0.5}
      .pg-empty-hint{font-size:12px;margin-top:6px}
      .pg-msg{max-width:85%;padding:12px 16px;border-radius:14px;font-size:13px;line-height:1.65;white-space:pre-wrap;word-break:break-word}
      .pg-msg.user{align-self:flex-end;background:linear-gradient(135deg,rgba(59,130,246,0.18),rgba(139,92,246,0.18));border:1px solid rgba(59,130,246,0.25);color:var(--text-primary)}
      .pg-msg.assistant{align-self:flex-start;background:rgba(255,255,255,0.03);border:1px solid var(--border-subtle);color:var(--text-primary)}
      .pg-msg.error{align-self:flex-start;background:rgba(244,63,94,0.08);border:1px solid rgba(244,63,94,0.2);color:var(--accent-rose);font-size:12px}
      .pg-msg-meta{font-size:10px;color:var(--text-muted);margin-top:8px;font-family:'SF Mono',Consolas,monospace}
      .pg-caret{display:inline-block;width:7px;height:14px;background:var(--accent-blue);vertical-align:text-bottom;animation:pg-blink 1s steps(2,start) infinite}
      @keyframes pg-blink{to{visibility:hidden}}
      .pg-composer{display:flex;gap:10px;padding:16px;border-top:1px solid var(--border-subtle);align-items:flex-end}
      .pg-composer textarea{flex:1;padding:11px 14px;background:var(--bg-input);border:1px solid var(--border-subtle);border-radius:10px;color:var(--text-primary);font-size:13px;font-family:inherit;outline:none;resize:none;max-height:160px;line-height:1.5;transition:var(--transition)}
      .pg-composer textarea:focus{border-color:var(--border-active);box-shadow:0 0 0 3px rgba(59,130,246,0.08)}
      .pg-composer textarea::placeholder{color:var(--text-muted)}
      .pg-settings{background:var(--bg-card);backdrop-filter:blur(12px);border:1px solid var(--border-subtle);border-radius:var(--radius);padding:20px;position:sticky;top:20px}
      .pg-settings h3{font-size:13px;font-weight:600;color:var(--text-primary);margin-bottom:16px}
      .pg-settings-body{display:flex;flex-direction:column;gap:16px}
      .pg-settings input[type=range]{width:100%;accent-color:var(--accent-blue);cursor:pointer}
      .pg-val{color:var(--accent-blue);font-family:'SF Mono',Consolas,monospace;text-transform:none;letter-spacing:0}
      .pg-check{display:flex;align-items:center;gap:9px;font-size:12px;color:var(--text-secondary);cursor:pointer}
      .pg-check input{accent-color:var(--accent-green);width:15px;height:15px;cursor:pointer}
      .pg-note{font-size:11px;color:var(--text-muted);line-height:1.6;padding-top:4px;border-top:1px solid var(--border-subtle)}
      .pg-settings.collapsed .pg-settings-body{display:none}
      @media(max-width:768px){
        .pg-grid{grid-template-columns:1fr;gap:14px}
        .pg-chat-card{height:auto;min-height:0}
        .pg-messages{height:52vh;min-height:220px}
        .pg-settings{position:static}
        .pg-msg{max-width:92%}
      }
    </style>

    <script>
    // NB: not named "history" — that collides with the read-only window.history,
    // so history.push() throws and every send silently dies.
    var convo = [];   // [{role, content}] — the conversation we resend each turn
    var controller = null;

    function showToast(message, type) {
      var existing = document.querySelector('.toast');
      if (existing) existing.remove();
      var t = document.createElement('div');
      t.className = 'toast';
      var ok = type !== 'error';
      t.style.cssText = 'position:fixed;bottom:24px;right:24px;z-index:500;padding:12px 18px;border-radius:10px;font-size:13px;font-weight:600;backdrop-filter:blur(12px);box-shadow:0 8px 32px rgba(0,0,0,0.4);' +
        (ok ? 'background:rgba(16,185,129,0.15);color:#10b981;border:1px solid rgba(16,185,129,0.3)'
            : 'background:rgba(244,63,94,0.15);color:#f43f5e;border:1px solid rgba(244,63,94,0.3)');
      t.textContent = message;
      document.body.appendChild(t);
      setTimeout(function () { t.remove(); }, 2500);
    }

    document.getElementById('settings-toggle').addEventListener('click', function () {
      document.getElementById('pg-settings').classList.toggle('collapsed');
    });

    document.getElementById('clear-btn').addEventListener('click', function () {
      convo = [];
      document.getElementById('pg-messages').innerHTML = '';
      var msgs = document.getElementById('pg-messages');
      var empty = document.createElement('div');
      empty.className = 'pg-empty';
      empty.id = 'pg-empty';
      var icon = document.createElement('div'); icon.className = 'pg-empty-icon'; icon.textContent = '💬';
      var line1 = document.createElement('div'); line1.textContent = 'Pick a model and send your first message.';
      var line2 = document.createElement('div'); line2.className = 'pg-empty-hint';
      line2.textContent = 'Switch on Stream in Settings to watch tokens arrive live.';
      empty.appendChild(icon); empty.appendChild(line1); empty.appendChild(line2);
      msgs.appendChild(empty);
    });

    // Auto-grow the textarea, capped by the CSS max-height
    var input = document.getElementById('pg-input');
    input.addEventListener('input', function () {
      this.style.height = 'auto';
      this.style.height = Math.min(160, this.scrollHeight) + 'px';
    });
    // Enter sends, Shift+Enter inserts a newline
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); this.form.requestSubmit(); }
    });

    function clearEmptyState() {
      var empty = document.getElementById('pg-empty');
      if (empty) empty.remove();
    }

    // All model output goes through textContent — no innerHTML, no markdown
    // parser, so a reply can never inject markup into the admin page.
    function addMessage(role, text, meta) {
      clearEmptyState();
      var wrap = document.createElement('div');
      wrap.className = 'pg-msg ' + role;
      var body = document.createElement('div');
      body.textContent = text;
      wrap.appendChild(body);
      var metaEl = null;
      if (meta !== undefined) {
        metaEl = document.createElement('div');
        metaEl.className = 'pg-msg-meta';
        metaEl.textContent = meta || '';
        wrap.appendChild(metaEl);
      }
      document.getElementById('pg-messages').appendChild(wrap);
      scrollToBottom();
      return { wrap: wrap, body: body, meta: metaEl };
    }

    function scrollToBottom() {
      var box = document.getElementById('pg-messages');
      box.scrollTop = box.scrollHeight;
    }

    function setBusy(busy) {
      document.getElementById('pg-send').style.display = busy ? 'none' : '';
      document.getElementById('pg-stop').style.display = busy ? '' : 'none';
      document.getElementById('pg-model').disabled = busy;
    }

    function stopMessage() {
      if (controller) controller.abort();
    }

    function readSettings() {
      var topp = parseFloat(document.getElementById('s-topp').value);
      return {
        system: document.getElementById('s-system').value,
        temperature: parseFloat(document.getElementById('s-temp').value),
        max_tokens: parseInt(document.getElementById('s-maxtok').value, 10),
        top_p: isNaN(topp) ? 1 : topp,
        stream: document.getElementById('s-stream').checked
      };
    }

    async function sendMessage(event) {
      if (event) event.preventDefault();
      var box = document.getElementById('pg-input');
      var text = box.value.trim();
      var model = document.getElementById('pg-model').value;
      if (!text || !model) return;

      box.value = '';
      box.style.height = 'auto';
      addMessage('user', text);
      convo.push({ role: 'user', content: text });

      var s = readSettings();
      var started = Date.now();
      var reply = addMessage('assistant', '', '');
      var caret = document.createElement('span');
      caret.className = 'pg-caret';
      reply.body.appendChild(caret);

      setBusy(true);
      controller = new AbortController();

      try {
        var res = await fetch('/admin/playground/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            model: model,
            messages: convo,
            system: s.system,
            temperature: s.temperature,
            max_tokens: s.max_tokens,
            top_p: s.top_p,
            stream: s.stream
          })
        });

        if (s.stream && res.ok && res.body) {
          await consumeStream(res, reply, caret, started);
        } else {
          var data = await res.json().catch(function () { return null; });
          caret.remove();
          if (!data || !data.ok) {
            var msg = (data && data.error) || ('HTTP ' + res.status);
            reply.wrap.className = 'pg-msg error';
            reply.body.textContent = msg;
            reply.meta.textContent = '';
            convo.pop(); // the turn never completed — don't resend it
            showToast('Request failed', 'error');
            return;
          }
          reply.body.textContent = data.reply || '(empty reply)';
          reply.meta.textContent = describeUsage(data.usage, Date.now() - started, data.provider);
          convo.push({ role: 'assistant', content: data.reply || '' });
        }
      } catch (e) {
        caret.remove();
        if (e.name === 'AbortError') {
          // Keep whatever streamed in before Stop was pressed
          reply.meta.textContent = (reply.meta.textContent ? reply.meta.textContent + ' · ' : '') + 'stopped';
          if (reply.body.textContent) convo.push({ role: 'assistant', content: reply.body.textContent });
        } else {
          reply.wrap.className = 'pg-msg error';
          reply.body.textContent = e.message || 'Request failed';
          convo.pop();
        }
      } finally {
        controller = null;
        setBusy(false);
        scrollToBottom();
      }
    }

    async function consumeStream(res, reply, caret, started) {
      var reader = res.body.getReader();
      var decoder = new TextDecoder();
      var buffer = '';
      var accumulated = '';
      var usage = null;
      var provider = '';

      while (true) {
        var chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });

        // Parse line by line and keep the trailing partial line. This handles
        // both \\n and \\r\\n framing without needing to split whole SSE events.
        var lines = buffer.split('\\n');
        buffer = lines.pop();

        for (var j = 0; j < lines.length; j++) {
          var line = lines[j].replace(/\\r$/, '').trim();
          if (line.indexOf('data:') !== 0) continue;
          var payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          var json;
          try { json = JSON.parse(payload); } catch (e) { continue; }

          if (json.usage) usage = json.usage;
          if (json.provider) provider = json.provider;
          // Some proxies wrap the chunk — unwrap a single-element array too
          var choice = Array.isArray(json) ? json[0] && json[0].choices && json[0].choices[0]
                                            : json.choices && json.choices[0];
          if (!choice) continue;
          var delta = choice.delta ? choice.delta.content : null;
          if (typeof delta === 'string' && delta.length > 0) {
            accumulated += delta;
            reply.body.textContent = accumulated; // textContent, never innerHTML
            scrollToBottom();
          }
        }
      }

      caret.remove();
      if (!accumulated) {
        reply.body.textContent = '(empty reply)';
      }
      reply.meta.textContent = describeUsage(usage, Date.now() - started, provider, accumulated);
      convo.push({ role: 'assistant', content: accumulated });
    }

    function describeUsage(usage, elapsed, provider, text) {
      var parts = [];
      if (provider) parts.push(provider);
      if (usage && usage.total_tokens) parts.push(usage.total_tokens + ' tokens');
      else if (usage && usage.completion_tokens) parts.push(usage.completion_tokens + ' tokens');
      else if (text) parts.push('~' + Math.ceil(text.length / 4) + ' tokens (est.)');
      parts.push(elapsed + ' ms');
      return parts.join(' · ');
    }
    </script>
  `;

  return new Response(adminLayout("Playground", "playground", content), {
    headers: { "Content-Type": "text/html; charset=UTF-8" }
  });
}

// ─── Admin: Tokens Tab ──────────────────────────────────────────────────

async function renderAdminTokens(env, url) {
  const { results: tokens } = await env.DB.prepare(
    "SELECT * FROM api_keys ORDER BY created_at DESC"
  ).all();

  const totalCount = tokens ? tokens.length : 0;
  const enabledCount = tokens ? tokens.filter(t => t.enabled === 1).length : 0;

  const totalsByKey = {};
  try {
    const { results: totRows } = await env.DB.prepare(
      "SELECT api_key_id, total_tokens FROM api_key_totals"
    ).all();
    for (const r of (totRows || [])) totalsByKey[r.api_key_id] = Math.max(0, Math.floor(Number(r.total_tokens) || 0));
  } catch (e) { /* totals table not ready yet */ }

  const tokenRows = (tokens || []).map(t => {
    const limit = normalizeTokenLimit(t.token_limit);
    const used = totalsByKey[t.id] || 0;
    const exhausted = limit > 0 && used >= limit;
    const pct = limit > 0 ? Math.min(100, Math.floor((used / limit) * 100)) : 0;
    const limitCell = limit > 0
      ? `<div style="min-width:140px"><div style="font-size:11px;color:${exhausted ? 'var(--accent-rose)' : 'var(--text-secondary)'}">${used.toLocaleString("en-US")} / ${limit.toLocaleString("en-US")}${exhausted ? ' — <strong>exhausted</strong>' : ''}</div><div style="height:6px;border-radius:99px;background:rgba(255,255,255,0.06);overflow:hidden;margin-top:4px"><div style="height:100%;width:${pct}%;background:${pct >= 90 ? 'var(--accent-rose)' : pct >= 70 ? 'var(--accent-amber)' : 'var(--accent-cyan)'}"></div></div></div>`
      : `<span style="font-size:11px;color:var(--text-muted)">Unlimited</span>`;
    const statusBadge = exhausted
      ? '<span class="badge badge-rose">Limit reached</span>'
      : t.enabled === 1
      ? '<span class="badge badge-green">Active</span>'
      : '<span class="badge badge-rose">Disabled</span>';
    const lastUsed = t.last_used_at ? new Date(t.last_used_at + 'Z').toLocaleDateString() : 'Never';
    const created = t.created_at ? new Date(t.created_at + 'Z').toLocaleDateString() : 'Unknown';

    return `<tr data-name="${escapeHtml((t.name || '').toLowerCase())}">
      <td><strong>${escapeHtml(t.name)}</strong></td>
      <td><span class="mono" style="color:var(--accent-cyan)">${t.key_prefix}</span></td>
      <td>${statusBadge}</td>
      <td>${limitCell}</td>
      <td style="color:var(--text-secondary)">${created}</td>
      <td style="color:var(--text-secondary)">${lastUsed}</td>
      <td>
        <div style="display:flex;gap:6px">
          <form method="POST" action="/admin/tokens/toggle" style="display:inline">
            <input type="hidden" name="id" value="${t.id}">
            <button type="submit" class="btn-icon ${t.enabled === 1 ? 'edit' : ''}" title="${t.enabled === 1 ? 'Disable' : 'Enable'}">
              ${t.enabled === 1 ? '⏸' : '▶'}
            </button>
          </form>
          <button class="btn-icon edit" title="Rename" data-name="${escapeHtml(t.name || '')}" onclick="openRenameModal(${t.id}, this)">✏️</button>
          <button class="btn-icon edit" title="Token usage limit" data-limit="${limit}" onclick="openLimitModal(${t.id}, this)">🎚️</button>
          <form method="POST" action="/admin/tokens/delete" style="display:inline" onsubmit="return confirm('Delete this token?')">
            <input type="hidden" name="id" value="${t.id}">
            <button type="submit" class="btn-icon danger" title="Delete">🗑</button>
          </form>
        </div>
      </td>
    </tr>`;
  }).join('');

  const content = `
    <style>
      .modal-overlay{display:none;position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.6);backdrop-filter:blur(8px);z-index:200;align-items:center;justify-content:center}
      .modal-overlay.show{display:flex}
      .modal{background:var(--bg-secondary);backdrop-filter:blur(24px);border:1px solid var(--border-subtle);border-radius:var(--radius-xl);padding:28px;width:90%;max-width:500px;box-shadow:0 25px 60px rgba(0,0,0,0.5)}
      .modal-header{display:flex;justify-content:space-between;align-items:center;margin-bottom:20px}
      .modal-header h3{margin:0;font-size:16px;font-weight:700;color:var(--text-primary)}
      .modal-close{background:none;border:none;color:var(--text-muted);font-size:24px;cursor:pointer;padding:0;line-height:1;transition:var(--transition)}
      .modal-close:hover{color:var(--text-primary)}
    </style>

    <div class="page-header">
      <div class="page-header-left">
        <h2>API Tokens</h2>
        <p>Manage API keys for proxy access</p>
      </div>
      <div class="page-header-actions">
        <button class="btn btn-primary" onclick="document.getElementById('createTokenModal').classList.add('show')">
          + Create Token
        </button>
      </div>
    </div>

    <div class="stat-grid">
      <div class="stat-card blue">
        <div class="label">Total Tokens</div>
        <div class="value">${totalCount}</div>
      </div>
      <div class="stat-card green">
        <div class="label">Active</div>
        <div class="value">${enabledCount}</div>
      </div>
      <div class="stat-card rose">
        <div class="label">Disabled</div>
        <div class="value">${totalCount - enabledCount}</div>
      </div>
    </div>

    <div class="table-wrap">
      <div style="padding:12px 16px;border-bottom:1px solid var(--border-subtle)">
        <input type="text" id="tokenSearch" placeholder="Search tokens..." oninput="filterTokens()" style="width:100%;padding:10px 14px;background:var(--bg-input);border:1px solid var(--border-subtle);border-radius:10px;color:var(--text-primary);font-size:13px;outline:none">
      </div>
      <div class="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Key Prefix</th>
              <th>Status</th>
              <th>Usage / token limit</th>
              <th>Created</th>
              <th>Last Used</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody id="tokenTableBody">
            ${tokenRows || '<tr><td colspan="7" style="text-align:center;color:var(--text-muted);padding:40px">No tokens yet. Create one to get started.</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>

    <div style="margin-top:24px;padding:16px;background:var(--bg-card);border:1px solid var(--border-subtle);border-radius:var(--radius)">
      <h3 style="font-size:14px;font-weight:600;margin-bottom:8px">Usage</h3>
      <p style="font-size:13px;color:var(--text-secondary);margin-bottom:12px">Include your API key in requests:</p>
      <pre style="background:rgba(0,0,0,0.3);padding:12px;border-radius:8px;font-size:12px;color:var(--accent-cyan);overflow-x:auto">curl -H "Authorization: Bearer sk-your-key-here" https://your-worker.dev/v1/chat/completions</pre>
    </div>

    <!-- Create Token Modal -->
    <div class="modal-overlay" id="createTokenModal">
      <div class="modal">
        <div class="modal-header">
          <h3>Create New Token</h3>
          <button class="modal-close" onclick="this.closest('.modal-overlay').classList.remove('show')">&times;</button>
        </div>
        <form method="POST" action="/admin/tokens/create">
          <div class="form-group" style="margin-bottom:16px">
            <label>Token Name</label>
            <input type="text" name="name" required placeholder="e.g., My App, VSCode, Cline" style="width:100%;padding:11px 14px;background:var(--bg-input);border:1px solid var(--border-subtle);border-radius:10px;color:var(--text-primary);font-size:13px;outline:none">
          </div>
          <div class="form-group" style="margin-bottom:16px">
            <label>Token usage limit (lifetime of this key — leave blank or 0 for unlimited)</label>
            <input type="number" name="token_limit" min="0" step="1" placeholder="e.g. 10000000" style="width:100%;padding:11px 14px;background:var(--bg-input);border:1px solid var(--border-subtle);border-radius:10px;color:var(--text-primary);font-size:13px;outline:none">
            <small style="color:var(--text-muted);display:block;margin-top:6px">Once usage reaches this limit, further requests are rejected with 429 and the consumer gets a "Token limit reached" warning.</small>
          </div>
          <div style="display:flex;gap:8px;justify-content:flex-end">
            <button type="button" onclick="this.closest('.modal-overlay').classList.remove('show')" class="btn btn-secondary">Cancel</button>
            <button type="submit" class="btn btn-primary">Create Token</button>
          </div>
        </form>
      </div>
    </div>

    <!-- Rename Token Modal -->
    <div class="modal-overlay" id="renameTokenModal">
      <div class="modal">
        <div class="modal-header">
          <h3>Rename Token</h3>
          <button class="modal-close" onclick="this.closest('.modal-overlay').classList.remove('show')">&times;</button>
        </div>
        <form method="POST" action="/admin/tokens/rename">
          <input type="hidden" name="id" id="rn-id">
          <div class="form-group" style="margin-bottom:16px">
            <label>New Name</label>
            <input type="text" name="name" id="rn-name" required style="width:100%;padding:11px 14px;background:var(--bg-input);border:1px solid var(--border-subtle);border-radius:10px;color:var(--text-primary);font-size:13px;outline:none">
          </div>
          <div style="display:flex;gap:8px;justify-content:flex-end">
            <button type="button" onclick="this.closest('.modal-overlay').classList.remove('show')" class="btn btn-secondary">Cancel</button>
            <button type="submit" class="btn btn-primary">Rename</button>
          </div>
        </form>
      </div>
    </div>

    <!-- Token Limit Modal -->
    <div class="modal-overlay" id="limitTokenModal">
      <div class="modal">
        <div class="modal-header">
          <h3>Token usage limit</h3>
          <button class="modal-close" onclick="this.closest('.modal-overlay').classList.remove('show')">&times;</button>
        </div>
        <form method="POST" action="/admin/tokens/set-limit">
          <input type="hidden" name="id" id="lt-id">
          <div class="form-group" style="margin-bottom:16px">
            <label>Token limit (0 = unlimited)</label>
            <input type="number" name="token_limit" id="lt-limit" min="0" step="1" placeholder="e.g. 10000000" required style="width:100%;padding:11px 14px;background:var(--bg-input);border:1px solid var(--border-subtle);border-radius:10px;color:var(--text-primary);font-size:13px;outline:none">
            <small style="color:var(--text-muted);display:block;margin-top:6px">Existing usage is kept; only the limit changes. To free an exhausted key, raise the limit or set it to 0.</small>
          </div>
          <div style="display:flex;gap:8px;justify-content:flex-end">
            <button type="button" onclick="this.closest('.modal-overlay').classList.remove('show')" class="btn btn-secondary">Cancel</button>
            <button type="submit" class="btn btn-primary">Save limit</button>
          </div>
        </form>
      </div>
    </div>

    <style>
      .modal-overlay{display:none;position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.6);backdrop-filter:blur(8px);z-index:200;align-items:center;justify-content:center}
      .modal-overlay.show{display:flex}
      .modal{background:var(--bg-secondary);backdrop-filter:blur(24px);border:1px solid var(--border-subtle);border-radius:var(--radius-xl);padding:28px;width:90%;max-width:500px;box-shadow:0 25px 60px rgba(0,0,0,0.5)}
      .modal-header{display:flex;justify-content:space-between;align-items:center;margin-bottom:20px}
      .modal-header h3{margin:0;font-size:16px;font-weight:700;color:var(--text-primary)}
      .modal-close{background:none;border:none;color:var(--text-muted);font-size:24px;cursor:pointer;padding:0;line-height:1;transition:var(--transition)}
      .modal-close:hover{color:var(--text-primary)}
    </style>

    <script>
    function filterTokens() {
      var q = document.getElementById('tokenSearch').value.toLowerCase();
      var rows = document.querySelectorAll('#tokenTableBody tr');
      rows.forEach(function(row) {
        var name = row.getAttribute('data-name') || '';
        row.style.display = name.includes(q) ? '' : 'none';
      });
    }
    function openLimitModal(id, btn) {
      document.getElementById('lt-id').value = id;
      document.getElementById('lt-limit').value = (btn && btn.dataset && btn.dataset.limit) || '0';
      document.getElementById('limitTokenModal').classList.add('show');
    }
    function openRenameModal(id, btn) {
      document.getElementById('rn-id').value = id;
      document.getElementById('rn-name').value = (btn && btn.dataset && btn.dataset.name) || '';
      document.getElementById('renameTokenModal').classList.add('show');
    }
    </script>
  `;

  return new Response(adminLayout("API Tokens", "tokens", content), {
    headers: { "Content-Type": "text/html; charset=UTF-8" }
  });
}

// ─── Admin: API Docs Tab ────────────────────────────────────────────────

async function renderAdminDocs(env) {
  const content = `
  <style>
    .docs-section{margin-bottom:40px}
    .docs-section h2{font-size:20px;font-weight:700;margin-bottom:16px;color:var(--text-primary);display:flex;align-items:center;gap:8px}
    .docs-section h3{font-size:15px;font-weight:600;margin:20px 0 10px;color:var(--text-primary)}
    .base-url-box{background:var(--glass-bg);border:1px solid var(--glass-border);border-radius:12px;padding:16px 20px;margin-bottom:16px;display:flex;align-items:center;justify-content:space-between;gap:12px;backdrop-filter:blur(12px)}
    .base-url-box .url{font-family:'SF Mono',SFMono-Regular,Menlo,Consolas,monospace;font-size:14px;color:var(--accent);word-break:break-all}
    .auth-box{background:rgba(234,179,8,0.08);border:1px solid rgba(234,179,8,0.2);border-radius:12px;padding:16px 20px;margin-bottom:16px}
    .auth-box .label{font-size:13px;color:var(--text-secondary);margin-bottom:6px}
    .endpoint-card{background:var(--glass-bg);border:1px solid var(--glass-border);border-radius:12px;margin-bottom:16px;overflow:hidden;backdrop-filter:blur(12px)}
    .endpoint-header{padding:14px 20px;display:flex;align-items:center;gap:12px;border-bottom:1px solid var(--border-subtle);cursor:pointer;transition:background 0.2s}
    .endpoint-header:hover{background:rgba(255,255,255,0.03)}
    .method-badge{padding:4px 10px;border-radius:6px;font-weight:700;font-size:11px;text-transform:uppercase;letter-spacing:0.5px;min-width:50px;text-align:center}
    .method-get{background:rgba(59,130,246,0.15);color:#60a5fa;border:1px solid rgba(59,130,246,0.3)}
    .method-post{background:rgba(34,197,94,0.15);color:#4ade80;border:1px solid rgba(34,197,94,0.3)}
    .endpoint-path{font-family:'SF Mono',SFMono-Regular,Menlo,Consolas,monospace;font-size:14px;color:var(--text-primary)}
    .endpoint-desc{font-size:13px;color:var(--text-secondary);margin-left:auto}
    .endpoint-body{padding:0;display:none}
    .endpoint-body.open{display:block}
    .endpoint-body-inner{padding:20px}
    .code-wrapper{position:relative;margin:10px 0}
    .code-wrapper pre{background:#0d1425;border:1px solid var(--border-subtle);border-radius:8px;padding:14px 16px;overflow-x:auto;font-size:13px;line-height:1.5;margin:0;font-family:'SF Mono',SFMono-Regular,Menlo,Consolas,monospace;color:#e2e8f0}
    .code-wrapper .copy-btn{position:absolute;top:8px;right:8px;background:rgba(99,102,241,0.2);border:1px solid rgba(99,102,241,0.3);color:#a5b4fc;padding:5px 10px;border-radius:6px;cursor:pointer;font-size:11px;font-weight:500;transition:all 0.2s;z-index:2}
    .code-wrapper .copy-btn:hover{background:rgba(99,102,241,0.35);transform:scale(1.05)}
    .code-wrapper .copy-btn.copied{background:rgba(34,197,94,0.2);border-color:rgba(34,197,94,0.3);color:#4ade80}
    .param-table{width:100%;border-collapse:collapse;margin:10px 0}
    .param-table th,.param-table td{padding:10px 14px;text-align:left;font-size:13px;border-bottom:1px solid var(--border-subtle)}
    .param-table th{color:var(--text-secondary);font-weight:600;font-size:12px;text-transform:uppercase;letter-spacing:0.5px}
    .param-table td:first-child{font-family:'SF Mono',SFMono-Regular,Menlo,Consolas,monospace;color:var(--accent);font-size:13px}
    .param-required{color:#f87171;font-size:11px;font-weight:600}
    .param-optional{color:var(--text-secondary);font-size:11px}
    .info-card{background:rgba(99,102,241,0.08);border:1px solid rgba(99,102,241,0.2);border-radius:12px;padding:16px 20px;margin:16px 0}
    .info-card p{color:var(--text-secondary);font-size:13px;line-height:1.6}
    .info-card code{background:rgba(99,102,241,0.15);padding:2px 6px;border-radius:4px;font-size:12px;color:var(--accent)}
    .format-tabs{display:flex;gap:8px;margin-bottom:16px;flex-wrap:wrap}
    .format-tab{padding:6px 14px;border-radius:8px;font-size:13px;font-weight:500;cursor:pointer;border:1px solid var(--border-subtle);background:var(--glass-bg);color:var(--text-secondary);transition:all 0.2s}
    .format-tab.active{background:rgba(99,102,241,0.15);border-color:rgba(99,102,241,0.3);color:var(--accent)}
    .format-tab:hover{border-color:rgba(99,102,241,0.3)}
    .format-panel{display:none}
    .format-panel.active{display:block}
  </style>

  <div class="page-header">
    <div>
      <h1 class="page-title">API Documentation</h1>
      <p class="page-desc">How to authenticate and call your CFRouter endpoints</p>
    </div>
  </div>

  <!-- Base URL -->
  <div class="docs-section">
    <h2>Base URL</h2>
    <div class="base-url-box">
      <span class="url" id="baseUrl"></span>
      <button class="copy-btn" onclick="copyText(document.getElementById('baseUrl').textContent)">📋 Copy</button>
    </div>
  </div>

  <!-- Authentication -->
  <div class="docs-section">
    <h2>Authentication</h2>
    <div class="auth-box">
      <div class="label">Send your API key in whichever header your client uses — all three are accepted:</div>
      <div class="code-wrapper">
        <button class="copy-btn" onclick="copyCode(this)">📋 Copy</button>
        <pre><code>Authorization: Bearer sk-your-api-key-here   # OpenAI SDK, Cline, Continue
x-api-key: sk-your-api-key-here             # Anthropic SDK, Claude Code
x-goog-api-key: sk-your-api-key-here        # Gemini SDK</code></pre>
      </div>
    </div>
    <div class="info-card">
      <p>Create API tokens from the <a href="/admin/tokens" style="color:var(--accent)">Tokens</a> page. Gateway tokens start with <code>sk-</code> — don't confuse them with your provider's own API keys, which stay in the <a href="/admin/providers" style="color:var(--accent)">Providers</a> page and never leave the Worker.</p>
    </div>
  </div>

  <!-- Connect a coding agent -->
  <div class="docs-section">
    <h2>Connect a Coding Agent</h2>
    <div class="info-card">
      <p>Claude Code and Cline drive every file edit and shell command through <strong>tool calls</strong>. The gateway supports tool calling on all three dialects, in streaming and non-streaming mode. You need three things:</p>
      <table class="param-table">
        <tr><td><strong>Base URL</strong></td><td><code>https://YOUR_WORKER.workers.dev/v1</code> (Claude Code: drop the <code>/v1</code>)</td></tr>
        <tr><td><strong>API key</strong></td><td>your gateway token, from the Tokens page</td></tr>
        <tr><td><strong>Model</strong></td><td><code>slug/model</code>, e.g. <code>openai/gpt-4o</code></td></tr>
      </table>
    </div>

    <div class="format-tabs">
      <button class="format-tab active" onclick="showFormatTab(event, 'fmt-claude')">Claude Code</button>
      <button class="format-tab" onclick="showFormatTab(event, 'fmt-cline')">Cline</button>
      <button class="format-tab" onclick="showFormatTab(event, 'fmt-continue')">Continue</button>
    </div>

    <div id="fmt-claude" class="format-panel active">
      <div class="endpoint-card">
        <div class="endpoint-header" onclick="toggleEndpoint(this)">
          <span class="method-badge method-post">ENV</span>
          <span class="endpoint-path">Claude Code</span>
          <span class="endpoint-desc">Anthropic Messages API via /v1/messages</span>
        </div>
        <div class="endpoint-body">
          <div class="endpoint-body-inner">
            <div class="code-wrapper">
              <button class="copy-btn" onclick="copyCode(this)">📋 Copy</button>
              <pre><code>export ANTHROPIC_BASE_URL="https://YOUR_WORKER.workers.dev"
export ANTHROPIC_API_KEY="sk-your-api-key-here"
export ANTHROPIC_MODEL="openai/gpt-4o"

claude</code></pre>
            </div>
            <div class="info-card">
              <p><code>ANTHROPIC_BASE_URL</code> takes no <code>/v1</code> suffix — Claude Code appends <code>/v1/messages</code> itself. Prefer <code>ANTHROPIC_API_KEY</code> (sent as <code>x-api-key</code>) over <code>ANTHROPIC_AUTH_TOKEN</code>; both work, but the former is the header Claude Code expects.</p>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div id="fmt-cline" class="format-panel">
      <div class="endpoint-card">
        <div class="endpoint-header" onclick="toggleEndpoint(this)">
          <span class="method-badge method-post">UI</span>
          <span class="endpoint-path">Cline</span>
          <span class="endpoint-desc">Settings panel</span>
        </div>
        <div class="endpoint-body">
          <div class="endpoint-body-inner">
            <table class="param-table">
              <tr><td><strong>API Provider</strong></td><td>OpenAI Compatible</td></tr>
              <tr><td><strong>Base URL</strong></td><td><code>https://YOUR_WORKER.workers.dev/v1</code></td></tr>
              <tr><td><strong>API Key</strong></td><td>your <code>sk-...</code> gateway token</td></tr>
              <tr><td><strong>Model ID</strong></td><td><code>slug/model</code>, e.g. <code>openai/gpt-4o</code></td></tr>
            </table>
            <div class="info-card">
              <p>Cline reads <code>GET /v1/models</code> for its model dropdown. Only <strong>aliases</strong> are listed there — real provider model IDs never appear; each alias inherits its underlying model's metadata. Create aliases on the <a href="/admin/aliases" style="color:var(--accent)">Aliases</a> page and manage which are listed on the <a href="/admin/models" style="color:var(--accent)">Models</a> page.</p>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div id="fmt-continue" class="format-panel">
      <div class="endpoint-card">
        <div class="endpoint-header" onclick="toggleEndpoint(this)">
          <span class="method-badge method-post">JSON</span>
          <span class="endpoint-path">Continue</span>
          <span class="endpoint-desc">~/.continue/config.json</span>
        </div>
        <div class="endpoint-body">
          <div class="endpoint-body-inner">
            <div class="code-wrapper">
              <button class="copy-btn" onclick="copyCode(this)">📋 Copy</button>
              <pre><code>{
  "title": "CFRouter",
  "provider": "openai",
  "model": "openai/gpt-4o",
  "apiBase": "https://YOUR_WORKER.workers.dev/v1",
  "apiKey": "sk-your-api-key-here"
}</code></pre>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div class="info-card">
      <p><strong>Agent hangs with no output?</strong> Check the provider's Base URL ends in <code>/v1</code> and its token is valid — test it from the <a href="/admin/playground" style="color:var(--accent)">Playground</a>. <strong><code>404 Unknown provider slug?</code></strong> The error lists the slugs that exist; check the <a href="/admin/providers" style="color:var(--accent)">Providers</a> page. <strong><code>400</code> naming a credential field?</strong> That provider needs a second value on every key (an account id, a resource name) — add it on the key in the <a href="/admin/providers" style="color:var(--accent)">Providers</a> page.</p>
    </div>
  </div>

  <!-- Endpoints -->
  <div class="docs-section">
    <h2>Endpoints</h2>

    <!-- GET /v1/models -->
    <div class="endpoint-card">
      <div class="endpoint-header" onclick="toggleEndpoint(this)">
        <span class="method-badge method-get">GET</span>
        <span class="endpoint-path">/v1/models</span>
        <span class="endpoint-desc">List all available models</span>
      </div>
      <div class="endpoint-body">
        <div class="endpoint-body-inner">
          <h3>cURL</h3>
          <div class="code-wrapper">
            <button class="copy-btn" onclick="copyCode(this)">📋 Copy</button>
            <pre><code>curl -H "Authorization: Bearer sk-your-api-key-here" \\
  https://YOUR_WORKER.workers.dev/v1/models</code></pre>
          </div>
          <h3>Response</h3>
          <div class="code-wrapper">
            <button class="copy-btn" onclick="copyCode(this)">📋 Copy</button>
            <pre><code>{
  "object": "list",
  "data": [
    { "id": "gpt-4o", "object": "model", "owned_by": "cfrouter" },
    { "id": "sonnet", "object": "model", "owned_by": "cfrouter" }
  ]
}</code></pre>
          </div>
        </div>
      </div>
    </div>

    <!-- POST /v1/chat/completions -->
    <div class="endpoint-card">
      <div class="endpoint-header" onclick="toggleEndpoint(this)">
        <span class="method-badge method-post">POST</span>
        <span class="endpoint-path">/v1/chat/completions</span>
        <span class="endpoint-desc">OpenAI-compatible chat completion</span>
      </div>
      <div class="endpoint-body">
        <div class="endpoint-body-inner">
          <h3>Parameters</h3>
          <table class="param-table">
            <tr><th>Parameter</th><th>Type</th><th>Required</th><th>Description</th></tr>
            <tr><td>model</td><td>string</td><td><span class="param-required">Required</span></td><td>Model ID (e.g. <code>openai/gpt-4o</code>)</td></tr>
            <tr><td>messages</td><td>array</td><td><span class="param-required">Required</span></td><td>Array of message objects with <code>role</code> and <code>content</code></td></tr>
            <tr><td>temperature</td><td>number</td><td><span class="param-optional">Optional</span></td><td>Sampling temperature (0-2). Default: 1</td></tr>
            <tr><td>max_tokens</td><td>integer</td><td><span class="param-optional">Optional</span></td><td>Maximum tokens to generate</td></tr>
            <tr><td>stream</td><td>boolean</td><td><span class="param-optional">Optional</span></td><td>Enable SSE streaming. Default: false</td></tr>
          </table>
          <h3>cURL</h3>
          <div class="code-wrapper">
            <button class="copy-btn" onclick="copyCode(this)">📋 Copy</button>
            <pre><code>curl -X POST https://YOUR_WORKER.workers.dev/v1/chat/completions \\
  -H "Authorization: Bearer sk-your-api-key-here" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "openai/gpt-4o",
    "messages": [
      {"role": "system", "content": "You are a helpful assistant."},
      {"role": "user", "content": "Hello!"}
    ],
    "temperature": 0.7,
    "max_tokens": 1024
  }'</code></pre>
          </div>
          <h3>Response</h3>
          <div class="code-wrapper">
            <button class="copy-btn" onclick="copyCode(this)">📋 Copy</button>
            <pre><code>{
  "id": "chatcmpl-abc123",
  "object": "chat.completion",
  "model": "openai/gpt-4o",
  "choices": [
    {
      "index": 0,
      "message": { "role": "assistant", "content": "Hello! How can I help you today?" },
      "finish_reason": "stop"
    }
  ],
  "usage": { "prompt_tokens": 25, "completion_tokens": 10, "total_tokens": 35 }
}</code></pre>
          </div>
        </div>
      </div>
    </div>

    <!-- POST /v1/messages (Anthropic) -->
    <div class="endpoint-card">
      <div class="endpoint-header" onclick="toggleEndpoint(this)">
        <span class="method-badge method-post">POST</span>
        <span class="endpoint-path">/v1/messages</span>
        <span class="endpoint-desc">Anthropic Messages API format</span>
      </div>
      <div class="endpoint-body">
        <div class="endpoint-body-inner">
          <h3>Parameters</h3>
          <table class="param-table">
            <tr><th>Parameter</th><th>Type</th><th>Required</th><th>Description</th></tr>
            <tr><td>model</td><td>string</td><td><span class="param-required">Required</span></td><td>Model ID (e.g. <code>anthropic/claude-3.5-sonnet</code>)</td></tr>
            <tr><td>messages</td><td>array</td><td><span class="param-required">Required</span></td><td>Array of message objects with <code>role</code> and <code>content</code></td></tr>
            <tr><td>max_tokens</td><td>integer</td><td><span class="param-required">Required</span></td><td>Maximum tokens to generate</td></tr>
            <tr><td>system</td><td>string</td><td><span class="param-optional">Optional</span></td><td>System prompt</td></tr>
            <tr><td>stream</td><td>boolean</td><td><span class="param-optional">Optional</span></td><td>Enable SSE streaming. Default: false</td></tr>
            <tr><td>tools</td><td>array</td><td><span class="param-optional">Optional</span></td><td>Tool definitions as <code>[{ name, description, input_schema }]</code> — what powers coding agents</td></tr>
            <tr><td>tool_choice</td><td>object</td><td><span class="param-optional">Optional</span></td><td><code>{ "type": "auto" | "any" | "tool", "name": "..." }</code></td></tr>
          </table>
          <div class="info-card">
            <p>Tool use is fully supported, in streaming and non-streaming mode. Tools are forwarded to the provider, <code>tool_use</code> blocks come back as Anthropic content blocks, and the <code>tool_result</code> blocks you send back are converted to <code>role: "tool"</code> messages in the order the provider requires. This is the endpoint Claude Code calls.</p>
          </div>
          <h3>cURL</h3>
          <div class="code-wrapper">
            <button class="copy-btn" onclick="copyCode(this)">📋 Copy</button>
            <pre><code>curl -X POST https://YOUR_WORKER.workers.dev/v1/messages \\
  -H "Authorization: Bearer sk-your-api-key-here" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "anthropic/claude-3.5-sonnet",
    "max_tokens": 1024,
    "system": "You are a helpful assistant.",
    "messages": [
      {"role": "user", "content": "Hello!"}
    ]
  }'</code></pre>
          </div>
          <h3>Response</h3>
          <div class="code-wrapper">
            <button class="copy-btn" onclick="copyCode(this)">📋 Copy</button>
            <pre><code>{
  "id": "msg_abc123",
  "type": "message",
  "role": "assistant",
  "content": [
    { "type": "text", "text": "Hello! How can I help you today?" }
  ],
  "model": "anthropic/claude-3.5-sonnet",
  "stop_reason": "end_turn",
  "usage": { "input_tokens": 25, "output_tokens": 10 }
}</code></pre>
          </div>
        </div>
      </div>
    </div>

    <!-- POST /v1/messages/count_tokens -->
    <div class="endpoint-card">
      <div class="endpoint-header" onclick="toggleEndpoint(this)">
        <span class="method-badge method-post">POST</span>
        <span class="endpoint-path">/v1/messages/count_tokens</span>
        <span class="endpoint-desc">Estimate the token count of a request</span>
      </div>
      <div class="endpoint-body">
        <div class="endpoint-body-inner">
          <div class="info-card">
            <p>Claude Code calls this before a turn to size its context gauge. No provider implements it, so the gateway answers it locally — counting the system prompt, every message, tool inputs, tool results and the tool definitions, and weighting non-ASCII text (Persian, CJK) at roughly one token per character. It requires a valid API key and sends nothing upstream.</p>
          </div>
          <h3>cURL</h3>
          <div class="code-wrapper">
            <button class="copy-btn" onclick="copyCode(this)">📋 Copy</button>
            <pre><code>curl -X POST https://YOUR_WORKER.workers.dev/v1/messages/count_tokens \\
  -H "x-api-key: sk-your-api-key-here" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "anthropic/claude-3.5-sonnet",
    "system": "You are a helpful assistant.",
    "messages": [
      {"role": "user", "content": "Hello!"}
    ]
  }'</code></pre>
          </div>
          <h3>Response</h3>
          <div class="code-wrapper">
            <button class="copy-btn" onclick="copyCode(this)">📋 Copy</button>
            <pre><code>{ "input_tokens": 14 }</code></pre>
          </div>
        </div>
      </div>
    </div>

    <!-- POST /v1beta/models/{model}:streamGenerateContent (Gemini) -->
    <div class="endpoint-card">
      <div class="endpoint-header" onclick="toggleEndpoint(this)">
        <span class="method-badge method-post">POST</span>
        <span class="endpoint-path">/v1beta/models/{model}:streamGenerateContent</span>
        <span class="endpoint-desc">Google Gemini API format, streaming</span>
      </div>
      <div class="endpoint-body">
        <div class="endpoint-body-inner">
          <div class="info-card">
            <p>Same request body as <code>:generateContent</code>, but the response is newline-delimited JSON — one candidate chunk per line, ending with <code>{"done": true}</code>. Function calls come back as <code>functionCall</code> parts inside the candidate content.</p>
          </div>
          <h3>cURL</h3>
          <div class="code-wrapper">
            <button class="copy-btn" onclick="copyCode(this)">📋 Copy</button>
            <pre><code>curl -N -X POST "https://YOUR_WORKER.workers.dev/v1beta/models/gemini-2.0-flash:streamGenerateContent" \\
  -H "Authorization: Bearer sk-your-api-key-here" \\
  -H "Content-Type: application/json" \\
  -d '{
    "contents": [
      { "role": "user", "parts": [{ "text": "Hello!" }] }
    ]
  }'</code></pre>
          </div>
          <h3>Response</h3>
          <div class="code-wrapper">
            <button class="copy-btn" onclick="copyCode(this)">📋 Copy</button>
            <pre><code>{"candidates":[{"content":{"parts":[{"text":"Hello! "}],"role":"model"},"finishReason":"STOP"}]}
{"candidates":[{"content":{"parts":[{"text":"How can I help?"}],"role":"model"},"finishReason":"STOP"}]}
{"done":true}</code></pre>
          </div>
        </div>
      </div>
    </div>

    <!-- POST /v1beta/models/{model}:generateContent (Gemini) -->
    <div class="endpoint-card">
      <div class="endpoint-header" onclick="toggleEndpoint(this)">
        <span class="method-badge method-post">POST</span>
        <span class="endpoint-path">/v1beta/models/{model}:generateContent</span>
        <span class="endpoint-desc">Google Gemini API format</span>
      </div>
      <div class="endpoint-body">
        <div class="endpoint-body-inner">
          <h3>Parameters</h3>
          <table class="param-table">
            <tr><th>Parameter</th><th>Type</th><th>Required</th><th>Description</th></tr>
            <tr><td>contents</td><td>array</td><td><span class="param-required">Required</span></td><td>Array of content parts with <code>role</code> and <code>parts</code></td></tr>
            <tr><td>generationConfig</td><td>object</td><td><span class="param-optional">Optional</span></td><td>Configuration: <code>temperature</code>, <code>maxOutputTokens</code>, etc.</td></tr>
            <tr><td>systemInstruction</td><td>object</td><td><span class="param-optional">Optional</span></td><td>System prompt as <code>{ "parts": [{ "text": "..." }] }</code></td></tr>
          </table>
          <h3>cURL</h3>
          <div class="code-wrapper">
            <button class="copy-btn" onclick="copyCode(this)">📋 Copy</button>
            <pre><code>curl -X POST "https://YOUR_WORKER.workers.dev/v1beta/models/gemini-2.0-flash:generateContent" \\
  -H "Authorization: Bearer sk-your-api-key-here" \\
  -H "Content-Type: application/json" \\
  -d '{
    "contents": [
      { "role": "user", "parts": [{ "text": "Hello!" }] }
    ],
    "generationConfig": {
      "temperature": 0.7,
      "maxOutputTokens": 1024
    }
  }'</code></pre>
          </div>
          <h3>Response</h3>
          <div class="code-wrapper">
            <button class="copy-btn" onclick="copyCode(this)">📋 Copy</button>
            <pre><code>{
  "candidates": [
    {
      "content": {
        "parts": [{ "text": "Hello! How can I help you today?" }],
        "role": "model"
      },
      "finishReason": "STOP"
    }
  ],
  "usageMetadata": {
    "promptTokenCount": 25,
    "candidatesTokenCount": 10,
    "totalTokenCount": 35
  }
}</code></pre>
          </div>
        </div>
      </div>
    </div>

    <!-- POST /v1/embeddings -->
    <div class="endpoint-card">
      <div class="endpoint-header" onclick="toggleEndpoint(this)">
        <span class="method-badge method-post">POST</span>
        <span class="endpoint-path">/v1/embeddings</span>
        <span class="endpoint-desc">Create embeddings</span>
      </div>
      <div class="endpoint-body">
        <div class="endpoint-body-inner">
          <h3>Parameters</h3>
          <table class="param-table">
            <tr><th>Parameter</th><th>Type</th><th>Required</th><th>Description</th></tr>
            <tr><td>model</td><td>string</td><td><span class="param-required">Required</span></td><td>Embedding model ID</td></tr>
            <tr><td>input</td><td>string|array</td><td><span class="param-required">Required</span></td><td>Text(s) to embed</td></tr>
          </table>
          <h3>cURL</h3>
          <div class="code-wrapper">
            <button class="copy-btn" onclick="copyCode(this)">📋 Copy</button>
            <pre><code>curl -X POST https://YOUR_WORKER.workers.dev/v1/embeddings \\
  -H "Authorization: Bearer sk-your-api-key-here" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "openai/text-embedding-3-small",
    "input": "The quick brown fox jumps over the lazy dog"
  }'</code></pre>
          </div>
        </div>
      </div>
    </div>

    <!-- GET /v1/health -->
    <div class="endpoint-card">
      <div class="endpoint-header" onclick="toggleEndpoint(this)">
        <span class="method-badge method-get">GET</span>
        <span class="endpoint-path">/v1/health</span>
        <span class="endpoint-desc">Health check</span>
      </div>
      <div class="endpoint-body">
        <div class="endpoint-body-inner">
          <p style="color:var(--text-secondary);font-size:13px;margin-bottom:12px">No authentication required. Returns provider health status.</p>
          <h3>cURL</h3>
          <div class="code-wrapper">
            <button class="copy-btn" onclick="copyCode(this)">📋 Copy</button>
            <pre><code>curl https://YOUR_WORKER.workers.dev/v1/health</code></pre>
          </div>
          <h3>Response</h3>
          <div class="code-wrapper">
            <button class="copy-btn" onclick="copyCode(this)">📋 Copy</button>
            <pre><code>{
  "status": "healthy",
  "providers": [
    { "name": "OpenAI", "status": "healthy", "models": 5 }
  ]
}</code></pre>
          </div>
        </div>
      </div>
    </div>
  </div>

  <!-- Model ID Format -->
  <div class="docs-section">
    <h2>Model ID Format</h2>
    <div class="info-card">
      <p>Models are addressed using the format <code>provider-slug/model-name</code>. The provider slug is the name you gave when adding the provider.</p>
    </div>
    <div class="code-wrapper">
      <button class="copy-btn" onclick="copyCode(this)">📋 Copy</button>
      <pre><code>openai/gpt-4o
anthropic/claude-3.5-sonnet
google/gemini-2.0-flash
my-provider/llama-3-8b</code></pre>
    </div>
  </div>

  <!-- Streaming -->
  <div class="docs-section">
    <h2>Streaming</h2>
    <div class="info-card">
      <p>Set <code>"stream": true</code> in your request to receive Server-Sent Events (SSE). The response will be streamed chunk by chunk. Works with all three API formats (OpenAI, Anthropic, Gemini).</p>
    </div>
    <h3>Streaming cURL Example</h3>
    <div class="code-wrapper">
      <button class="copy-btn" onclick="copyCode(this)">📋 Copy</button>
      <pre><code>curl -N -X POST https://YOUR_WORKER.workers.dev/v1/chat/completions \\
  -H "Authorization: Bearer sk-your-api-key-here" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "openai/gpt-4o",
    "messages": [{"role": "user", "content": "Write a haiku"}],
    "stream": true
  }'</code></pre>
    </div>
  </div>

  <!-- JavaScript / Python Examples -->
  <div class="docs-section">
    <h2>Quick Examples</h2>

    <h3>JavaScript (fetch)</h3>
    <div class="code-wrapper">
      <button class="copy-btn" onclick="copyCode(this)">📋 Copy</button>
      <pre><code>const response = await fetch("https://YOUR_WORKER.workers.dev/v1/chat/completions", {
  method: "POST",
  headers: {
    "Authorization": "Bearer sk-your-api-key-here",
    "Content-Type": "application/json"
  },
  body: JSON.stringify({
    model: "openai/gpt-4o",
    messages: [{ role: "user", content: "Hello!" }]
  })
});
const data = await response.json();
console.log(data.choices[0].message.content);</code></pre>
    </div>

    <h3>Python (requests)</h3>
    <div class="code-wrapper">
      <button class="copy-btn" onclick="copyCode(this)">📋 Copy</button>
      <pre><code>import requests

response = requests.post(
    "https://YOUR_WORKER.workers.dev/v1/chat/completions",
    headers={
        "Authorization": "Bearer sk-your-api-key-here",
        "Content-Type": "application/json"
    },
    json={
        "model": "openai/gpt-4o",
        "messages": [{"role": "user", "content": "Hello!"}]
    }
)
data = response.json()
print(data["choices"][0]["message"]["content"])</code></pre>
    </div>

    <h3>OpenAI Python SDK</h3>
    <div class="code-wrapper">
      <button class="copy-btn" onclick="copyCode(this)">📋 Copy</button>
      <pre><code>from openai import OpenAI

client = OpenAI(
    api_key="sk-your-api-key-here",
    base_url="https://YOUR_WORKER.workers.dev/v1"
)

response = client.chat.completions.create(
    model="openai/gpt-4o",
    messages=[{"role": "user", "content": "Hello!"}]
)
print(response.choices[0].message.content)</code></pre>
    </div>
  </div>

  <script>
  // Set base URL dynamically
  document.getElementById('baseUrl').textContent = window.location.origin;

  // Toggle endpoint body
  function toggleEndpoint(header) {
    const body = header.nextElementSibling;
    body.classList.toggle('open');
  }

  // Switch the coding-agent setup tabs
  function showFormatTab(evt, panelId) {
    document.querySelectorAll('.format-panel').forEach(p => p.classList.remove('active'));
    document.querySelectorAll('.format-tab').forEach(t => t.classList.remove('active'));
    document.getElementById(panelId).classList.add('active');
    evt.currentTarget.classList.add('active');
  }

  // Copy code to clipboard
  function copyCode(btn) {
    const code = btn.parentElement.querySelector('code');
    navigator.clipboard.writeText(code.textContent).then(() => {
      btn.textContent = '✅ Copied!';
      btn.classList.add('copied');
      setTimeout(() => {
        btn.textContent = '📋 Copy';
        btn.classList.remove('copied');
      }, 2000);
    });
  }

  // Copy plain text
  function copyText(text) {
    navigator.clipboard.writeText(text).then(() => {
      const btn = event.target;
      btn.textContent = '✅ Copied!';
      btn.classList.add('copied');
      setTimeout(() => {
        btn.textContent = '📋 Copy';
        btn.classList.remove('copied');
      }, 2000);
    });
  }
  </script>
  `;

  return new Response(adminLayout("API Docs", "docs", content), {
    headers: { "Content-Type": "text/html; charset=UTF-8" }
  });
}

// ─── Provider Detail Page ────────────────────────────────────────────────

async function renderProviderDetail(id, env, url) {
  const { results: customProviders } = await env.DB.prepare(
    "SELECT * FROM custom_providers WHERE id = ?"
  ).bind(id).all();

  if (!customProviders || customProviders.length === 0) {
    return new Response("Provider not found", { status: 404 });
  }

  const p = customProviders[0];
  const tokens = parseTokens(p.tokens);
  const credFields = parseCredentialFields(p.credential_fields);
  const models = JSON.parse(p.fetched_models || "[]");
  let disabledModels;
  try { disabledModels = new Set(JSON.parse(p.disabled_models || "[]")); } catch { disabledModels = new Set(); }
  // Both quota windows for every token in ONE batch (was 2N sequential
  // queries through Promise.all'd getTokenQuotaUsage calls).
  const tokenQuotaUsage = {};
  await loadTokenQuotaUsages(env, p.id, tokens.map((_, i) => i), tokenQuotaUsage);
  const enabledCount = tokens.filter(t => t.enabled).length;
  const totalCount = tokens.length;

  // Token rows. Each credential's companion values (Cloudflare's account id,
  // Modal's secret) are shown next to the token, and a token that is missing one
  // is flagged, because selectToken will skip it rather than send a request that
  // cannot work. They are shown in full, exactly as the token above them is:
  // this page is admin-only and already renders every provider key in the clear,
  // and masking only in the chip would still leave the value in the edit
  // button's data attribute. `secret` drives a password input in the modal.
  const tokenRows = tokens.map((t, i) => {
    const missing = tokenUsable(t, credFields) ? [] : credFields.filter(f => f.required && !(t.extras || {})[f.key]);
    const chips = credFields
      .filter(f => t.extras && t.extras[f.key])
      .map(f => `<span style="font-size:10px;padding:2px 7px;border-radius:99px;background:rgba(56,189,248,0.1);border:1px solid rgba(56,189,248,0.25);color:var(--accent-blue);white-space:nowrap">${escapeHtml(f.label)}: ${escapeHtml(t.extras[f.key])}</span>`)
      .join(" ");
    const qu = tokenQuotaUsage[i] || { minute_tokens: 0, day_tokens: 0 };
    const tpmLimit = normalizeLimit(t.tpm);
    const tpdLimit = normalizeLimit(t.tpd);
    const quotaChip = (used, limit, label) => {
      const exhausted = limit > 0 && used >= limit;
      return `<span style="font-size:10px;padding:2px 7px;border-radius:99px;background:${exhausted ? 'rgba(244,63,94,0.1)' : 'rgba(245,158,11,0.1)'};border:1px solid ${exhausted ? 'rgba(244,63,94,0.3)' : 'rgba(245,158,11,0.3)'};color:${exhausted ? 'var(--accent-rose)' : 'var(--accent-amber)'};white-space:nowrap">${used.toLocaleString()} / ${limit.toLocaleString()} ${label}${exhausted ? ' — quota reached' : ''}</span>`;
    };
    const quotaChips = [
      tpmLimit > 0 ? quotaChip(qu.minute_tokens, tpmLimit, "TPM") : "",
      tpdLimit > 0 ? quotaChip(qu.day_tokens, tpdLimit, "TPD") : "",
    ].filter(Boolean).join(" ");
    return `
    <div class="token-row" style="display:flex;align-items:center;gap:12px;padding:12px 16px;border-radius:10px;background:rgba(255,255,255,0.02);border:1px solid var(--border-subtle);${t.enabled ? '' : 'opacity:0.5;'}">
      <div style="flex:1;min-width:0">
        <div style="font-size:13px;font-weight:500;color:var(--text-primary);margin-bottom:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:'SF Mono',Consolas,monospace">${escapeHtml(t.value)}</div>
        ${t.name ? `<div style="font-size:11px;color:var(--text-muted)">${escapeHtml(t.name)}</div>` : ''}
        ${chips || quotaChips || missing.length ? `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px">${chips}${quotaChips}${missing.length ? `<span style="font-size:10px;padding:2px 7px;border-radius:99px;background:rgba(244,63,94,0.1);border:1px solid rgba(244,63,94,0.3);color:var(--accent-rose)">missing ${escapeHtml(missing.map(f => f.label).join(", "))} — not used for routing</span>` : ""}</div>` : ''}
      </div>
      <form method="POST" action="/admin/providers/toggle-token" style="display:inline">
        <input type="hidden" name="provider_id" value="${p.id}">
        <input type="hidden" name="token_index" value="${i}">
        <label class="toggle toggle-sm">
          <input type="submit" style="display:none">
          <input type="checkbox" ${t.enabled ? 'checked' : ''} onchange="this.form.submit()">
          <span class="slider"></span>
        </label>
      </form>
      <button type="button" class="btn-icon edit" data-tv="${escapeHtml(t.value)}" data-tn="${escapeHtml(t.name || "")}" data-ex="${escapeHtml(JSON.stringify(t.extras || {}))}" data-tpm="${normalizeLimit(t.tpm)}" data-tpd="${normalizeLimit(t.tpd)}" onclick='openTokenModal(${p.id},${i},this)' title="Edit token">✏️</button>
      <form method="POST" action="/admin/providers/delete-token" onsubmit="return confirm('Remove this token?')" style="display:inline">
        <input type="hidden" name="provider_id" value="${p.id}">
        <input type="hidden" name="token_index" value="${i}">
        <button type="submit" class="btn-icon danger" title="Remove token">✕</button>
      </form>
    </div>
  `;
  }).join("");

  // Model rows with full details
  const providerSlugVal = p.slug || providerSlug(p.name);
  const modelRows = Array.isArray(models) && models.length > 0
    ? models.map((m, idx) => {
        const rawId = typeof m === "string" ? m : m.id;
        const fullId = `${providerSlugVal}/${rawId}`;
        const contextWindow = typeof m === "object" ? m.context_window : null;
        const caps = (typeof m === "object" && m.capabilities) || {};
        // Legacy `vision` from an upstream report counts as image input.
        if (caps.vision && !caps.image) caps.image = true;
        const capBadges = MODEL_CAPABILITIES.filter(c => caps[c.key]).map(c =>
          `<span class="badge badge-cyan" style="font-size:10px">${c.icon} ${c.label}</span>`);
        const isHidden = disabledModels.has(rawId);
        return `<div class="model-row" id="model-row-${idx}" style="display:flex;align-items:center;gap:12px;padding:12px 16px;border-radius:10px;background:rgba(255,255,255,0.02);border:1px solid var(--border-subtle);transition:var(--transition)${isHidden ? ';opacity:0.55' : ''}">
          <div style="flex:1;min-width:0">
            <div style="font-size:13px;font-weight:600;color:var(--text-primary);font-family:'SF Mono',Consolas,monospace;margin-bottom:4px;word-break:break-all">${escapeHtml(fullId)}</div>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              ${contextWindow ? `<span class="badge badge-slate" style="font-size:10px">${(contextWindow/1000).toFixed(0)}k ctx</span>` : ''}
              ${capBadges.join('')}
              <span id="hidden-badge-${idx}" class="badge badge-amber" style="font-size:10px;${isHidden ? '' : 'display:none'}">Hidden from /models</span>
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:6px;flex-shrink:0">
            <span id="model-status-${idx}" style="font-size:14px;width:20px;text-align:center"></span>
            <label class="toggle toggle-sm" title="${isHidden ? 'Hidden from /models — click to show' : 'Visible at /models — click to hide'}">
              <input type="checkbox" data-idx="${idx}" ${isHidden ? '' : 'checked'} data-mid="${escapeHtml(rawId)}" onchange='toggleModelVisibility(${p.id}, this)'>
              <span class="slider"></span>
            </label>
            <button type="button" class="btn-icon" data-mid="${escapeHtml(rawId)}" data-ctx="${contextWindow ? Number(contextWindow) : ''}" data-caps="${escapeHtml(JSON.stringify(caps))}" onclick="openModelEdit(${p.id}, this)" title="Edit context window & capabilities">✏️</button>
            <button type="button" class="btn-icon" data-mid="${escapeHtml(fullId)}" onclick="copyModelId(this)" title="Copy model ID">📋</button>
            <button type="button" class="btn-icon fetch" data-mid="${escapeHtml(rawId)}" onclick="testSingleModel(${p.id}, this, ${idx})" title="Test model" id="test-btn-${idx}">▶</button>
          </div>
        </div>`;
      }).join("")
    : '<span style="color:var(--text-muted);font-size:12px;padding:12px 0;display:block;grid-column:1/-1">No models fetched yet. Click "Fetch Models" to discover available models.</span>';

  // The model auto-fetch that runs right after a provider is added can fail
  // (bad key, quota, region block, ...). Surface the provider's own message.
  const modelsError = url?.searchParams?.get("models_error") || "";
  const modelsErrorBanner = modelsError ? `
    <div style="display:flex;align-items:flex-start;gap:10px;padding:14px 18px;border-radius:12px;background:rgba(244,63,94,0.08);border:1px solid rgba(244,63,94,0.3);margin-bottom:20px">
      <span style="font-size:16px;line-height:1.2">⚠️</span>
      <div style="min-width:0">
        <div style="font-size:13px;font-weight:600;color:var(--accent-rose);margin-bottom:4px">Could not fetch models from this provider</div>
        <div style="font-size:12px;color:var(--text-secondary);font-family:'SF Mono',Consolas,monospace;word-break:break-word">${escapeHtml(modelsError)}</div>
        <div style="font-size:12px;color:var(--text-muted);margin-top:6px">The provider was saved. Fix the cause above, then use ↻ Fetch Models to retry.</div>
      </div>
    </div>` : "";

  // A disabled provider is out of the live catalog: its models are gone from
  // /models and from the playground, and routing stops choosing it. Say so
  // here, where its models are still visible for editing.
  const disabledBanner = p.enabled ? "" : `
    <div style="display:flex;align-items:flex-start;gap:10px;padding:14px 18px;border-radius:12px;background:rgba(148,163,184,0.08);border:1px solid rgba(148,163,184,0.3);margin-bottom:20px">
      <span style="font-size:16px;line-height:1.2">⏸</span>
      <div style="min-width:0">
        <div style="font-size:13px;font-weight:600;color:var(--text-primary);margin-bottom:4px">This provider is disabled</div>
        <div style="font-size:12px;color:var(--text-secondary)">Its models are not listed at <span class="mono">/models</span>, not offered in the <a href="/admin/playground" style="color:var(--accent-blue)">Playground</a>, and not used for routing. Enable the provider above to put them back in rotation.</div>
      </div>
    </div>`;

  const content = `
    <div class="page-header">
      <div class="page-header-left">
        <div style="display:flex;align-items:center;gap:12px;margin-bottom:8px">
          <a href="/admin/providers" style="color:var(--text-muted);text-decoration:none;display:flex;align-items:center;gap:4px;font-size:13px;transition:var(--transition)" onmouseover="this.style.color='var(--text-primary)'" onmouseout="this.style.color='var(--text-muted)'">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>
            Providers
          </a>
        </div>
        <div style="display:flex;align-items:center;gap:14px">
          <div style="width:52px;height:52px;border-radius:14px;background:#fff;border:1px solid var(--border-subtle);position:relative;overflow:hidden;flex-shrink:0;display:flex;align-items:center;justify-content:center">${customProviderLogoHTML(p, providerSlugVal)}</div>
          <div style="min-width:0">
            <h2>${escapeHtml(p.name)}</h2>
            <p style="font-family:'SF Mono',Consolas,monospace;font-size:12px;color:var(--text-muted);margin-top:4px">${escapeHtml(p.base_url)}</p>
          </div>
        </div>
      </div>
      <div class="page-header-actions">
        <button type="button" class="btn btn-secondary" data-nm="${escapeHtml(p.name)}" data-sl="${escapeHtml(p.slug || providerSlug(p.name))}" data-bu="${escapeHtml(p.base_url)}" onclick='openEditProviderModal(${p.id},this)'>✏️ Edit</button>
        <form method="POST" action="/admin/providers/delete" onsubmit="return confirm('Delete this provider and all its tokens? This cannot be undone.')" style="display:inline">
          <input type="hidden" name="id" value="${p.id}">
          <button type="submit" class="btn btn-danger">🗑️ Delete</button>
        </form>
        <form method="POST" action="/admin/providers/toggle-custom" style="display:inline">
          <input type="hidden" name="id" value="${p.id}">
          <button type="submit" class="btn ${p.enabled ? 'btn-danger' : 'btn-primary'}">
            ${p.enabled ? '⏸ Disable' : '▶ Enable'}
          </button>
        </form>
      </div>
    </div>

    ${modelsErrorBanner}
    ${disabledBanner}

    <!-- Stats -->
    <div class="stat-grid">
      <div class="stat-card ${p.enabled ? 'green' : 'rose'}">
        <div class="label">Status</div>
        <div class="value" style="font-size:22px">${p.enabled ? 'Active' : 'Disabled'}</div>
      </div>
      <div class="stat-card blue">
        <div class="label">Models</div>
        <div class="value">${Array.isArray(models) ? models.length : 0}</div>
      </div>
      <div class="stat-card purple">
        <div class="label">Tokens</div>
        <div class="value">${enabledCount}/${totalCount}</div>
        <div class="sub">${enabledCount} active</div>
      </div>
      <div class="stat-card cyan">
        <div class="label">Provider ID</div>
        <div class="value" style="font-size:18px;font-family:'SF Mono',Consolas,monospace">${escapeHtml(p.slug || providerSlug(p.name))}</div>
      </div>
    </div>

    <!-- Tokens Section -->
    <div class="form-card">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:16px">
        <h3 style="margin:0;display:flex;align-items:center;gap:8px">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--accent-purple)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/></svg>
          API Tokens
        </h3>
        <button type="button" class="btn btn-sm btn-primary" onclick="openAddTokenModal(${p.id})">+ Add Token</button>
      </div>
      <div style="display:flex;flex-direction:column;gap:8px">
        ${tokenRows || '<div style="color:var(--text-muted);font-size:12px;text-align:center;padding:24px">No tokens configured. Add an API token to start using this provider.</div>'}
      </div>
    </div>

    <!-- Companion Credentials Section -->
    <div class="form-card">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:16px">
        <h3 style="margin:0;display:flex;align-items:center;gap:8px">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--accent-cyan)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
          Companion Credentials
        </h3>
        <button type="button" class="btn btn-sm btn-secondary" data-nm="${escapeHtml(p.name)}" data-sl="${escapeHtml(p.slug || providerSlug(p.name))}" data-bu="${escapeHtml(p.base_url)}" onclick='openEditProviderModal(${p.id},this)'>Configure</button>
      </div>
      ${credFields.length ? `
        <div style="font-size:12px;color:var(--text-secondary);line-height:1.7;margin-bottom:12px">
          This provider needs more than one value per key, entered alongside each token above — in this order:
        </div>
        <div style="display:flex;flex-direction:column;gap:6px">
          ${credFields.map(f => `
            <div style="display:flex;align-items:center;gap:10px;font-size:12px;padding:8px 12px;border-radius:8px;background:rgba(255,255,255,0.02);border:1px solid var(--border-subtle)">
              <code style="color:var(--accent-cyan);font-size:11px">${escapeHtml(f.key)}</code>
              <span style="color:var(--text-secondary)">${escapeHtml(f.label)}</span>
              <span style="margin-left:auto;font-size:10px;color:var(--text-muted);font-family:'SF Mono',Consolas,monospace">${f.target === "url" ? "URL path" : f.target === "query" ? "query ?" + escapeHtml(f.name) : "header " + escapeHtml(f.name)}${f.required ? "" : " · optional"}${f.secret ? " · secret" : ""}</span>
            </div>`).join("")}
        </div>` : `
        <div style="font-size:12px;color:var(--text-muted);line-height:1.7">
          A single key is enough for this provider. If it needs a second per-key value (an account id, a workspace
          host, an extra header), declare it here and it will be requested alongside every token.
        </div>`}
      ${unfilledCredentialFields(p, { extras: {} }).length ? `
        <div style="margin-top:12px;padding:10px 14px;border-radius:8px;background:rgba(245,158,11,0.08);border:1px solid rgba(245,158,11,0.3);font-size:12px;color:var(--text-secondary);line-height:1.6">
          The Base URL still contains <code>${escapeHtml(unfilledCredentialFields(p, { extras: {} }).map(k => "{" + k + "}").join(" "))}</code>.
          Each token's ${escapeHtml(credFields.map(f => f.label).join(" / ") || "companion value")} fills it at request time.
        </div>` : ""}
    </div>

    <!-- Models Section -->
    <div class="form-card">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:16px">
        <h3 style="margin:0;display:flex;align-items:center;gap:8px">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--accent-blue)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/></svg>
          Available Models
          <span style="font-size:12px;font-weight:500;color:var(--text-muted)">${Array.isArray(models) ? models.length : 0}</span>
        </h3>
        <div style="display:flex;gap:8px">
          <button type="button" class="btn btn-sm btn-secondary" onclick="fetchModelsAjax()" id="fetch-models-btn">↻ Fetch Models</button>
          ${Array.isArray(models) && models.length > 1 ? '<button type="button" class="btn btn-sm btn-primary" onclick="testAllModels()" id="test-all-btn">🧪 Test All</button>' : ''}
        </div>
      </div>
      <div id="models-list" class="models-grid">${modelRows}</div>
      <div id="test-all-progress" style="display:none;margin-top:16px;padding:12px 16px;border-radius:10px;background:rgba(59,130,246,0.06);border:1px solid rgba(59,130,246,0.15)"></div>
    </div>

    <!-- Token Selection Strategy -->
    ${totalCount > 1 ? `
    <div class="form-card">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:16px">
        <h3 style="margin:0;display:flex;align-items:center;gap:8px">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--accent-cyan)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/><line x1="4" y1="4" x2="9" y2="9"/></svg>
          Token Selection Strategy
        </h3>
      </div>
      <form method="POST" action="/admin/providers/set-token-selection" style="display:flex;align-items:center;gap:16px;flex-wrap:wrap">
        <input type="hidden" name="provider_id" value="${p.id}">
        <div style="flex:1;min-width:200px">
          <label style="display:block;font-size:12px;color:var(--text-secondary);margin-bottom:6px">When multiple tokens are enabled, select the next token using:</label>
          <select name="token_selection" style="width:100%;padding:10px 14px;background:var(--glass-bg);border:1px solid var(--border-subtle);border-radius:8px;color:var(--text-primary);font-size:13px;cursor:pointer;transition:var(--transition)" onchange="this.form.submit()">
            <option value="round-robin" ${(p.token_selection || 'round-robin') === 'round-robin' ? 'selected' : ''}>🔄 Round Robin — cycle through tokens sequentially</option>
            <option value="random" ${p.token_selection === 'random' ? 'selected' : ''}>🎲 Random — pick a random token each time</option>
            <option value="least-used" ${p.token_selection === 'least-used' ? 'selected' : ''}>📊 Least Used — pick the token with fewest requests</option>
            <option value="sequential" ${p.token_selection === 'sequential' ? 'selected' : ''}>➡️ Sequential — always use the first enabled token</option>
          </select>
        </div>
      </form>
      <div style="margin-top:12px;padding:12px 16px;background:rgba(99,102,241,0.06);border:1px solid rgba(99,102,241,0.15);border-radius:8px;font-size:12px;color:var(--text-secondary);line-height:1.6">
        <strong style="color:var(--accent)">ℹ️ Note:</strong> Round Robin counters reset on worker cold start. For consistent distribution across requests, consider using "Least Used" which tracks usage in the database.
      </div>
    </div>
    ` : ''}

    <!-- Egress Country Rotation -->
    <div class="form-card">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:16px">
        <h3 style="margin:0;display:flex;align-items:center;gap:8px">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--accent-cyan)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 0 1 0 20 15.3 15.3 0 0 1 0-20z"/></svg>
          Egress Country
          <span class="badge ${p.egress_enabled ? 'badge-green' : 'badge-slate'}">${p.egress_enabled ? 'On' : 'Off'}</span>
        </h3>
        <button type="button" class="btn btn-sm btn-secondary" onclick="testEgress()" title="Ask each ticked relay where it runs (placement only)">🧪 Test relays</button>
        <button type="button" class="btn btn-sm btn-primary" onclick="probeEgressIp()" title="Ask each ticked relay to fetch a public IP-echo service and report the egress IP upstreams see">🌐 Probe egress IP</button>
        <button type="button" class="btn btn-sm btn-secondary" onclick="bootstrapEgress()" title="Dashboard-only: redeploy each ticked relay WITH its placement region, via the Cloudflare API (needs CF_API_TOKEN + CF_ACCOUNT_ID secrets on this worker)">🚀 Bootstrap placement (dashboard)</button>
        <button type="button" class="btn btn-sm btn-secondary" onclick="enableEgressRoutes()" title="Only enable the workers.dev route for ticked relays — no redeploy, no placement change">🔌 Enable routes only</button>
      </div>
      <form method="POST" action="/admin/providers/set-egress">
        <input type="hidden" name="provider_id" value="${p.id}">
        <div style="display:flex;align-items:center;gap:16px;flex-wrap:wrap;margin-bottom:14px">
          <label class="toggle">
            <input type="checkbox" name="egress_enabled" value="1" ${p.egress_enabled ? 'checked' : ''}>
            <span class="slider"></span>
          </label>
          <span style="font-size:13px;color:var(--text-secondary)">Send this provider's calls through a country relay (rotate egress IP by country)</span>
            <span id="egress-selected-summary" style="font-size:11px;color:var(--text-muted)"></span>
        </div>
        <div style="display:flex;gap:8px;margin-bottom:12px;border-bottom:1px solid var(--border-subtle)">
          <button type="button" id="egress-tab-placement-btn" class="btn btn-sm btn-primary" onclick="setEgressTab('placement')">🗺️ Tab 1: Cloudflare countries</button>
          <button type="button" id="egress-tab-sub-btn" class="btn btn-sm btn-secondary" onclick="setEgressTab('subscription')">🔗 Tab 2: Subscription</button>
        </div>
        <div id="egress-pane-placement">
        ${(() => {
          const selected = parseEgressCountries(p.egress_countries);
          const groups = [
            ["Europe", EGRESS_NODES.filter(n => n.region && /europe|eu-|poland|sweden|norway|denmark|finland|portugal|greece|romania|turkey|westeurope|europenorth/.test(n.region) && !["il","ae","qa","sa","eg","ng","ke","za","ma"].includes(n.code))],
            ["Middle East & Africa", EGRESS_NODES.filter(n => ["il","ae","qa","sa","eg","ng","ke","za","ma"].includes(n.code))],
            ["Asia-Pacific", EGRESS_NODES.filter(n => /ap-|asia|southeastasia|eastasia|china|japan|india|korea|australia|newzealand|malaysia|vietnam/.test(n.region) && !["il","ae","qa","sa","eg","ng","ke","za","ma"].includes(n.code))],
            ["Americas", EGRESS_NODES.filter(n => /us-|sa-east|canada|mexico|brazil/.test(n.region))],
          ].filter(([, nodes]) => nodes.length);
          const confPill = c => c === "high"
            ? '<span style="font-size:9px;padding:1px 5px;border-radius:99px;background:rgba(16,185,129,0.15);color:#10b981">verified-likely</span>'
            : c === "city"
            ? '<span style="font-size:9px;padding:1px 5px;border-radius:99px;background:rgba(245,158,11,0.15);color:#f59e0b">city?</span>'
            : '<span style="font-size:9px;padding:1px 5px;border-radius:99px;background:rgba(244,63,94,0.15);color:#f43f5e">region — verify!</span>';
          return groups.map(([title, nodes]) => `
            <div style="margin-bottom:10px">
              <div style="font-size:11px;font-weight:600;color:var(--text-muted);text-transform:uppercase;letter-spacing:0.06em;margin-bottom:6px">${title} <span style="font-weight:400;text-transform:none">(${nodes.length})</span></div>
              <div style="display:flex;gap:8px;flex-wrap:wrap">
                ${nodes.map(n => `
                  <label title="${escapeHtml(n.label)} — ${escapeHtml(n.city)} (${escapeHtml(n.colo)}) · placement ${escapeHtml(n.region)} · confidence ${escapeHtml(n.conf || "city")}" style="display:flex;align-items:center;gap:6px;padding:7px 10px;border-radius:8px;background:rgba(255,255,255,0.02);border:1px solid var(--border-subtle);font-size:12px;color:var(--text-secondary);cursor:pointer">
                    <input type="checkbox" name="egress_${n.code}" value="1" ${selected.includes(n.code) ? 'checked' : ''}>
                    ${escapeHtml(n.label)} <code style="color:var(--text-muted);font-size:10px">${n.code.toUpperCase()}</code>
                    <code style="color:var(--text-muted);font-size:10px">${escapeHtml(n.colo || "")}</code>
                    ${confPill(n.conf)}
                  </label>`).join("")}
              </div>
            </div>`).join("");
        })()}
        </div><!-- /egress-pane-placement -->
        <div id="egress-pane-subscription" style="display:none">
          <div style="font-size:12px;color:var(--text-secondary);line-height:1.7;margin-bottom:10px">
            Give a BPB subscription link (or any sub with <code>vless:// trojan:// vmess:// ss://</code>) — its configs are extracted and listed. Requests rotate through the ticked configs on the same "every N requests" rule.
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px">
            <input type="url" id="egress-sub-url-input" value="${escapeHtml(p.egress_sub_url || "")}" placeholder="https://…/sub/…" style="flex:1;min-width:260px;padding:8px 10px;background:var(--glass-bg);border:1px solid var(--border-subtle);border-radius:8px;color:var(--text-primary);font-size:12px;font-family:'SF Mono',Consolas,monospace">
            <button type="button" class="btn btn-sm btn-primary" onclick="fetchEgressSub()">⬇️ Fetch &amp; extract</button>
          </div>
          <textarea id="egress-sub-text-input" rows="2" placeholder="…or paste subscription text here (vless://… one per line)" style="width:100%;padding:8px 10px;background:var(--glass-bg);border:1px solid var(--border-subtle);border-radius:8px;color:var(--text-primary);font-size:12px;font-family:'SF Mono',Consolas,monospace;margin-bottom:10px"></textarea>
          <div id="egress-sub-list"></div>
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end;margin-bottom:10px">
          <div>
            <label style="display:block;font-size:12px;color:var(--text-secondary);margin-bottom:6px">Egress mode</label>
            <select name="egress_mode" id="egress-mode-select" onchange="toggleEgressChain()" style="padding:8px 10px;background:var(--glass-bg);border:1px solid var(--border-subtle);border-radius:8px;color:var(--text-primary);font-size:13px">
              <option value="placement" ${String(p.egress_mode || "placement") !== "chain" ? 'selected' : ''}>🗺️ Placement relay (country colo)</option>
              <option value="chain" ${String(p.egress_mode || "") === "chain" ? 'selected' : ''}>⛓️ Chain proxy (BPB-style, real egress IP)</option>
              <option value="subscription" ${String(p.egress_mode || "") === "subscription" ? 'selected' : ''}>🔗 Subscription (rotate between selected configs)</option>
            </select>
          </div>
          <div id="egress-chain-box" style="flex:1;min-width:280px;${String(p.egress_mode || "") === "chain" ? '' : 'display:none'}">
            <label style="display:block;font-size:12px;color:var(--text-secondary);margin-bottom:6px">Chain proxies — one per line or comma-separated (egress IP = chain IP)</label>
            <textarea name="egress_chain_proxies" rows="2" placeholder="socks5://user:pass@host:port&#10;http://host:port" style="width:100%;padding:8px 10px;background:var(--glass-bg);border:1px solid var(--border-subtle);border-radius:8px;color:var(--text-primary);font-size:12px;font-family:'SF Mono',Consolas,monospace">${escapeHtml(p.egress_chain_proxies || "")}</textarea>
            <div style="font-size:11px;color:var(--text-muted);margin-top:4px;line-height:1.5">Formats: <code>socks5://</code>, <code>socks5h://</code>, <code>http://</code> (CONNECT), or bare <code>host:port</code>. In chain mode the relay tunnels through these — country checkboxes above are ignored. No chain set ⇒ direct.</div>
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <label style="font-size:12px;color:var(--text-secondary)">Rotate country every</label>
          <input type="number" name="egress_rotate_every" min="1" max="100000" value="${normalizeLimit(p.egress_rotate_every) || 100}" style="width:110px;padding:8px 10px;background:var(--glass-bg);border:1px solid var(--border-subtle);border-radius:8px;color:var(--text-primary);font-size:13px">
          <label style="font-size:12px;color:var(--text-secondary)">calls</label>
          <button type="submit" class="btn btn-sm btn-primary" style="margin-left:8px">Save egress</button>
        </div>
      </form>
      <div id="egress-test-result" style="display:none;margin-top:12px;padding:12px 16px;border-radius:8px;background:rgba(59,130,246,0.06);border:1px solid rgba(59,130,246,0.15);font-size:12px;color:var(--text-secondary);line-height:1.8;font-family:'SF Mono',Consolas,monospace"></div>
      <div id="egress-bootstrap-note" style="display:none;margin-top:12px;padding:12px 16px;border-radius:8px;background:rgba(245,158,11,0.08);border:1px solid rgba(245,158,11,0.3);font-size:12px;color:var(--text-secondary);line-height:1.7"></div>
      <div style="margin-top:12px;font-size:12px;color:var(--text-muted);line-height:1.6">
        ${EGRESS_NODES.length} countries are listed — every country Cloudflare can be <em>hinted</em> toward via an
        AWS/GCP/Azure region that has a Cloudflare datacenter in/near it. Placement is a hint, not a pin.
        🧪 Test relays only proves <em>where the relay runs</em> (placement). 🌐 Probe egress IP asks the relay itself to
        fetch a public IP-echo service and reports the IP/country/ASN <em>upstreams see</em> — use that before trusting a
        country, and after any &ldquo;Network rate limit&rdquo; 429 (shared Cloudflare egress IPs are rate-limited per-IP across
        tenants; egress retries 429/5xx on the next ticked country). Chips marked <code>region — verify!</code> may land in
        a neighbour. Only deploy + bind the relays you actually tick (see <code>relay/</code> + <code>wrangler.toml</code>).
        Response headers <code>x-egress-attempts</code> / <code>x-egress-warning</code> show which countries served a call and
        why a call went direct.
      </div>
    </div>

    <!-- Edit Provider Modal -->
    <div id="editProviderModal" class="modal-overlay" onclick="if(event.target===this)this.classList.remove('show')">
      <div class="modal">
        <div class="modal-header">
          <h3>Edit Provider</h3>
          <button onclick="this.closest('.modal-overlay').classList.remove('show')" class="modal-close">&times;</button>
        </div>
        <form method="POST" action="/admin/providers/edit">
          <input type="hidden" id="ep-id" name="id">
          <div class="form-group" style="margin-bottom:16px">
            <label>Provider Name</label>
            <input type="text" id="ep-name" name="name" required>
          </div>
          <div class="form-group" style="margin-bottom:16px">
            <label>Provider ID (slug)</label>
            <input type="text" id="ep-slug" name="slug" pattern="[a-z0-9-]+" title="Lowercase letters, numbers, and hyphens only">
            <small style="color:var(--text-muted);font-size:11px;margin-top:4px;display:block">Used in model IDs: <code id="ep-slug-preview">slug/model-name</code></small>
          </div>
          <div class="form-group" style="margin-bottom:20px">
            <label>Base URL</label>
            <input type="url" id="ep-url" name="base_url" required>
            <small style="color:var(--text-muted);font-size:11px;margin-top:4px;display:block">A <code>{key}</code> placeholder is filled from each token's companion credentials.</small>
          </div>
          <div class="form-group" style="margin-bottom:16px">
            <label>Token auth style</label>
            <select id="ep-auth-style" name="auth_style" style="width:100%;padding:10px 14px;background:var(--glass-bg);border:1px solid var(--border-subtle);border-radius:8px;color:var(--text-primary);font-size:13px;cursor:pointer">
              <option value="bearer">Authorization: Bearer &lt;token&gt;</option>
              <option value="x-api-key">x-api-key: &lt;token&gt;</option>
              <option value="api-key">api-key: &lt;token&gt;</option>
              <option value="none">No auth header (token is a companion field)</option>
            </select>
          </div>
          <div class="form-group" style="margin-bottom:20px">
            <label>Companion credential fields</label>
            <textarea id="ep-fields" name="credential_fields" rows="3" placeholder="key | Label | url|query|header | Wire-Name | optional,secret"></textarea>
            <small style="color:var(--text-muted);font-size:11px;margin-top:6px;display:block">
              One per line, in the order they are typed after each token. Only <code>key</code> is required.
              <code>url</code> fills <code>{key}</code> in the Base URL, <code>query</code> appends a parameter,
              <code>header</code> sends a header.
            </small>
          </div>
          <div style="margin-bottom:20px;padding:10px 14px;border-radius:8px;background:rgba(148,163,184,0.08);border:1px solid rgba(148,163,184,0.25);font-size:11px;color:var(--text-secondary);line-height:1.6">
            API tokens are managed on the provider page and are not touched by this form.
          </div>
          <div class="form-actions">
            <button type="submit" class="btn btn-primary">Save Changes</button>
            <button type="button" onclick="this.closest('.modal-overlay').classList.remove('show')" class="btn btn-secondary">Cancel</button>
          </div>
        </form>
      </div>
    </div>

    <!-- Edit Token Modal -->
    <div id="editTokenModal" class="modal-overlay" onclick="if(event.target===this)this.classList.remove('show')">
      <div class="modal">
        <div class="modal-header">
          <h3>Edit Token</h3>
          <button onclick="this.closest('.modal-overlay').classList.remove('show')" class="modal-close">&times;</button>
        </div>
        <form method="POST" action="/admin/providers/edit-token">
          <input type="hidden" id="et-provider-id" name="provider_id">
          <input type="hidden" id="et-token-index" name="token_index">
          <div class="form-group" style="margin-bottom:16px">
            <label>Token Value</label>
            <input type="text" id="et-token-value" name="token_value" required style="font-family:'SF Mono',Consolas,monospace;font-size:12px">
          </div>
          <div id="et-extras"></div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:16px">
            <div class="form-group">
              <label>TPM limit (tokens / minute, 0 = unlimited)</label>
              <input type="number" id="et-token-tpm" name="token_tpm" min="0" step="1" placeholder="e.g. 100000">
            </div>
            <div class="form-group">
              <label>TPD limit (tokens / day, 0 = unlimited)</label>
              <input type="number" id="et-token-tpd" name="token_tpd" min="0" step="1" placeholder="e.g. 1000000">
            </div>
          </div>
          <div class="form-group" style="margin-bottom:20px">
            <label>Name (optional)</label>
            <input type="text" id="et-token-name" name="token_name" placeholder="e.g. Production key">
          </div>
          <div class="form-actions">
            <button type="submit" class="btn btn-primary">Save Token</button>
            <button type="button" onclick="this.closest('.modal-overlay').classList.remove('show')" class="btn btn-secondary">Cancel</button>
          </div>
        </form>
      </div>
    </div>

    <!-- Add Token Modal -->
    <div id="addTokenModal" class="modal-overlay" onclick="if(event.target===this)this.classList.remove('show')">
      <div class="modal">
        <div class="modal-header">
          <h3>Add Token</h3>
          <button onclick="this.closest('.modal-overlay').classList.remove('show')" class="modal-close">&times;</button>
        </div>
        <form method="POST" action="/admin/providers/add-token">
          <input type="hidden" id="at-provider-id" name="provider_id">
          <div class="form-group" style="margin-bottom:16px">
            <label>Token Value</label>
            <input type="text" name="token_value" required placeholder="sk-..." style="font-family:'SF Mono',Consolas,monospace;font-size:12px">
          </div>
          <div id="at-extras"></div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:16px">
            <div class="form-group">
              <label>TPM limit (tokens / minute, 0 = unlimited)</label>
              <input type="number" name="token_tpm" min="0" step="1" placeholder="e.g. 100000">
            </div>
            <div class="form-group">
              <label>TPD limit (tokens / day, 0 = unlimited)</label>
              <input type="number" name="token_tpd" min="0" step="1" placeholder="e.g. 1000000">
            </div>
          </div>
          <div class="form-group" style="margin-bottom:20px">
            <label>Name (optional)</label>
            <input type="text" name="token_name" placeholder="e.g. Production key">
          </div>
          <div class="form-actions">
            <button type="submit" class="btn btn-primary">Add Token</button>
            <button type="button" onclick="this.closest('.modal-overlay').classList.remove('show')" class="btn btn-secondary">Cancel</button>
          </div>
        </form>
      </div>
    </div>

    <style>
      .modal-overlay{display:none;position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.6);backdrop-filter:blur(8px);z-index:200;align-items:center;justify-content:center}
      .modal-overlay.show{display:flex}
      .modal{background:var(--bg-secondary);backdrop-filter:blur(24px);border:1px solid var(--border-subtle);border-radius:var(--radius-xl);padding:28px;width:90%;max-width:500px;box-shadow:0 25px 60px rgba(0,0,0,0.5)}
      .modal-header{display:flex;justify-content:space-between;align-items:center;margin-bottom:20px}
      .modal-header h3{margin:0;font-size:16px;font-weight:700;color:var(--text-primary)}
      .modal-close{background:none;border:none;color:var(--text-muted);font-size:24px;cursor:pointer;padding:0;line-height:1;transition:var(--transition)}
      .modal-close:hover{color:var(--text-primary)}
      @keyframes fadeInUp{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}
      @keyframes spin{to{transform:rotate(360deg)}}
      @keyframes dotPulse{0%,80%,100%{opacity:0.3}40%{opacity:1}}
      @keyframes toastIn{from{opacity:0;transform:translateX(40px)}to{opacity:1;transform:translateX(0)}}
      @keyframes toastOut{from{opacity:1;transform:translateX(0)}to{opacity:0;transform:translateX(40px)}}
      .fetch-spinner{display:inline-block;width:14px;height:14px;border:2px solid var(--border-subtle);border-top-color:var(--accent-blue);border-radius:50%;animation:spin 0.8s linear infinite;vertical-align:middle}
      .test-dot-pulse{display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--accent-blue);animation:dotPulse 1.4s infinite ease-in-out;margin-right:4px;vertical-align:middle}
      @media(max-width:1100px){#models-list{grid-template-columns:repeat(2,1fr)}}
      @media(max-width:700px){#models-list{grid-template-columns:1fr}}
    </style>

    <script>
    const PROVIDER_ID = ${p.id};
    const PROVIDER_URL = '${encodeURIComponent(p.base_url)}';
    const CRED_FIELDS = ${JSON.stringify(credFields).replace(/</g, "\\u003c")};
    const PROVIDER_AUTH_STYLE = ${JSON.stringify(p.auth_style || "bearer").replace(/</g, "\\u003c")};
    const PROVIDER_SLUG = ${JSON.stringify(providerSlugVal).replace(/</g, "\u003c")};

    function openEditProviderModal(id, btn) {
      var name = (btn && btn.dataset && btn.dataset.nm) || '';
      var slug = (btn && btn.dataset && btn.dataset.sl) || '';
      var url = (btn && btn.dataset && btn.dataset.bu) || '';
      document.getElementById('ep-id').value = id;
      document.getElementById('ep-name').value = name;
      document.getElementById('ep-slug').value = slug || '';
      document.getElementById('ep-slug-preview').textContent = (slug || 'provider') + '/model-name';
      document.getElementById('ep-url').value = url;
      document.getElementById('ep-auth-style').value = PROVIDER_AUTH_STYLE;
      document.getElementById('ep-fields').value = CRED_FIELDS.map(function(f) {
        var flags = [(f.required === false ? 'optional' : ''), (f.secret ? 'secret' : '')].filter(Boolean).join(',');
        return [f.key, f.label || f.key, f.target || 'url', f.name || f.key, flags].join(' | ');
      }).join('\\n');
      document.getElementById('editProviderModal').classList.add('show');
    }
    document.getElementById('ep-name').addEventListener('input', function() {
      const slug = this.value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').substring(0, 32) || 'provider';
      document.getElementById('ep-slug-preview').textContent = slug + '/model-name';
      const slugInput = document.getElementById('ep-slug');
      if (!slugInput.dataset.touched) slugInput.value = slug;
    });
    document.getElementById('ep-slug').addEventListener('input', function() {
      this.dataset.touched = 'true';
    });
    function escHtml(s) {
      return String(s == null ? '' : s).replace(/[&<>"']/g, function(c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
      });
    }
    // One input per declared companion field. The handler reads them back by
    // their extra_<key> names, so it never needs the provider's field list.
    function credentialInputsHTML(prefix, extras) {
      if (!CRED_FIELDS.length) return '';
      return CRED_FIELDS.map(function(f, i) {
        var where = f.target === 'url'
          ? 'Fills {' + f.key + '} in the Base URL'
          : f.target === 'query'
            ? 'Sent as the ?' + f.name + '= parameter'
            : 'Sent as the ' + f.name + ' header';
        return '<div class="form-group" style="margin-bottom:16px">'
          + '<label>' + escHtml(f.label) + (f.required === false ? ' <span style="color:var(--text-muted);font-weight:400">(optional)</span>' : '') + '</label>'
          + '<input type="' + (f.secret ? 'password' : 'text') + '" id="' + prefix + '-extra-' + i + '"'
          + ' name="extra_' + escHtml(f.key) + '" class="mono"'
          + (f.required === false ? '' : ' required')
          + ' value="' + escHtml((extras && extras[f.key]) || '') + '"'
          + ' placeholder="' + escHtml(f.placeholder || f.key) + '">'
          + '<small style="color:var(--text-muted);font-size:11px;margin-top:4px;display:block">' + where + '</small>'
          + '</div>';
      }).join('');
    }
    function openTokenModal(providerId, tokenIndex, btn) {
      document.getElementById('et-provider-id').value = providerId;
      document.getElementById('et-token-index').value = tokenIndex;
      document.getElementById('et-token-value').value = (btn && btn.dataset && btn.dataset.tv) || '';
      document.getElementById('et-token-name').value = (btn && btn.dataset && btn.dataset.tn) || '';
      document.getElementById('et-token-tpm').value = (btn && btn.dataset && btn.dataset.tpm) || '';
      document.getElementById('et-token-tpd').value = (btn && btn.dataset && btn.dataset.tpd) || '';
      var extras = {};
      try { extras = JSON.parse((btn && btn.dataset && btn.dataset.ex) || '{}'); } catch (e) { extras = {}; }
      document.getElementById('et-extras').innerHTML = credentialInputsHTML('et', extras);
      document.getElementById('editTokenModal').classList.add('show');
    }
    function openAddTokenModal(providerId) {
      document.getElementById('at-provider-id').value = providerId;
      document.getElementById('at-extras').innerHTML = credentialInputsHTML('at', {});
      document.getElementById('addTokenModal').classList.add('show');
    }
    </script>

    <!-- Edit model metadata (context window + capabilities) -->
    <div class="modal-overlay" id="modelEditModal">
      <div class="modal-card" style="max-width:440px;width:100%">
        <div class="modal-header">
          <h3>Edit model</h3>
          <button type="button" class="modal-close" onclick="closeModelEdit()">&times;</button>
        </div>
        <div class="modal-body">
          <p style="font-size:12px;color:var(--text-muted);font-family:'SF Mono',Consolas,monospace;word-break:break-all;margin-bottom:16px" id="me-model-id"></p>
          <div class="form-group" style="margin-bottom:16px">
            <label>Context window (tokens)</label>
            <input type="number" id="me-context" min="1" step="1" placeholder="e.g. 200000 — empty = unknown" style="font-family:'SF Mono',Consolas,monospace">
            <span style="font-size:11px;color:var(--text-muted)">Shown at /models. Leave empty if the upstream doesn’t report it.</span>
          </div>
          <div class="form-group" style="margin-bottom:20px">
            <label>Capabilities — what this model accepts</label>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px" id="me-caps">
              ${MODEL_CAPABILITIES.map(c => `<label class="cap-check"><input type="checkbox" data-cap="${c.key}" style="accent-color:var(--accent-blue);width:15px;height:15px;cursor:pointer"> ${c.icon} ${c.label}</label>`).join("")}
            </div>
          </div>
          <div style="display:flex;gap:10px;justify-content:flex-end">
            <button type="button" class="btn btn-secondary btn-sm" onclick="closeModelEdit()">Cancel</button>
            <button type="button" class="btn btn-primary btn-sm" id="me-save-btn" onclick="saveModelEdit()">Save</button>
          </div>
          <p style="font-size:11px;color:var(--text-muted);margin-top:12px">Your edits are kept across Fetch Models — an upstream refresh won’t overwrite them.</p>
        </div>
      </div>
    </div>
    <style>
      .cap-check{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--text-primary);background:rgba(255,255,255,0.03);border:1px solid var(--border-subtle);border-radius:10px;padding:9px 12px;cursor:pointer;transition:var(--transition)}
      .cap-check:hover{background:rgba(255,255,255,0.06)}
      .cap-check:has(input:checked){border-color:rgba(56,189,248,0.45);background:rgba(56,189,248,0.08)}
    </style>
    <script>
      var _meProviderId = 0, _meModelId = '';
      function openModelEdit(providerId, btn) {
        _meProviderId = providerId;
        _meModelId = (btn && btn.dataset && btn.dataset.mid) || '';
        document.getElementById('me-model-id').textContent = _meModelId;
        document.getElementById('me-context').value = (btn && btn.dataset && btn.dataset.ctx) || '';
        var caps = {};
        try { caps = JSON.parse((btn && btn.dataset && btn.dataset.caps) || '{}'); } catch (e) { caps = {}; }
        document.querySelectorAll('#me-caps input[data-cap]').forEach(function (cb) {
          cb.checked = !!caps[cb.dataset.cap];
        });
        document.getElementById('modelEditModal').classList.add('show');
      }
      function closeModelEdit() {
        document.getElementById('modelEditModal').classList.remove('show');
      }
      async function saveModelEdit() {
        var raw = document.getElementById('me-context').value.trim();
        var ctx = raw === '' ? null : parseInt(raw, 10);
        if (raw !== '' && (!Number.isFinite(ctx) || ctx <= 0)) {
          showToast('Context window must be a positive number (or empty)', 'error');
          return;
        }
        var caps = {};
        document.querySelectorAll('#me-caps input[data-cap]:checked').forEach(function (cb) {
          caps[cb.dataset.cap] = true;
        });
        var btn = document.getElementById('me-save-btn');
        btn.disabled = true;
        try {
          var res = await fetch('/admin/models/edit', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider_id: _meProviderId, model_id: _meModelId, context_window: ctx, capabilities: caps })
          });
          var data = await res.json().catch(function () { return {}; });
          if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
          showToast('Model updated — ' + _meModelId, 'success');
          closeModelEdit();
          setTimeout(function () { location.reload(); }, 500);
        } catch (e) {
          showToast('Failed: ' + e.message, 'error');
        } finally {
          btn.disabled = false;
        }
      }
      document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') closeModelEdit();
      });

    // ── Model visibility (hide/show at /models) ──
    // Hides the model from the public /models listing only. Direct calls to the
    // model ID keep routing exactly as before.
    async function toggleModelVisibility(providerId, checkbox) {
      var modelId = (checkbox && checkbox.dataset && checkbox.dataset.mid) || '';
      const wanted = checkbox.checked;
      const status = document.getElementById('model-status-' + checkbox.dataset.idx);
      const row = document.getElementById('model-row-' + checkbox.dataset.idx);
      const badge = document.getElementById('hidden-badge-' + checkbox.dataset.idx);
      checkbox.disabled = true;
      if (status) status.textContent = '⏳';
      try {
        const res = await fetch('/admin/models/toggle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider_id: providerId, model_id: modelId, enabled: wanted })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
        const hidden = data.disabled === true;
        // Server is the source of truth — reflect what it actually stored
        checkbox.checked = !hidden;
        if (row) row.style.opacity = hidden ? '0.55' : '1';
        if (badge) badge.style.display = hidden ? '' : 'none';
        const label = checkbox.closest('label');
        if (label) label.title = hidden ? 'Hidden from /models — click to show' : 'Visible at /models — click to hide';
        if (status) status.textContent = hidden ? '🙈' : '👁️';
        showToast(hidden ? 'Hidden from /models' : 'Visible at /models', 'success');
      } catch (e) {
        checkbox.checked = !wanted; // revert the optimistic flip
        if (status) status.textContent = '⚠️';
        showToast('Failed: ' + e.message, 'error');
      } finally {
        checkbox.disabled = false;
      }
    }

    // ── Copy Model ID ──
    function copyModelId(btn) {
      var id = (btn && btn.dataset && btn.dataset.mid) || '';
      navigator.clipboard.writeText(id).then(() => {
        const orig = btn.textContent;
        btn.textContent = '✅';
        setTimeout(() => btn.textContent = orig, 1500);
      });
    }

    // ── Fetch Models (AJAX) ──
    // Upstream error text is untrusted — escape before innerHTML.
    function esc(s) { return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }

    async function fetchModelsAjax() {
      const btn = document.getElementById('fetch-models-btn');
      const list = document.getElementById('models-list');
      btn.disabled = true;
      btn.innerHTML = '<span class="fetch-spinner"></span> Fetching...';
      btn.style.opacity = '0.6';
      list.innerHTML = '<div style="padding:16px;text-align:center"><div class="fetch-spinner" style="margin:0 auto"></div><div style="color:var(--text-muted);font-size:12px;margin-top:8px">Fetching models from provider...</div></div>';
      try {
        const resp = await fetch('/admin/providers/fetch-models', {
          method: 'POST',
          headers: {'Content-Type': 'application/x-www-form-urlencoded'},
          body: 'url=' + PROVIDER_URL + '&type=custom&id=' + PROVIDER_ID
        });
        const data = await resp.json();
        if (resp.ok && data.models && data.models.length > 0) {
          window.location.reload();
        } else {
          list.innerHTML = '<div style="padding:16px;text-align:center;color:var(--accent-rose);font-size:12px">' + esc(data.error || 'No models found') + '</div>';
          btn.disabled = false;
          btn.innerHTML = '↻ Fetch Models';
          btn.style.opacity = '1';
        }
      } catch (e) {
        list.innerHTML = '<div style="padding:16px;text-align:center;color:var(--accent-rose);font-size:12px">Error: ' + esc(e.message) + '</div>';
        btn.disabled = false;
        btn.innerHTML = '↻ Fetch Models';
        btn.style.opacity = '1';
      }
    }

    // ── Toast Helper ──
    function showToast(message, type) {
      const existing = document.getElementById('test-toast');
      if (existing) existing.remove();
      const toast = document.createElement('div');
      toast.id = 'test-toast';
      toast.style.cssText = 'position:fixed;top:24px;right:24px;z-index:999;padding:14px 20px;border-radius:12px;font-size:13px;font-weight:500;color:#fff;box-shadow:0 8px 32px rgba(0,0,0,0.4);animation:toastIn 0.3s ease;max-width:400px;word-break:break-word;backdrop-filter:blur(12px)';
      if (type === 'success') {
        toast.style.background = 'rgba(16,185,129,0.9)';
        toast.textContent = '✅ ' + message;
      } else {
        toast.style.background = 'rgba(244,63,94,0.9)';
        toast.textContent = '❌ ' + message;
      }
      document.body.appendChild(toast);
      setTimeout(() => { toast.style.animation = 'toastOut 0.3s ease forwards'; setTimeout(() => toast.remove(), 300); }, 3000);
    }

    // ── Test Single Model ──
    async function testSingleModel(providerId, btn, idx) {
      var modelId = (btn && btn.dataset && btn.dataset.mid) || '';
      const status = document.getElementById('model-status-' + idx);
      const row = document.getElementById('model-row-' + idx);
      btn.disabled = true;
      btn.innerHTML = '⏳';
      if (status) status.innerHTML = '';
      if (row) { row.style.borderColor = 'rgba(59,130,246,0.3)'; }
      try {
        const resp = await fetch('/admin/providers/test-model', {
          method: 'POST',
          headers: {'Content-Type': 'application/x-www-form-urlencoded'},
          body: 'provider_id=' + providerId + '&model_id=' + encodeURIComponent(modelId)
        });
        const data = await resp.json();
        if (data.ok) {
          if (row) { row.style.borderColor = 'rgba(16,185,129,0.3)'; row.style.background = 'rgba(16,185,129,0.04)'; }
          if (status) status.innerHTML = '✅';
          btn.innerHTML = '✅';
          showToast(modelId + ' is working — ' + data.reply.substring(0, 60), 'success');
        } else {
          if (row) { row.style.borderColor = 'rgba(244,63,94,0.3)'; row.style.background = 'rgba(244,63,94,0.04)'; }
          if (status) status.innerHTML = '❌';
          btn.innerHTML = '❌';
          showToast(modelId + ' failed — ' + (data.error || 'Unknown error').substring(0, 60), 'error');
        }
      } catch (e) {
        if (row) { row.style.borderColor = 'rgba(244,63,94,0.3)'; }
        if (status) status.innerHTML = '❌';
        btn.innerHTML = '❌';
        showToast(modelId + ' error — ' + e.message, 'error');
      }
      btn.disabled = false;
      setTimeout(() => { btn.innerHTML = '▶'; }, 2000);
    }

    const EGRESS_CODES = ["it", "fr", "gb", "us", "de", "nl", "ie", "es", "pl", "se", "ch", "be", "at", "cz", "hu", "pt", "gr", "ro", "bg", "hr", "si", "sk", "rs", "ua", "ee", "lv", "lt", "fi", "dk", "no", "is", "tr", "il", "ae", "qa", "sa", "eg", "ng", "ke", "za", "ma", "in", "jp", "sg", "au", "kr", "cn", "tw", "hk", "my", "id", "th", "vn", "ph", "nz", "ca", "mx", "br", "ar", "cl", "co", "pe", "uy"];
    // ── Test egress relays: where does each relay actually run? ──
    function updateEgressSummary() {
      const box = document.getElementById('egress-selected-summary');
      if (!box) return;
      const checked = Array.from(document.querySelectorAll('input[name^="egress_"]:checked')).map(i => i.name.slice(7)).filter(c => /^[a-z]{2}$/.test(c));
      box.textContent = checked.length ? ('· selected: ' + checked.map(c => c.toUpperCase()).join(', ')) : '· none selected (direct fetch)';
    }
    document.addEventListener('change', e => { if (e.target && e.target.name && e.target.name.indexOf('egress_') === 0) updateEgressSummary(); });
    updateEgressSummary();

    async function testEgress() {
      const box = document.getElementById('egress-test-result');
      box.style.display = 'block';
      box.textContent = 'Checking relays (placement)…';
      const checked = Array.from(document.querySelectorAll('input[name^="egress_"]:checked')).map(i => i.name.slice(7)).filter(c => /^[a-z]{2}$/.test(c));
      const countries = checked.length ? checked : EGRESS_CODES;
      const lines = [];
      for (const c of countries) {
        try {
          const r = await fetch('/admin/providers/egress-test', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'country=' + c });
          const d = await r.json().catch(() => ({}));
          if (d.error) lines.push(c.toUpperCase() + ': ✗ ' + d.error + (d.calledUrl ? ' | called: ' + d.calledUrl : '') + (d.attempts ? ' | attempts: ' + d.attempts.join(' ; ') : ''));
          else {
            const mark = d.match === true ? '✓' : d.match === false ? '✗ MISMATCH' : '?';
            const exp = d.expected ? (' expected ' + d.expected.colo) : '';
            lines.push(c.toUpperCase() + ': ' + mark + ' colo=' + (d.colo || '?') + ' country=' + (d.country || '?') + exp + ' via=' + (d.transport || '?') + (d.calledUrl ? ' (' + d.calledUrl + ')' : '') + ' (status ' + d.status + ')');
          }
        } catch (e) { lines.push(c.toUpperCase() + ': ' + e.message); }
      }
      box.textContent = lines.join('\\n');
    }

    // Ground truth: each relay fetches a public IP-echo service and reports
    // the IP/country/ASN the echo attributes to it — the same identity an
    // upstream rate limiter keys on. /health only proves placement.
    async function probeEgressIp() {
      const box = document.getElementById('egress-test-result');
      box.style.display = 'block';
      box.textContent = 'Probing egress IPs via relays…';
      const checked = Array.from(document.querySelectorAll('input[name^="egress_"]:checked')).map(i => i.name.slice(7)).filter(c => /^[a-z]{2}$/.test(c));
      const countries = checked.length ? checked : EGRESS_CODES;
      const lines = [];
      for (const c of countries) {
        try {
          const r = await fetch('/admin/providers/egress-ip-probe', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'country=' + c });
          const d = await r.json().catch(() => ({}));
          if (d.error) { lines.push(c.toUpperCase() + ': ✗ ' + d.error + (d.calledUrl ? ' | called: ' + d.calledUrl : '') + (d.attempts ? ' | attempts: ' + d.attempts.join(' ; ') : '')); continue; }
          const e = d.egress || {};
          const mark = d.verdict === 'match' ? '✓ MATCH' : d.verdict === 'mismatch' ? '✗ MISMATCH' : d.verdict === 'probe-failed' ? '✗ probe failed' : '?';
          const geo = [e.country_name || e.country, e.city, e.region].filter(Boolean).join(', ');
          lines.push(
            c.toUpperCase() + ': ' + mark +
            ' | egress ip=' + (e.ip || '?') +
            ' country=' + (e.country || '?') + (geo ? ' (' + geo + ')' : '') +
            ' asn=' + (e.asn || '?') + (e.isp ? ' ' + e.isp : '') +
            ' | relay colo=' + (d.relay?.colo || '?') + ' country=' + (d.relay?.country || '?') +
            ' | via=' + (d.transport || '?') + (d.calledUrl ? ' (' + d.calledUrl + ')' : '') +
            ' | source=' + (d.source || '?') +
            (d.note ? ' | ⚠ ' + d.note : '')
          );
        } catch (err) { lines.push(c.toUpperCase() + ': ' + err.message); }
      }
      box.textContent = lines.join('\\n') + '\\n\\nTip: ✓ MATCH above means the echo, the relay placement and the label agree. A 429 "Network rate limit" usually means the shared Cloudflare egress IP is hot — egress now retries on the next country for 429/5xx.';
    }

    // Dashboard-only bootstrap: redeploy ticked relays WITH placement via
    // the Cloudflare REST API (the same PUT wrangler would send). Needs
    // CF_API_TOKEN + CF_ACCOUNT_ID secrets on THIS worker — see the note
    // rendered under the egress card when they are missing.
    async function bootstrapEgress() {
      const box = document.getElementById('egress-test-result');
      const note = document.getElementById('egress-bootstrap-note');
      box.style.display = 'block';
      box.textContent = 'Checking bootstrap prerequisites…';
      try {
        const sr = await fetch('/admin/providers/egress-bootstrap-status', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'probe=1' });
        const s = await sr.json().catch(() => ({}));
        if (!s.ready) {
          box.textContent = 'Bootstrap not ready: ' + (s.error || 'missing secrets');
          if (note) {
            note.style.display = 'block';
            note.innerHTML = 'To use 🚀 Bootstrap placement you need, once, in the Cloudflare dashboard for <strong>this</strong> worker (cfrouter) under <strong>Settings → Variables</strong> (Secrets):<br>' +
              '• <code>CF_API_TOKEN</code> — create at <strong>My Profile → API Tokens → Create Token → Custom token</strong> with <strong>Account → Workers Scripts → Edit</strong> for your account only. Do not paste it anywhere else; it is never shown in this panel.<br>' +
              '• <code>CF_ACCOUNT_ID</code> — the Account ID shown on the Workers &amp; Pages overview page.<br>' +
              'Then reload this page and click Bootstrap again. (The token is only used server-side to PUT each ticked relay with its placement region — the same deploy wrangler would do.)';
          }
          return;
        }
        const rs = s.routeState || {};
        const ps = s.placementState || {};
        const routeSummary = Object.keys(rs).length
          ? ' routes: ' + Object.entries(rs).map(([c, on]) => c.toUpperCase() + '=' + (on === null ? '?' : on ? 'on' : 'OFF') + '@' + (ps[c] || 'none')).join(', ') + (s.subdomain ? ' | subdomain=' + s.subdomain : '')
          : '';
        box.textContent = 'Redeploying ticked relays WITH placement via Cloudflare API…' + routeSummary;
        const r = await fetch('/admin/providers/egress-bootstrap', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'provider_id=' + PROVIDER_ID });
        const d = await r.json().catch(() => ({}));
        if (d.error) { box.textContent = 'Bootstrap failed: ' + d.error; return; }
        const lines = ['Bootstrap deploy results:'];
        for (const res of (d.results || [])) {
          lines.push(res.country.toUpperCase() + ': ' + (res.ok ? '✓' : '✗') + ' region=' + res.region + ' — ' + res.detail);
        }
        if (d.skipped && d.skipped.length) lines.push('Skipped (no binding): ' + d.skipped.map(c => c.toUpperCase()).join(', '));
        lines.push('', 'Placement can take a minute to propagate. Click 🌐 Probe egress IP again — every country should now show its own IP/country (before, all four showed the same US IP).');
        box.textContent = lines.join('\\n');
      } catch (e) {
        box.textContent = 'Bootstrap error: ' + e.message;
      }
    }

    // Enable-only: flip workers.dev routes on without touching scripts.
    async function enableEgressRoutes() {
      const box = document.getElementById('egress-test-result');
      box.style.display = 'block';
      box.textContent = 'Enabling workers.dev routes for ticked relays…';
      try {
        const r = await fetch('/admin/providers/egress-enable-routes', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'provider_id=' + PROVIDER_ID });
        const d = await r.json().catch(() => ({}));
        if (d.error) { box.textContent = 'Enable routes failed: ' + d.error; return; }
        const lines = ['Enable-routes results:'];
        for (const res of (d.results || [])) {
          lines.push(res.country.toUpperCase() + ': ' + (res.ok ? '✓' : '✗') + ' — ' + res.detail);
        }
        lines.push('', 'Now click 🌐 Probe egress IP again. If a line still says route=false, the API token lacks Workers Scripts write for that script — re-create CF_API_TOKEN with Account → Workers Scripts → Edit.');
        box.textContent = lines.join('\\n');
      } catch (e) {
        box.textContent = 'Enable routes error: ' + e.message;
      }
    }

    // ── Egress tabs: placement countries vs subscription configs ──
    let _subConfigs = [];
    let _subSelected = new Set();
    try { _subConfigs = JSON.parse(${JSON.stringify(JSON.stringify(parseSubConfigs(p.egress_sub_configs)))}); } catch (e) { _subConfigs = []; }
    try { _subSelected = new Set(JSON.parse(${JSON.stringify(JSON.stringify(parseSubSelected(p.egress_sub_selected)))})); } catch (e) { _subSelected = new Set(); }

    function setEgressTab(which) {
      const placBtn = document.getElementById('egress-tab-placement-btn');
      const subBtn = document.getElementById('egress-tab-sub-btn');
      const placPane = document.getElementById('egress-pane-placement');
      const subPane = document.getElementById('egress-pane-subscription');
      if (!placBtn || !subBtn || !placPane || !subPane) return;
      const isSub = which === 'subscription';
      placPane.style.display = isSub ? 'none' : '';
      subPane.style.display = isSub ? '' : 'none';
      placBtn.className = 'btn btn-sm ' + (isSub ? 'btn-secondary' : 'btn-primary');
      subBtn.className = 'btn btn-sm ' + (isSub ? 'btn-primary' : 'btn-secondary');
      if (isSub) {
        const sel = document.getElementById('egress-mode-select');
        if (sel) sel.value = 'subscription';
        toggleEgressChain();
        renderSubList();
      }
    }

    function renderSubList() {
      const box = document.getElementById('egress-sub-list');
      if (!box) return;
      if (!_subConfigs.length) {
        box.innerHTML = '<div style="font-size:12px;color:var(--text-muted);padding:10px 0">No config extracted yet — provide the link above and click "Fetch & extract".</div>';
        return;
      }
      const pill = (c) => cOK(c)
        ? '<span style="font-size:9px;padding:1px 6px;border-radius:99px;background:rgba(16,185,129,0.15);color:#10b981">Tunnelable</span>'
        : '<span style="font-size:9px;padding:1px 6px;border-radius:99px;background:rgba(148,163,184,0.15);color:var(--text-muted)">Display only</span>';
      function cOK(c){ return !!c.usable; }
      box.innerHTML = '<div style="display:flex;flex-direction:column;gap:6px">' + _subConfigs.map(function(c, i){
        const checked = _subSelected.has(i) ? 'checked' : '';
        const dis = c.usable ? '' : 'disabled';
        const title = (c.proto||'') + ' · ' + (c.network||'') + '/' + (c.security||'-') + ' · ' + (c.host||'') + ':' + (c.port||'');
        return '<label title="' + title.replace(/"/g,'&quot;') + '" style="display:flex;align-items:center;gap:8px;padding:8px 12px;border-radius:8px;background:rgba(255,255,255,0.02);border:1px solid var(--border-subtle);font-size:12px;color:var(--text-secondary);cursor:pointer">'
          + '<input type="checkbox" data-sub-idx="' + i + '" ' + checked + ' ' + dis + ' onchange="toggleSubConfig(' + i + ', this.checked)">'
          + '<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + escapeSubHtml(c.name || ((c.host||'?')+':'+(c.port||'?'))) + '</span>'
          + pill(c)
          + '<button type="button" class="btn btn-sm btn-secondary" onclick="probeSubConfig(' + i + ')" title="Probe this config: what IP/country does it show?">🌐</button>'
          + '</label>';
      }).join('')
      + '</div><div style="display:flex;gap:8px;align-items:center;margin-top:10px;flex-wrap:wrap">'
      + '<button type="button" class="btn btn-sm btn-primary" onclick="saveSubSelection()">💾 Save selection &amp; rotation</button>'
      + '<span style="font-size:11px;color:var(--text-muted)">' + _subSelected.size + ' selected of ' + _subConfigs.length + ' configs · rotates every N requests (field below)</span></div>';
    }
    function escapeSubHtml(x){ const d=document.createElement('div'); d.textContent=String(x||''); return d.innerHTML; }
    function toggleSubConfig(i, on){ if (on) _subSelected.add(i); else _subSelected.delete(i); renderSubList(); }

    async function fetchEgressSub() {
      const box = document.getElementById('egress-sub-list');
      const urlEl = document.getElementById('egress-sub-url-input');
      const textEl = document.getElementById('egress-sub-text-input');
      if (box) box.innerHTML = '<div style="font-size:12px;color:var(--text-secondary)">Fetching subscription…</div>';
      try {
        const resp = await fetch('/admin/providers/egress-sub-fetch', {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'provider_id=' + PROVIDER_ID + '&egress_sub_url=' + encodeURIComponent((urlEl && urlEl.value) || '') + '&egress_sub_text=' + encodeURIComponent((textEl && textEl.value) || '')
        });
        const d = await resp.json().catch(() => ({}));
        if (!resp.ok || d.error) { if (box) box.innerHTML = '<div style="font-size:12px;color:#f43f5e">✗ ' + escapeSubHtml(d.error || ('HTTP ' + resp.status)) + '</div>'; return; }
        _subConfigs = d.configs || [];
        // Re-fetch full configs (with raw/usable) is server-stored; list uses summary + selection:
        // server returns summary only, so usable flags come from d.configs.
        _subSelected = new Set(d.selected || []);
        renderSubList();
      } catch (e) { if (box) box.innerHTML = '<div style="font-size:12px;color:#f43f5e">✗ ' + escapeSubHtml(e.message) + '</div>'; }
    }

    async function saveSubSelection() {
      const rotateEl = document.querySelector('input[name="egress_rotate_every"]');
      const enabledEl = document.querySelector('input[name="egress_enabled"]');
      try {
        const resp = await fetch('/admin/providers/egress-sub-set', {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'provider_id=' + PROVIDER_ID
            + '&egress_sub_selected=' + encodeURIComponent(JSON.stringify([..._subSelected]))
            + '&egress_rotate_every=' + encodeURIComponent((rotateEl && rotateEl.value) || '100')
            + '&egress_enabled=' + (enabledEl && enabledEl.checked ? '1' : '0')
        });
        const d = await resp.json().catch(() => ({}));
        if (!resp.ok || d.error) { alert('Save failed: ' + (d.error || ('HTTP ' + resp.status))); return; }
        alert('Saved — ' + (_subSelected.size) + ' configs selected, rotating every ' + d.rotateEvery + ' requests.');
        setEgressTab('subscription');
      } catch (e) { alert('Error: ' + e.message); }
    }

    async function probeSubConfig(i) {
      const box = document.getElementById('egress-test-result');
      if (box) { box.style.display = 'block'; box.textContent = 'Probing config #' + i + ' …'; }
      try {
        const resp = await fetch('/admin/providers/egress-ip-probe', {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'provider_id=' + PROVIDER_ID + '&config_index=' + i
        });
        const d = await resp.json().catch(() => ({}));
        const eg = d.egress || {};
        const line = d.ok
          ? ('#' + i + ' ' + (d.label||'') + ': egress ip=' + (eg.ip||'?') + ' country=' + (eg.country||'?') + ' via=' + (d.via||'?'))
          : ('#' + i + ' ✗ ' + (d.error || ('HTTP ' + resp.status)));
        if (box) box.textContent = line;
      } catch (e) { if (box) box.textContent = 'Probe error: ' + e.message; }
    }

    function toggleEgressChain() {
      const sel = document.getElementById('egress-mode-select');
      const box = document.getElementById('egress-chain-box');
      if (sel && box) box.style.display = sel.value === 'chain' ? '' : 'none';
    }
    toggleEgressChain();

    // ── Test All Models (Sequential) ──
    async function testAllModels() {
      const testAllBtn = document.getElementById('test-all-btn');
      const progressDiv = document.getElementById('test-all-progress');
      const modelRows = document.querySelectorAll('.model-row');
      if (!modelRows.length) return;

      testAllBtn.disabled = true;
      testAllBtn.innerHTML = '⏳ Testing...';
      progressDiv.style.display = 'block';
      progressDiv.innerHTML = '<div style="display:flex;align-items:center;gap:8px;font-size:12px;color:var(--text-secondary)"><div class="fetch-spinner"></div><span id="test-all-status">Preparing tests...</span></div>';

      // Collect model IDs from the rows
      const modelElements = [];
      modelRows.forEach((row, i) => {
        const idEl = row.querySelector('[style*="font-family"]');
        if (idEl) {
          const fullId = idEl.textContent.trim();
          const rawId = fullId.replace(PROVIDER_SLUG + '/', '');
          modelElements.push({ rawId, fullId, idx: i });
        }
      });

      let passed = 0, failed = 0;

      for (let i = 0; i < modelElements.length; i++) {
        const m = modelElements[i];
        const statusEl = document.getElementById('test-all-status');
        statusEl.textContent = 'Testing ' + (i+1) + '/' + modelElements.length + ': ' + m.rawId;

        // Highlight current row
        const row = document.getElementById('model-row-' + m.idx);
        if (row) { row.style.borderColor = 'rgba(59,130,246,0.4)'; row.style.background = 'rgba(59,130,246,0.06)'; }

        try {
          const resp = await fetch('/admin/providers/test-model', {
            method: 'POST',
            headers: {'Content-Type': 'application/x-www-form-urlencoded'},
            body: 'provider_id=' + PROVIDER_ID + '&model_id=' + encodeURIComponent(m.rawId)
          });
          const data = await resp.json();
          if (data.ok) {
            passed++;
            if (row) { row.style.borderColor = 'rgba(16,185,129,0.3)'; row.style.background = 'rgba(16,185,129,0.04)'; }
            const btn = document.getElementById('test-btn-' + m.idx);
            if (btn) btn.innerHTML = '✅';
            const status = document.getElementById('model-status-' + m.idx);
            if (status) status.innerHTML = '✅';
          } else {
            failed++;
            if (row) { row.style.borderColor = 'rgba(244,63,94,0.3)'; row.style.background = 'rgba(244,63,94,0.04)'; }
            const btn = document.getElementById('test-btn-' + m.idx);
            if (btn) btn.innerHTML = '❌';
            const status = document.getElementById('model-status-' + m.idx);
            if (status) status.innerHTML = '❌';
          }
        } catch (e) {
          failed++;
          if (row) { row.style.borderColor = 'rgba(244,63,94,0.3)'; }
          const btn = document.getElementById('test-btn-' + m.idx);
          if (btn) btn.innerHTML = '❌';
          const status = document.getElementById('model-status-' + m.idx);
          if (status) status.innerHTML = '❌';
        }
        // Small delay between tests
        await new Promise(r => setTimeout(r, 300));
      }

      // Final summary toast
      const statusEl = document.getElementById('test-all-status');
      statusEl.innerHTML = '<span style="color:var(--accent-green)">' + passed + ' passed</span> · <span style="color:' + (failed > 0 ? 'var(--accent-rose)' : 'var(--text-muted)') + '">' + failed + ' failed</span> · ' + modelElements.length + ' total';
      testAllBtn.disabled = false;
      testAllBtn.innerHTML = '🧪 Test All';
      showToast(passed + '/' + modelElements.length + ' models working' + (failed > 0 ? ' (' + failed + ' failed)' : ''), failed > 0 ? 'error' : 'success');
    }

    // Auto-fetch models if none are loaded yet
    (function() {
      const list = document.getElementById('models-list');
      const hasNoModels = list && list.textContent.includes('No models fetched yet');
      if (hasNoModels && ${p.enabled ? 'true' : 'false'}) {
        fetchModelsAjax();
      }
    })();
    </script>
  `;

  return new Response(adminLayout(p.name + " - Provider", "providers", content), {
    headers: { "Content-Type": "text/html; charset=UTF-8" }
  });
}

// ─── API Documentation Page ──────────────────────────────────────────────

const docsHtml = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>CFRouter API Docs</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{background:#0b1020;color:#fff;font-family:Inter,Arial,sans-serif;line-height:1.6}
.container{width:100%;max-width:1100px;margin:auto;padding:40px 20px}
.hero{margin-bottom:40px}
.hero h1{font-size:36px;margin-bottom:8px}
.hero p{color:#a0a7c0;font-size:16px}
.base-url{background:#11182d;border:1px solid #1f2940;padding:14px 16px;border-radius:10px;margin-top:16px;font-family:monospace;font-size:14px}
.auth-box{background:#2b1d12;border:1px solid #5c3b1e;padding:16px;border-radius:10px;margin-top:16px}
.auth-box h3{font-size:14px;margin-bottom:6px}
.auth-box p{color:#a0a7c0;font-size:13px}
.section{margin-top:48px}
.section-title{font-size:24px;margin-bottom:16px}
.endpoint{background:#11182d;border:1px solid #1f2940;border-radius:12px;overflow:hidden;margin-bottom:24px}
.endpoint-header{padding:16px 20px;display:flex;align-items:center;gap:12px;border-bottom:1px solid #1f2940}
.method{padding:4px 10px;border-radius:6px;font-weight:bold;font-size:12px}
.get{background:#1f6feb}.post{background:#238636}
.path{font-family:monospace;font-size:16px}
.endpoint-body{padding:20px}
.endpoint-body p{color:#a0a7c0;font-size:14px}
pre{background:#0d1425;padding:16px;border-radius:8px;overflow:auto;margin-top:12px;border:1px solid #1d2740;font-size:13px}
code{color:#8bd5ff}
table{width:100%;border-collapse:collapse;margin-top:12px}
th,td{border:1px solid #1f2940;padding:10px 14px;text-align:left;font-size:13px}
th{background:#151f38}
.model-card{background:#11182d;border:1px solid #1f2940;border-radius:10px;padding:16px;margin-bottom:12px}
.model-name{font-size:18px;font-weight:600;margin-bottom:4px}
.badge{display:inline-block;background:#1d2a4a;padding:4px 8px;border-radius:6px;margin-right:6px;margin-top:6px;font-size:12px}
.copy-btn{margin-top:8px;background:#2563eb;border:none;color:#fff;padding:8px 12px;border-radius:6px;cursor:pointer;font-size:12px}
.copy-btn:hover{opacity:0.9}
.footer{margin-top:60px;color:#7d859f;text-align:center;font-size:13px}
h3{font-size:15px;margin-top:20px}
</style>
</head>
<body>
<div class="container">
  <div class="hero">
    <h1>CFRouter API</h1>
    <p>OpenAI-compatible AI Gateway with round-robin load balancing</p>
    <div class="base-url">Base URL: <strong>https://your-worker.workers.dev</strong></div>
    <div class="auth-box">
      <h3>Authentication</h3>
      <p>Send your API key in whichever header your client uses — all three are accepted:</p>
      <pre><code>Authorization: Bearer YOUR_API_KEY   # OpenAI SDK, Cline, Continue
x-api-key: YOUR_API_KEY             # Anthropic SDK, Claude Code
x-goog-api-key: YOUR_API_KEY        # Gemini SDK</code></pre>
      <p style="margin-top:10px">Gateway tokens start with <code>sk-</code>.</p>
    </div>
  </div>

  <div class="section">
    <h2 class="section-title">Connect a Coding Agent</h2>
    <p style="color:#a0a7c0;margin-bottom:16px">Claude Code and Cline drive every file edit and shell command through <strong>tool calls</strong>. Tool calling is supported on all three dialects, streaming and non-streaming. You need three things: the base URL <code>https://your-worker.workers.dev/v1</code>, your gateway token, and a model named <code>slug/model</code>.</p>

    <div class="endpoint">
      <div class="endpoint-header">
        <span class="method post">ENV</span>
        <span class="path">Claude Code</span>
      </div>
      <div class="endpoint-body">
        <p>Claude Code speaks the Anthropic Messages API, served natively at <code>/v1/messages</code>.</p>
        <pre><code>export ANTHROPIC_BASE_URL="https://your-worker.workers.dev"
export ANTHROPIC_API_KEY="sk-your-api-key-here"
export ANTHROPIC_MODEL="openai/gpt-4o"

claude</code></pre>
        <p style="margin-top:10px"><code>ANTHROPIC_BASE_URL</code> takes no <code>/v1</code> suffix — Claude Code appends <code>/v1/messages</code> itself.</p>
      </div>
    </div>

    <div class="endpoint">
      <div class="endpoint-header">
        <span class="method post">UI</span>
        <span class="path">Cline</span>
      </div>
      <div class="endpoint-body">
        <table>
          <tr><th>Field</th><th>Value</th></tr>
          <tr><td>API Provider</td><td>OpenAI Compatible</td></tr>
          <tr><td>Base URL</td><td><code>https://your-worker.workers.dev/v1</code></td></tr>
          <tr><td>API Key</td><td>your <code>sk-...</code> gateway token</td></tr>
          <tr><td>Model ID</td><td><code>slug/model</code>, e.g. <code>openai/gpt-4o</code></td></tr>
        </table>
      </div>
    </div>

    <div class="endpoint">
      <div class="endpoint-header">
        <span class="method post">JSON</span>
        <span class="path">Continue</span>
      </div>
      <div class="endpoint-body">
        <p>In <code>~/.continue/config.json</code>:</p>
        <pre><code>{
  "title": "CFRouter",
  "provider": "openai",
  "model": "openai/gpt-4o",
  "apiBase": "https://your-worker.workers.dev/v1",
  "apiKey": "sk-your-api-key-here"
}</code></pre>
      </div>
    </div>
  </div>

  <div class="section">
    <h2 class="section-title">Models</h2>
    <p style="color:#a0a7c0;margin-bottom:16px">Models are determined by your configured providers. Use the model ID format: <code>provider-slug/model-name</code></p>
    <div class="model-card">
      <div class="model-name">openai/gpt-4o</div>
      <div style="color:#a0a7c0">Example: OpenAI GPT-4o</div>
      <span class="badge">Vision</span><span class="badge">128k context</span>
    </div>
    <div class="model-card">
      <div class="model-name">anthropic/claude-3.5-sonnet</div>
      <div style="color:#a0a7c0">Example: Anthropic Claude 3.5 Sonnet</div>
      <span class="badge">Vision</span><span class="badge">200k context</span>
    </div>
  </div>

  <div class="section">
    <h2 class="section-title">Endpoints</h2>

    <div class="endpoint">
      <div class="endpoint-header">
        <div class="method get">GET</div>
        <div class="path">/v1/models</div>
      </div>
      <div class="endpoint-body">
        <p>Returns all available models in OpenAI-compatible format.</p>
        <h3>Example</h3>
<pre><code>curl https://your-worker.workers.dev/v1/models</code></pre>
        <h3>Response</h3>
<pre><code>{
  "object": "list",
  "data": [
    { "id": "gpt-4o", "object": "model", "owned_by": "cfrouter" },
    { "id": "llama-3-8b", "object": "model", "owned_by": "cfrouter" }
  ]
}</code></pre>
      </div>
    </div>

    <div class="endpoint">
      <div class="endpoint-header">
        <div class="method post">POST</div>
        <div class="path">/v1/chat/completions</div>
      </div>
      <div class="endpoint-body">
        <p>Generate chat completions. OpenAI-compatible format for agent integration.</p>
        <h3>Headers</h3>
        <table>
          <tr><th>Header</th><th>Value</th></tr>
          <tr><td>Authorization</td><td>Bearer YOUR_API_KEY</td></tr>
          <tr><td>x-api-key</td><td>YOUR_API_KEY (Anthropic-style clients)</td></tr>
          <tr><td>Content-Type</td><td>application/json</td></tr>
        </table>
        <h3>Request Body</h3>
<pre><code>{
  "model": "openai/gpt-4o",
  "messages": [
    { "role": "user", "content": "Hello!" }
  ],
  "temperature": 0.7,
  "max_tokens": 2048,
  "stream": false
}</code></pre>
        <h3>cURL</h3>
<pre><code id="chat-curl">curl -X POST https://your-worker.workers.dev/v1/chat/completions \\
  -H "Authorization: Bearer YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"openai/gpt-4o","messages":[{"role":"user","content":"Hello!"}],"stream":false}'</code></pre>
<button class="copy-btn" onclick="navigator.clipboard.writeText(document.getElementById('chat-curl').innerText);this.textContent='Copied!'">Copy</button>
      </div>
    </div>

    <div class="endpoint">
      <div class="endpoint-header">
        <div class="method post">POST</div>
        <div class="path">/v1/embeddings</div>
      </div>
      <div class="endpoint-body">
        <p>Generate vector embeddings for semantic search and RAG systems.</p>
        <h3>Request Body</h3>
<pre><code>{
  "model": "text-embedding-small",
  "input": ["Hello world", "Testing embeddings"]
}</code></pre>
      </div>
    </div>

    <!-- Anthropic Messages API -->
    <div class="endpoint">
      <div class="endpoint-header">
        <div class="method post">POST</div>
        <div class="path">/v1/messages</div>
      </div>
      <div class="endpoint-body">
        <p>Anthropic Messages API compatible endpoint. Converts to OpenAI format internally. Full tool calling — <code>tools</code>, <code>tool_choice</code>, <code>tool_use</code> and <code>tool_result</code> blocks — is supported in streaming and non-streaming mode. This is the endpoint Claude Code calls.</p>
        <h3>Request Body</h3>
<pre><code>{
  "model": "anthropic/claude-3.5-sonnet",
  "max_tokens": 1024,
  "system": "You are a helpful assistant.",
  "messages": [
    { "role": "user", "content": "Hello!" }
  ],
  "tools": [
    {
      "name": "read_file",
      "description": "Read a file from disk",
      "input_schema": {
        "type": "object",
        "properties": { "path": { "type": "string" } },
        "required": ["path"]
      }
    }
  ],
  "stream": false
}</code></pre>
        <h3>cURL</h3>
<pre><code id="anthropic-curl">curl -X POST https://your-worker.workers.dev/v1/messages \\
  -H "x-api-key: YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"anthropic/claude-3.5-sonnet","max_tokens":1024,"messages":[{"role":"user","content":"Hello!"}]}'</code></pre>
<button class="copy-btn" onclick="navigator.clipboard.writeText(document.getElementById('anthropic-curl').innerText);this.textContent='Copied!'">Copy</button>
      </div>
    </div>

    <!-- Anthropic count_tokens -->
    <div class="endpoint">
      <div class="endpoint-header">
        <div class="method post">POST</div>
        <div class="path">/v1/messages/count_tokens</div>
      </div>
      <div class="endpoint-body">
        <p>Estimate the token count of a request. Answered locally by the gateway — nothing is sent upstream. Counts the system prompt, all messages, tool inputs, tool results and the tool definitions, weightings non-ASCII text at roughly one token per character.</p>
        <h3>cURL</h3>
<pre><code id="count-tokens-curl">curl -X POST https://your-worker.workers.dev/v1/messages/count_tokens \\
  -H "x-api-key: YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"anthropic/claude-3.5-sonnet","messages":[{"role":"user","content":"Hello!"}]}'</code></pre>
<button class="copy-btn" onclick="navigator.clipboard.writeText(document.getElementById('count-tokens-curl').innerText);this.textContent='Copied!'">Copy</button>
        <h3>Response</h3>
<pre><code>{ "input_tokens": 14 }</code></pre>
      </div>
    </div>

    <!-- Gemini API -->
    <div class="endpoint">
      <div class="endpoint-header">
        <div class="method post">POST</div>
        <div class="path">/v1beta/models/{model}:generateContent</div>
      </div>
      <div class="endpoint-body">
        <p>Google Gemini API compatible endpoint. Converts to OpenAI format internally. Tool definitions map to OpenAI functions, and incoming tool calls are returned as <code>functionCall</code> parts. Use <code>:streamGenerateContent</code> in place of <code>:generateContent</code> for a streamed response — newline-delimited JSON, one candidate chunk per line, ending with <code>{"done": true}</code> rather than <code>data:</code>-framed SSE.</p>
        <h3>Request Body</h3>
<pre><code>{
  "contents": [
    { "role": "user", "parts": [{ "text": "Hello!" }] }
  ],
  "systemInstruction": {
    "parts": [{ "text": "You are a helpful assistant." }]
  },
  "generationConfig": {
    "maxOutputTokens": 1024,
    "temperature": 0.7
  }
}</code></pre>
        <h3>cURL</h3>
<pre><code id="gemini-curl">curl -X POST https://your-worker.workers.dev/v1beta/models/google/gemini-pro:generateContent \\
  -H "x-goog-api-key: YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"contents":[{"role":"user","parts":[{"text":"Hello!"}]}]}'</code></pre>
<button class="copy-btn" onclick="navigator.clipboard.writeText(document.getElementById('gemini-curl').innerText);this.textContent='Copied!'">Copy</button>
        <h3>Streaming</h3>
<pre><code id="gemini-stream-curl">curl -N -X POST https://your-worker.workers.dev/v1beta/models/google/gemini-pro:streamGenerateContent \\
  -H "x-goog-api-key: YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"contents":[{"role":"user","parts":[{"text":"Hello!"}]}]}'</code></pre>
<button class="copy-btn" onclick="navigator.clipboard.writeText(document.getElementById('gemini-stream-curl').innerText);this.textContent='Copied!'">Copy</button>
      </div>
    </div>
  </div>

  <div class="footer">CFRouter Gateway &middot; Powered by Cloudflare Workers</div>
</div>
</body>
</html>`;