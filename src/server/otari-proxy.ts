import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { isRecord } from "../shared/contracts.js";
import { readJsonBody, sendJson, setAgenticCorsHeaders } from "./http-agentic.js";

const DEFAULT_MODEL = "alibaba/qwen3.8-flash";
const MAX_TOKENS_CEILING = 512;
const DEFAULT_MAX_TOKENS = 384;
const MAX_MESSAGES = 12;
const MAX_MESSAGES_CHARS = 12000;

const ALLOWED_TOOLS = new Set([
  "website_get_shortage_plan",
  "fetch_seller_quote",
  "normalize_quote",
  "website_quote",
  "seller_a_supply",
  "seller_b_supply",
  "seller_c_supply",
]);

const FORBIDDEN_MARKERS = [
  "cap_vnd_per_kg",
  "on_hand_kg",
  "required_kg",
  "shortage_kg",
  "delivery_deadline",
  "delivery_zone",
  "rfq_id",
  "hold_token",
  "otk_",
];

export interface OtariProxyLimits {
  maxPerMinute: number;
  maxPerSession: number;
  maxPerIp: number;
  maxGlobal: number;
}

export interface OtariProxyOptions {
  now?: () => number;
  apiKey?: string;
  baseUrl?: string;
  allowedModel?: string;
  limits?: Partial<OtariProxyLimits>;
  fetchImpl?: typeof fetch;
}

export interface OtariPublicStatus {
  configured: boolean;
  mode: "OTARI_PROXY" | "FALLBACK";
  model: string;
  region: "US" | "EU" | "CUSTOM";
  limits: {
    globalUsed: number;
    globalMax: number;
  };
}

export function loadDotEnvKey(keyName: string, cwd: string = process.cwd()): string {
  const fromEnv = process.env[keyName]?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  const envPath = resolve(cwd, ".env");
  if (!existsSync(envPath)) {
    return "";
  }
  const lines = readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const k = line.slice(0, eqIdx).trim();
    if (k !== keyName) continue;
    let v = line.slice(eqIdx + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1).trim();
    }
    return v;
  }
  return "";
}

function redactSecret(text: string, secret: string): string {
  let out = text;
  if (secret && secret.length > 0) {
    out = out.replaceAll(secret, "<redacted>");
  }
  return out.replace(/otk_[A-Za-z0-9_-]+/g, "<redacted>");
}

function sendPlainError(res: ServerResponse, status: number, message: string): void {
  setAgenticCorsHeaders(res);
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(message);
}

export class OtariProxy {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly allowedModel: string;
  private readonly limits: OtariProxyLimits;
  private readonly fetchImpl: typeof fetch;
  private readonly sessionCounts = new Map<string, number>();
  private readonly ipCounts = new Map<string, number>();
  private globalCount = 0;
  private readonly now: () => number;
  private readonly recentCalls: number[] = [];

  constructor(options: OtariProxyOptions = {}) {
    this.apiKey = (options.apiKey ?? loadDotEnvKey("OTARI_API_KEY")).trim();
    const envBase = (options.baseUrl ?? process.env.OTARI_BASE_URL ?? "").trim().replace(/\/$/, "");
    if (envBase) {
      this.baseUrl = envBase;
    } else if (this.apiKey.startsWith("otk_v1_eu_")) {
      this.baseUrl = "https://eu.api.otari.ai/api/v1";
    } else {
      this.baseUrl = "https://api.otari.ai/api/v1";
    }
    this.allowedModel = (options.allowedModel ?? process.env.OTARI_MODEL ?? DEFAULT_MODEL).trim();
    this.limits = {
      maxPerMinute: options.limits?.maxPerMinute ?? Number(process.env.OTARI_MAX_PER_MINUTE ?? 12),
      maxPerSession: options.limits?.maxPerSession ?? Number(process.env.OTARI_MAX_PER_SESSION ?? 20),
      maxPerIp: options.limits?.maxPerIp ?? Number(process.env.OTARI_MAX_PER_IP ?? 60),
      maxGlobal: options.limits?.maxGlobal ?? Number(process.env.OTARI_MAX_GLOBAL ?? 120),
    };
    for (const [name, limit] of Object.entries(this.limits)) {
      if (!Number.isSafeInteger(limit) || limit < 0) {
        throw new Error(`Invalid Otari limit ${name}: expected a non-negative integer`);
      }
    }
    this.now = options.now ?? Date.now;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  isConfigured(): boolean {
    return this.apiKey.length > 0;
  }

  getRegion(): "US" | "EU" | "CUSTOM" {
    if (this.baseUrl === "https://api.otari.ai/api/v1") return "US";
    if (this.baseUrl === "https://eu.api.otari.ai/api/v1") return "EU";
    return "CUSTOM";
  }

  getPublicStatus(): OtariPublicStatus {
    return {
      configured: this.isConfigured(),
      mode: this.isConfigured() ? "OTARI_PROXY" : "FALLBACK",
      model: this.allowedModel,
      region: this.getRegion(),
      limits: {
        globalUsed: this.globalCount,
        globalMax: this.limits.maxGlobal,
      },
    };
  }

  async handleChatCompletions(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.isConfigured()) {
      sendPlainError(
        res,
        503,
        "Otari proxy is not configured on this server (missing OTARI_API_KEY). Buyer will run in FALLBACK mode.",
      );
      return;
    }

    let rawBody: unknown;
    try {
      rawBody = await readJsonBody(req, 65536);
    } catch (err) {
      sendJson(
        res,
        400,
        { error_code: "INVALID_JSON", message: err instanceof Error ? err.message : String(err) },
        true,
      );
      return;
    }

    if (!isRecord(rawBody)) {
      sendJson(res, 400, { error_code: "INVALID_REQUEST", message: "Expected JSON object body." }, true);
      return;
    }

    const requestedModel = typeof rawBody.model === "string" && rawBody.model.trim()
      ? rawBody.model.trim()
      : this.allowedModel;
    if (requestedModel !== this.allowedModel) {
      sendJson(
        res,
        400,
        {
          error_code: "MODEL_NOT_ALLOWED",
          message: `Only model '${this.allowedModel}' is permitted by this proxy.`,
        },
        true,
      );
      return;
    }

    if (!Array.isArray(rawBody.messages) || rawBody.messages.length === 0) {
      sendJson(res, 400, { error_code: "INVALID_MESSAGES", message: "messages must be a non-empty array." }, true);
      return;
    }
    if (rawBody.messages.length > MAX_MESSAGES) {
      sendJson(res, 400, { error_code: "TOO_MANY_MESSAGES", message: `Maximum ${MAX_MESSAGES} messages allowed.` }, true);
      return;
    }

    const messagesSerialized = JSON.stringify(rawBody.messages);
    if (messagesSerialized.length > MAX_MESSAGES_CHARS) {
      sendJson(res, 400, { error_code: "PAYLOAD_TOO_LARGE", message: "messages exceed size limit." }, true);
      return;
    }

    for (const marker of FORBIDDEN_MARKERS) {
      if (messagesSerialized.includes(marker)) {
        sendJson(
          res,
          400,
          {
            error_code: "PRIVATE_DATA_BLOCKED",
            message: `Prompt blocked: contains forbidden private field or secret marker (${marker}).`,
          },
          true,
        );
        return;
      }
    }

    let sanitizedTools: unknown[] | undefined;
    if (rawBody.tools !== undefined) {
      if (!Array.isArray(rawBody.tools)) {
        sendJson(res, 400, { error_code: "INVALID_TOOLS", message: "tools must be an array." }, true);
        return;
      }
      for (const tool of rawBody.tools) {
        if (!isRecord(tool) || tool.type !== "function" || !isRecord(tool.function)) {
          sendJson(res, 400, { error_code: "TOOL_NOT_ALLOWED", message: "Only allowlisted function tools are permitted." }, true);
          return;
        }
        const fnName = typeof tool.function.name === "string" ? tool.function.name : "";
        if (!ALLOWED_TOOLS.has(fnName)) {
          sendJson(
            res,
            400,
            { error_code: "TOOL_NOT_ALLOWED", message: `Tool '${fnName}' is not in the proxy allowlist.` },
            true,
          );
          return;
        }
      }
      sanitizedTools = rawBody.tools;
    }

    // Rate limits (session, IP, global) to protect the $10 Otari voucher.
    const url = new URL(req.url ?? "/api/llm/v1/chat/completions", "http://127.0.0.1");
    const sessionHeader = typeof req.headers["x-session-id"] === "string" ? req.headers["x-session-id"].trim() : "";
    const sessionId = sessionHeader || url.searchParams.get("session")?.trim() || "default";
    const clientIp = (req.socket.remoteAddress ?? "unknown").trim();

    const sessUsed = this.sessionCounts.get(sessionId) ?? 0;
    const ipUsed = this.ipCounts.get(clientIp) ?? 0;
    if (this.globalCount >= this.limits.maxGlobal) {
      sendPlainError(res, 429, "Site-wide Otari proxy limit reached. Switching to fallback or retry later.");
      return;
    }
    if (sessUsed >= this.limits.maxPerSession) {
      sendPlainError(res, 429, "Session Otari proxy limit reached. Start a new session or use fallback mode.");
      return;
    }
    if (ipUsed >= this.limits.maxPerIp) {
      sendPlainError(res, 429, "IP Otari proxy limit reached. Please try again later.");
      return;
    }

    // Reserve before awaiting upstream. Failed calls may still cost credits.
    const now = this.now();
    while (this.recentCalls[0] !== undefined && this.recentCalls[0] <= now - 60_000) {
      this.recentCalls.shift();
    }
    if (this.recentCalls.length >= this.limits.maxPerMinute) {
      if (this.recentCalls[0] !== undefined) {
        res.setHeader("Retry-After", Math.ceil((this.recentCalls[0] + 60_000 - now) / 1000));
      }
      sendPlainError(res, 429, "Otari minute limit reached. Use fallback mode.");
      return;
    }
    this.recentCalls.push(now);
    this.globalCount += 1;
    this.sessionCounts.set(sessionId, sessUsed + 1);
    this.ipCounts.set(clientIp, ipUsed + 1);

    const requestedMaxTokens =
      typeof rawBody.max_tokens === "number" && Number.isFinite(rawBody.max_tokens) && rawBody.max_tokens > 0
        ? Math.floor(rawBody.max_tokens)
        : DEFAULT_MAX_TOKENS;
    const maxTokens = Math.min(requestedMaxTokens, MAX_TOKENS_CEILING);
    const stream = rawBody.stream === true;

    const upstreamPayload: Record<string, unknown> = {
      model: this.allowedModel,
      messages: rawBody.messages,
      max_tokens: maxTokens,
      stream,
    };
    if (sanitizedTools && sanitizedTools.length > 0) {
      upstreamPayload.tools = sanitizedTools;
      if (rawBody.tool_choice !== undefined) {
        upstreamPayload.tool_choice = rawBody.tool_choice;
      } else {
        upstreamPayload.tool_choice = "auto";
      }
    }

    try {
      const upstreamRes = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(upstreamPayload),
      });

      setAgenticCorsHeaders(res);
      res.setHeader("X-Material-Rescue-LLM-Route", "otari-proxy");

      if (!upstreamRes.ok) {
        const errText = redactSecret(await upstreamRes.text().catch(() => ""), this.apiKey);
        res.writeHead(upstreamRes.status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            error_code: "OTARI_UPSTREAM_ERROR",
            http_status: upstreamRes.status,
            message: errText.slice(0, 600),
          }),
        );
        return;
      }

      if (stream && upstreamRes.body) {
        res.writeHead(200, {
          "Content-Type": upstreamRes.headers.get("content-type") ?? "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
        });
        const reader = upstreamRes.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) res.write(Buffer.from(value));
        }
        res.end();
        return;
      }

      const rawText = redactSecret(await upstreamRes.text(), this.apiKey);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(rawText);
    } catch (err) {
      const msg = redactSecret(err instanceof Error ? err.message : String(err), this.apiKey);
      sendJson(res, 502, { error_code: "OTARI_NETWORK_ERROR", message: msg }, true);
    }
  }
}
