import {
  isRecord,
  parseQuoteResponse,
  type OtariNormalization,
  type QuoteResponse,
  type RfqPayload,
} from "../shared/contracts.js";
import { validateOtariNormalization, type OtariValidationResult } from "./rules.js";

export type SellerId = "A" | "B" | "C";

export interface PeerDescriptor {
  id: SellerId;
  origin: string;
  network: string;
}

export interface PeerGateState {
  peer: PeerDescriptor;
  allowed: boolean;
  ready: boolean;
  reason?: string;
}

export interface ParsedToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export type ProxyChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: unknown[] }
  | { role: "tool"; tool_call_id: string; name: string; content: string };

export interface ProxyToolDef {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface LlmTurnResult {
  calls: ParsedToolCall[];
  rawToolCalls: unknown[];
  content: string;
  usageText: string;
  respModel: string;
}

export type CallLlmFn = (
  sessionId: string,
  model: string,
  messages: ProxyChatMessage[],
  tools: ProxyToolDef[],
  toolChoice: "auto" | { type: "function"; function: { name: string } },
) => Promise<LlmTurnResult>;

export type RunVerificationStatus =
  | "OTARI_VERIFIED"
  | "PARTIAL_FALLBACK"
  | "FALLBACK"
  | "VALIDATION_BLOCKED";

export type ToolAuditReasonCode =
  | "FETCH_QUOTE_CALLED"
  | "SHORTAGE_PLAN_ONLY"
  | "INVALID_TOOL_CALL"
  | "NO_TOOL_CALL"
  | "OTARI_ERROR"
  | "FALLBACK";

export interface FetchedQuoteRecord {
  peer: PeerDescriptor;
  quote: QuoteResponse;
  fetchedViaTool: boolean;
}

export interface UnavailableSellerRecord {
  seller_id: string;
  reason: string;
  code: string;
}

export interface QuoteDiscoveryOptions {
  sessionId: string;
  rfq: RfqPayload;
  peerGates: PeerGateState[];
  allowedOrigins: string[];
  publishedInstructions: string;
  otariEnabled: boolean;
  model: string;
  lang: "vi" | "en";
  simulateMismatch: boolean;
  callLlm: CallLlmFn;
  fetchImpl?: typeof fetch;
  quoteTimeoutMs?: number;
  onProgress?: (vi: string, en: string) => void;
  onTrace?: (kind: string, detail: Record<string, string>) => void;
}

export interface OtariRunResult {
  quotes: FetchedQuoteRecord[];
  unavailableSellers: UnavailableSellerRecord[];
  otariResults: Map<string, OtariValidationResult>;
  verificationStatus: RunVerificationStatus;
  validationBlocked: boolean;
  blockedReasonCode: "DATA_MISMATCH" | "FALLBACK_MISSING_FIELDS" | null;
  agentReply: string;
  toolAuditReasonCode: ToolAuditReasonCode;
  toolSummary: string;
  lastModel: string;
  lastUsage: string;
  normalizeIssues: string[];
  otariCallAttempted: boolean;
  otariErrorMessage?: string;
}

type CachedQuoteOutcome =
  | { ok: true; peer: PeerDescriptor; quote: QuoteResponse; fetchedViaTool: boolean }
  | { ok: false; peer: PeerDescriptor; code: string; reason: string };

const VALID_SELLER_IDS = new Set<string>(["A", "B", "C"]);

function isValidFetchSellerArgs(args: Record<string, unknown>, expectedMaterial: string): args is { seller_id: SellerId; material_code: string } {
  const keys = Object.keys(args);
  if (keys.some((k) => k !== "seller_id" && k !== "material_code")) {
    return false;
  }
  return (
    typeof args.seller_id === "string" &&
    VALID_SELLER_IDS.has(args.seller_id) &&
    typeof args.material_code === "string" &&
    args.material_code === expectedMaterial
  );
}

async function fetchJsonWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function executeQuoteDiscovery(options: QuoteDiscoveryOptions): Promise<OtariRunResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.quoteTimeoutMs ?? 10000;
  const allowedOriginSet = new Set(options.allowedOrigins);
  const gateById = new Map<SellerId, PeerGateState>();
  const unavailableSellers: UnavailableSellerRecord[] = [];
  const quoteCache = new Map<SellerId, CachedQuoteOutcome>();

  for (const gate of options.peerGates) {
    gateById.set(gate.peer.id, gate);
    if (!gate.allowed) {
      unavailableSellers.push({
        seller_id: gate.peer.id,
        code: "CONSENT_DECLINED",
        reason: gate.reason ?? "Permission denied for this peer",
      });
    } else if (!allowedOriginSet.has(gate.peer.origin)) {
      unavailableSellers.push({
        seller_id: gate.peer.id,
        code: "ORIGIN_NOT_ALLOWED",
        reason: gate.reason ?? `Origin ${gate.peer.origin} is not in allowed_peers`,
      });
    } else if (!gate.ready) {
      unavailableSellers.push({
        seller_id: gate.peer.id,
        code: "GRAPH_UNAVAILABLE",
        reason: gate.reason ?? "Manifest or network graph failed validation",
      });
    }
  }

  const readyPeers = options.peerGates.filter(
    (g) => g.allowed && g.ready && allowedOriginSet.has(g.peer.origin),
  );
  const readyIds = readyPeers.map((g) => g.peer.id);

  const fetchLiveQuoteForPeer = async (
    sellerId: SellerId,
    viaTool: boolean,
  ): Promise<CachedQuoteOutcome> => {
    const cached = quoteCache.get(sellerId);
    if (cached) {
      return cached;
    }

    const gate = gateById.get(sellerId);
    if (!gate) {
      const dummyPeer: PeerDescriptor = { id: sellerId, origin: "", network: "" };
      return {
        ok: false,
        peer: dummyPeer,
        code: "UNKNOWN_SELLER",
        reason: `Supplier ${sellerId} is not configured`,
      };
    }

    if (!gate.allowed || !allowedOriginSet.has(gate.peer.origin) || !gate.ready) {
      return {
        ok: false,
        peer: gate.peer,
        code: !gate.allowed
          ? "CONSENT_DECLINED"
          : !allowedOriginSet.has(gate.peer.origin)
            ? "ORIGIN_NOT_ALLOWED"
            : "GRAPH_UNAVAILABLE",
        reason: gate.reason ?? "Peer is not permitted or graph failed validation",
      };
    }

    options.onProgress?.(
      `Đang lấy báo giá Seller ${gate.peer.id}…`,
      `Requesting quote from Seller ${gate.peer.id}…`,
    );

    try {
      const qRes = await fetchJsonWithTimeout(
        fetchImpl,
        `${gate.peer.origin}/api/actions/quote?session=${encodeURIComponent(options.sessionId)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(options.rfq),
        },
        timeoutMs,
      );
      let qRaw: unknown;
      try {
        qRaw = await qRes.json();
      } catch {
        const outcome: CachedQuoteOutcome = {
          ok: false,
          peer: gate.peer,
          code: "INVALID_JSON",
          reason: `Invalid JSON response (HTTP ${qRes.status})`,
        };
        quoteCache.set(sellerId, outcome);
        return outcome;
      }

      if (!qRes.ok) {
        const code =
          isRecord(qRaw) && typeof qRaw.error_code === "string"
            ? qRaw.error_code
            : `HTTP_${qRes.status}`;
        const msg =
          isRecord(qRaw) && typeof qRaw.message === "string" ? qRaw.message : code;
        const outcome: CachedQuoteOutcome = {
          ok: false,
          peer: gate.peer,
          code,
          reason: msg,
        };
        quoteCache.set(sellerId, outcome);
        return outcome;
      }

      let parsed: QuoteResponse;
      try {
        parsed = parseQuoteResponse(qRaw);
      } catch (parseErr) {
        const outcome: CachedQuoteOutcome = {
          ok: false,
          peer: gate.peer,
          code: "INVALID_QUOTE_SCHEMA",
          reason: parseErr instanceof Error ? parseErr.message : String(parseErr),
        };
        quoteCache.set(sellerId, outcome);
        return outcome;
      }

      if (parsed.seller_id !== gate.peer.id) {
        const outcome: CachedQuoteOutcome = {
          ok: false,
          peer: gate.peer,
          code: "SELLER_ID_MISMATCH",
          reason: `Expected seller_id ${gate.peer.id}, got ${parsed.seller_id}`,
        };
        quoteCache.set(sellerId, outcome);
        return outcome;
      }

      const outcome: CachedQuoteOutcome = {
        ok: true,
        peer: gate.peer,
        quote: parsed,
        fetchedViaTool: viaTool,
      };
      quoteCache.set(sellerId, outcome);
      return outcome;
    } catch (err) {
      const reason =
        err instanceof Error
          ? err.name === "AbortError"
            ? `TIMEOUT_${timeoutMs}ms`
            : err.message
          : "NETWORK_ERROR";
      const outcome: CachedQuoteOutcome = {
        ok: false,
        peer: gate.peer,
        code: reason.startsWith("TIMEOUT_") ? "TIMEOUT" : "NETWORK_ERROR",
        reason,
      };
      quoteCache.set(sellerId, outcome);
      return outcome;
    }
  };

  let agentReply = "";
  let lastUsage = "usage=?";
  let lastModel = options.model;
  let realQuoteToolReads = 0;
  let shortagePlanCalled = false;
  const invalidToolCalls: string[] = [];
  const callLabels: string[] = [];
  let toolAuditReasonCode: ToolAuditReasonCode = "FALLBACK";
  let otariCallAttempted = false;
  let otariLoopSucceeded = false;
  let otariErrorMessage: string | undefined;

  if (options.otariEnabled) {
    otariCallAttempted = true;
    try {
      options.onProgress?.("Đang kiểm tra với Otari…", "Checking with Otari…");
      const langInstruction = options.lang === "en" ? "English" : "Vietnamese";
      // R01 strict data boundary: NEVER send shortage_kg, deadline, delivery_zone,
      // on_hand_kg, required_kg, cap_vnd_per_kg, rfq_id, or full RFQ to the model.
      const userPrompt =
        readyIds.length > 0
          ? `Material reference: ${options.rfq.material_code}. Expected unit: kg. Permitted supplier references: ${readyIds.join(", ")}. First call website_get_shortage_plan, then call fetch_seller_quote for each permitted supplier reference, and finish with one short sentence in ${langInstruction}.`
          : `Material reference: ${options.rfq.material_code}. Expected unit: kg. Permitted supplier references: none currently reachable. Call website_get_shortage_plan to verify the material reference, and finish with one short sentence in ${langInstruction}.`;
      const conv: ProxyChatMessage[] = [
        { role: "system", content: options.publishedInstructions },
        { role: "user", content: userPrompt },
      ];

      const coordTools: ProxyToolDef[] = [
        {
          type: "function",
          function: {
            name: "website_get_shortage_plan",
            description:
              "Read non-private material coordination metadata (material_code, expected_unit, reference_sellers).",
            parameters: {
              type: "object",
              additionalProperties: false,
              properties: {},
            },
          },
        },
      ];
      if (readyIds.length > 0) {
        coordTools.push({
          type: "function",
          function: {
            name: "fetch_seller_quote",
            description:
              "Execute a live read-only quote lookup for one permitted supplier and return only its offer reference, raw description, and raw unit.",
            parameters: {
              type: "object",
              additionalProperties: false,
              required: ["seller_id", "material_code"],
              properties: {
                seller_id: { type: "string", enum: readyIds },
                material_code: { type: "string" },
              },
            },
          },
        });
      }

      for (let step = 0; step < 3; step += 1) {
        const turn = await options.callLlm(options.sessionId, options.model, conv, coordTools, "auto");
        lastUsage = turn.usageText;
        lastModel = turn.respModel;
        if (turn.calls.length === 0) {
          agentReply = turn.content;
          break;
        }

        conv.push({
          role: "assistant",
          content: turn.content || null,
          tool_calls: turn.rawToolCalls,
        });

        for (const call of turn.calls) {
          let toolResult: Record<string, unknown>;
          if (call.name === "website_get_shortage_plan") {
            if (Object.keys(call.args).length > 0) {
              invalidToolCalls.push("website_get_shortage_plan(bad_args)");
              callLabels.push("website_get_shortage_plan[bad_args]");
              toolResult = { ok: false, error: "INVALID_ARGUMENTS" };
            } else {
              shortagePlanCalled = true;
              callLabels.push("website_get_shortage_plan");
              toolResult = {
                ok: true,
                material_code: options.rfq.material_code,
                expected_unit: "kg",
                reference_sellers: readyIds,
              };
            }
          } else if (call.name === "fetch_seller_quote") {
            if (!isValidFetchSellerArgs(call.args, options.rfq.material_code)) {
              invalidToolCalls.push("fetch_seller_quote(bad_args)");
              callLabels.push(`fetch_seller_quote[bad_args:${String(call.args.seller_id ?? "?")}]`);
              toolResult = { ok: false, error: "INVALID_ARGUMENTS" };
            } else {
              const sid = call.args.seller_id;
              const alreadyCached = quoteCache.has(sid);
              const qOut = await fetchLiveQuoteForPeer(sid, true);
              if (qOut.ok) {
                if (!alreadyCached) {
                  realQuoteToolReads += 1;
                }
                callLabels.push(alreadyCached ? `fetch_seller_quote(${sid}:cached)` : `fetch_seller_quote(${sid})`);
                // R01: return ONLY spec-allowed normalization fields to the model.
                toolResult = {
                  ok: true,
                  offer_id: qOut.quote.quote_id,
                  seller_id: qOut.quote.seller_id,
                  material_code: qOut.quote.material_code,
                  raw_description: qOut.quote.raw_description,
                  raw_unit: qOut.quote.raw_unit,
                };
              } else {
                callLabels.push(`fetch_seller_quote(${sid}:err)`);
                toolResult = {
                  ok: false,
                  seller_id: sid,
                  error: qOut.code,
                  reason: qOut.reason,
                };
              }
            }
          } else {
            invalidToolCalls.push(call.name);
            callLabels.push(`unknown(${call.name})`);
            toolResult = { ok: false, error: `Unknown tool: ${call.name}` };
          }

          conv.push({
            role: "tool",
            tool_call_id: call.id,
            name: call.name,
            content: JSON.stringify(toolResult),
          });
        }

        if (turn.content) {
          agentReply = turn.content;
        }
      }

      otariLoopSucceeded = true;
      if (realQuoteToolReads > 0) {
        toolAuditReasonCode = "FETCH_QUOTE_CALLED";
      } else if (shortagePlanCalled && invalidToolCalls.length === 0) {
        toolAuditReasonCode = "SHORTAGE_PLAN_ONLY";
      } else if (invalidToolCalls.length > 0) {
        toolAuditReasonCode = "INVALID_TOOL_CALL";
      } else {
        toolAuditReasonCode = "NO_TOOL_CALL";
      }

      options.onTrace?.("otari_tool_call", {
        status: realQuoteToolReads > 0 ? "ok" : toolAuditReasonCode.toLowerCase(),
        reason: `model=${lastModel}|${lastUsage}|reads=${realQuoteToolReads}|calls=${callLabels.join(",") || "none"}`,
      });
    } catch (err) {
      otariErrorMessage = err instanceof Error ? err.message : String(err);
      toolAuditReasonCode = "OTARI_ERROR";
      options.onTrace?.("otari_fallback", { reason: otariErrorMessage });
    }
  } else if (readyPeers.length === 0) {
    toolAuditReasonCode = "NO_TOOL_CALL";
    options.onTrace?.("otari_skipped", { reason: "NO_READY_PEERS" });
  } else {
    toolAuditReasonCode = "FALLBACK";
    options.onTrace?.("otari_fallback", { reason: "FALLBACK_MODE" });
  }

  // Fetch any permitted+ready peer not yet read via tool call (deduplicated via quoteCache).
  for (const gate of readyPeers) {
    if (!quoteCache.has(gate.peer.id)) {
      await fetchLiveQuoteForPeer(gate.peer.id, false);
    }
  }

  const quotes: FetchedQuoteRecord[] = [];
  for (const gate of options.peerGates) {
    const cached = quoteCache.get(gate.peer.id);
    if (!cached) continue;
    if (cached.ok) {
      quotes.push({
        peer: cached.peer,
        quote: cached.quote,
        fetchedViaTool: cached.fetchedViaTool,
      });
    } else {
      unavailableSellers.push({
        seller_id: cached.peer.id,
        code: cached.code,
        reason: cached.reason,
      });
    }
  }

  // Normalization step #2: ONLY offer_id, raw_description, raw_unit.
  const otariNormByOffer = new Map<string, OtariNormalization>();
  const duplicateOfferIds = new Set<string>();
  const unknownOfferIds: string[] = [];
  const normalizeIssues: string[] = [];
  const knownOfferIds = new Set(quotes.map((q) => q.quote.quote_id));

  if (options.otariEnabled && otariLoopSucceeded && !options.simulateMismatch && quotes.length > 0) {
    try {
      const minimalOffers = quotes.map(({ quote }) => ({
        offer_id: quote.quote_id,
        raw_description: quote.raw_description,
        raw_unit: quote.raw_unit,
      }));
      options.onProgress?.("Đang đối chiếu báo giá…", "Checking quotes…");
      const normSystemPrompt =
        options.lang === "en"
          ? "Call normalize_quote once per offer with its exact offer_id, normalized_name, normalized_unit ('kg'), and a short English reason. Do not add price or quantity fields."
          : "Call normalize_quote once per offer with its exact offer_id, normalized_name, normalized_unit ('kg'), and a short Vietnamese reason. Do not add price or quantity fields.";
      const tc2 = await options.callLlm(
        options.sessionId,
        options.model,
        [
          { role: "system", content: normSystemPrompt },
          { role: "user", content: `Normalize these offers: ${JSON.stringify(minimalOffers)}` },
        ],
        [
          {
            type: "function",
            function: {
              name: "normalize_quote",
              description: "Normalize raw product description and unit for a supplier quote reference.",
              parameters: {
                type: "object",
                additionalProperties: false,
                required: ["offer_id", "normalized_name", "normalized_unit", "reason"],
                properties: {
                  offer_id: { type: "string" },
                  normalized_name: { type: "string" },
                  normalized_unit: { type: "string" },
                  reason: { type: "string" },
                },
              },
            },
          },
        ],
        "auto",
      );

      const seenIds = new Set<string>();
      for (const c of tc2.calls) {
        if (c.name !== "normalize_quote") {
          normalizeIssues.push(`unknown_tool:${c.name}`);
          continue;
        }
        const oid = typeof c.args.offer_id === "string" ? c.args.offer_id.trim() : "";
        if (!oid) {
          normalizeIssues.push("missing_offer_id");
          continue;
        }
        if (!knownOfferIds.has(oid)) {
          unknownOfferIds.push(oid);
          normalizeIssues.push(`unknown_offer_id:${oid}`);
          continue;
        }
        if (seenIds.has(oid)) {
          duplicateOfferIds.add(oid);
          normalizeIssues.push(`duplicate_offer_id:${oid}`);
          continue;
        }
        seenIds.add(oid);

        const normName = typeof c.args.normalized_name === "string" ? c.args.normalized_name : "";
        const normUnit = typeof c.args.normalized_unit === "string" ? c.args.normalized_unit : "";
        const reason = typeof c.args.reason === "string" ? c.args.reason : "";
        const normObj: OtariNormalization = {
          offer_id: oid,
          normalized_name: normName,
          normalized_unit: normUnit,
          reason: reason || (options.lang === "en" ? "Normalized by Otari" : "Otari chuẩn hóa"),
        };
        if (typeof c.args.unit_price_vnd === "number" && Number.isFinite(c.args.unit_price_vnd)) {
          normObj.unit_price_vnd = c.args.unit_price_vnd;
        }
        if (typeof c.args.qty_kg === "number" && Number.isFinite(c.args.qty_kg)) {
          normObj.qty_kg = c.args.qty_kg;
        }
        otariNormByOffer.set(oid, normObj);
      }
      lastUsage = tc2.usageText;
      options.onTrace?.("otari_normalize", {
        status: normalizeIssues.length === 0 && otariNormByOffer.size === quotes.length ? "ok" : "partial",
        reason: `verified=${otariNormByOffer.size}/${quotes.length}|issues=${normalizeIssues.join(",") || "none"}|${tc2.usageText}`,
      });
    } catch (normErr) {
      const msg = normErr instanceof Error ? normErr.message : String(normErr);
      normalizeIssues.push(`normalize_error:${msg}`);
      options.onTrace?.("otari_fallback", { reason: `normalize_failed:${msg}` });
    }
  }

  // Per-offer verification (R02 & R08).
  const otariResults = new Map<string, OtariValidationResult>();
  let validationBlocked = false;
  let blockedReasonCode: "DATA_MISMATCH" | "FALLBACK_MISSING_FIELDS" | null = null;
  let verifiedCount = 0;

  if (unknownOfferIds.length > 0) {
    validationBlocked = true;
    blockedReasonCode = "DATA_MISMATCH";
  }

  for (const { quote } of quotes) {
    let check: OtariValidationResult;
    if (options.simulateMismatch) {
      const simulated: OtariNormalization = {
        offer_id: quote.quote_id,
        normalized_name: quote.raw_description,
        normalized_unit: "kg",
        unit_price_vnd: quote.unit_price_vnd + 9999,
        reason: "Simulated mismatch for AC10",
      };
      check = validateOtariNormalization(simulated, quote, false);
    } else if (duplicateOfferIds.has(quote.quote_id)) {
      check = {
        ok: false,
        mode: "OTARI",
        otari_verified: false,
        normalized_name: quote.raw_description,
        normalized_unit: quote.raw_unit,
        error_code: "DATA_MISMATCH",
        reason:
          options.lang === "en"
            ? `Duplicate normalize_quote result for ${quote.quote_id}.`
            : `Kết quả normalize_quote bị lặp cho mã ${quote.quote_id}.`,
      };
    } else {
      const norm = otariNormByOffer.get(quote.quote_id) ?? null;
      check = validateOtariNormalization(norm, quote, norm === null);
    }

    otariResults.set(quote.quote_id, check);
    if (!check.ok) {
      validationBlocked = true;
      if (check.error_code === "DATA_MISMATCH") {
        blockedReasonCode = "DATA_MISMATCH";
      } else if (blockedReasonCode === null && check.error_code === "FALLBACK_MISSING_FIELDS") {
        blockedReasonCode = "FALLBACK_MISSING_FIELDS";
      }
    } else if (check.otari_verified) {
      verifiedCount += 1;
    }
  }

  const allFetchedQuotesVerified = quotes.length > 0 && verifiedCount === quotes.length;
  const verificationStatus: RunVerificationStatus = validationBlocked
    ? "VALIDATION_BLOCKED"
    : allFetchedQuotesVerified && realQuoteToolReads > 0 && invalidToolCalls.length === 0 && normalizeIssues.length === 0
      ? "OTARI_VERIFIED"
      : verifiedCount > 0
        ? "PARTIAL_FALLBACK"
        : "FALLBACK";

  return {
    quotes,
    unavailableSellers,
    otariResults,
    verificationStatus,
    validationBlocked,
    blockedReasonCode,
    agentReply,
    toolAuditReasonCode,
    toolSummary: callLabels.join(",") || "none",
    lastModel,
    lastUsage,
    normalizeIssues: [...invalidToolCalls, ...normalizeIssues],
    otariCallAttempted,
    otariErrorMessage,
  };
}
