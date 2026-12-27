import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createServer, type Server } from "node:http";
import { createSellerServer } from "../src/seller/server.js";
import { createBuyerServer } from "../src/buyer/server.js";
import { OtariProxy } from "../src/server/otari-proxy.js";
import {
  executeQuoteDiscovery,
  type CallLlmFn,
  type PeerDescriptor,
  type PeerGateState,
} from "../src/buyer/otari-agent.js";
import {
  buildMinimalRfq,
  evaluateQuote,
  validateHoldMatchesApproval,
  validateOtariNormalization,
} from "../src/buyer/rules.js";
import {
  formatConfirmedStockChange,
  isPolicyStale,
  loadSessionSummary,
  reconcileStatusOutcome,
  saveSessionSummary,
  type KeyValueStorage,
} from "../src/buyer/session-state.js";
import {
  parseConfirmResponse,
  parseHoldResponse,
  parseQuoteResponse,
  parseStatusResponse,
  type BuyerRoleData,
  type QuoteResponse,
  type SellerRoleData,
} from "../src/shared/contracts.js";

function loadRoleJson<T>(filename: string): T {
  return JSON.parse(readFileSync(resolve(process.cwd(), "dist", "data", filename), "utf8")) as T;
}

async function listenEphemeral(server: Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return addr.port;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((r) => server.close(() => r()));
}

function createMemoryStorage(): KeyValueStorage {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function makeQuote(overrides: Partial<QuoteResponse> = {}): QuoteResponse {
  return {
    quote_id: "Q-C-1",
    seller_id: "C",
    material_code: "NVL-FLOUR-A1",
    raw_description: "Bột mì làm bánh mì loại A1 chuẩn ISO-22000",
    raw_unit: "kg",
    available_kg: 60,
    moq_kg: 20,
    unit_price_vnd: 54000,
    eta: "2026-12-27T10:30:00+07:00",
    zone: "HCMC-D7",
    grade: "A1",
    standard: "ISO-22000",
    lot_no: "LOT-C-2026A",
    coa: {
      cert_id: "COA-C-001",
      lot_no: "LOT-C-2026A",
      status: "VALID",
      expires_at: "2026-12-27T23:59:00+07:00",
    },
    ...overrides,
  };
}

test("R01: fetch_seller_quote executes real HTTP read, deduplicates, and keeps private/RFQ fields out of LLM", async () => {
  const buyerData = loadRoleJson<BuyerRoleData>("buyer.json");
  const sellerAData = loadRoleJson<SellerRoleData>("seller-A.json");
  const sellerBData = loadRoleJson<SellerRoleData>("seller-B.json");
  const sellerCData = loadRoleJson<SellerRoleData>("seller-C.json");

  const sA = createSellerServer(sellerAData, "127.0.0.1", 0);
  const sB = createSellerServer(sellerBData, "127.0.0.1", 0);
  const sC = createSellerServer(sellerCData, "127.0.0.1", 0);
  const [pA, pB, pC] = await Promise.all([
    listenEphemeral(sA.server),
    listenEphemeral(sB.server),
    listenEphemeral(sC.server),
  ]);

  const peers: PeerDescriptor[] = [
    { id: "A", origin: `http://127.0.0.1:${pA}`, network: "seller_a_supply" },
    { id: "B", origin: `http://127.0.0.1:${pB}`, network: "seller_b_supply" },
    { id: "C", origin: `http://127.0.0.1:${pC}`, network: "seller_c_supply" },
  ];
  const peerGates: PeerGateState[] = peers.map((peer) => ({ peer, allowed: true, ready: true }));
  const rfq = buildMinimalRfq(buyerData, "2026-12-27", "RFQ-r01-secret-id")!;

  const quotePostCounts = new Map<string, number>();
  const countingFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/api/actions/quote")) {
      const origin = new URL(url).origin;
      quotePostCounts.set(origin, (quotePostCounts.get(origin) ?? 0) + 1);
    }
    return fetch(input, init);
  };

  const capturedMessages: string[] = [];
  let llmStep = 0;
  const mockLlm: CallLlmFn = async (_sid, _model, messages, tools) => {
    capturedMessages.push(JSON.stringify(messages));
    const isNormCall = tools.some((t) => t.function.name === "normalize_quote");
    if (isNormCall) {
      const userMsg = messages.find((m) => m.role === "user")?.content ?? "";
      const ids = Array.from(userMsg.matchAll(/"offer_id":"([^"]+)"/g)).map((m) => m[1]!);
      return {
        calls: ids.map((oid, idx) => ({
          id: `norm_${idx}`,
          name: "normalize_quote",
          args: {
            offer_id: oid,
            normalized_name: "Bread flour A1",
            normalized_unit: "kg",
            reason: "Matches bread flour A1",
          },
        })),
        rawToolCalls: [],
        content: "",
        usageText: "in=10,out=10",
        respModel: "mock-model",
      };
    }

    llmStep += 1;
    if (llmStep === 1) {
      // Request C twice intentionally to verify deduplication.
      return {
        calls: [
          { id: "c1", name: "fetch_seller_quote", args: { seller_id: "C", material_code: "NVL-FLOUR-A1" } },
          { id: "c2", name: "fetch_seller_quote", args: { seller_id: "C", material_code: "NVL-FLOUR-A1" } },
          { id: "c3", name: "fetch_seller_quote", args: { seller_id: "A", material_code: "NVL-FLOUR-A1" } },
          { id: "c4", name: "fetch_seller_quote", args: { seller_id: "B", material_code: "NVL-FLOUR-A1" } },
        ],
        rawToolCalls: [],
        content: "",
        usageText: "in=10,out=10",
        respModel: "mock-model",
      };
    }
    return {
      calls: [],
      rawToolCalls: [],
      content: "Done reading supplier quotes.",
      usageText: "in=10,out=5",
      respModel: "mock-model",
    };
  };

  try {
    const result = await executeQuoteDiscovery({
      sessionId: "r01-sess",
      rfq,
      peerGates,
      allowedOrigins: peers.map((p) => p.origin),
      publishedInstructions: "Coordinate supplier lookup.",
      otariEnabled: true,
      model: "alibaba/qwen3.8-flash",
      lang: "en",
      simulateMismatch: false,
      callLlm: mockLlm,
      fetchImpl: countingFetch,
    });

    assert.equal(result.verificationStatus, "OTARI_VERIFIED");
    assert.equal(result.toolAuditReasonCode, "FETCH_QUOTE_CALLED");
    assert.equal(result.quotes.length, 3);
    // Exactly 1 HTTP POST per Seller despite C being called twice and post-loop fallback check.
    for (const p of peers) {
      assert.equal(quotePostCounts.get(p.origin), 1, `Expected 1 fetch for Seller ${p.id}`);
    }

    // Strict R01 data boundary: none of these private/RFQ terms may reach the LLM.
    const allLlmText = capturedMessages.join(" ");
    for (const forbidden of [
      "cap_vnd_per_kg",
      "on_hand_kg",
      "required_kg",
      "shortage_kg",
      "delivery_deadline",
      "delivery_zone",
      "RFQ-r01-secret-id",
      "HCMC-D7",
      "11:00",
      "55000",
      "54000",
      "available_kg",
      "hold_token",
    ]) {
      assert.equal(allLlmText.includes(forbidden), false, `LLM prompt leaked forbidden data: ${forbidden}`);
    }

    // Also verify OtariProxy rejects newly added forbidden RFQ markers.
    const proxy = new OtariProxy({
      apiKey: "otk_test_fake",
      fetchImpl: async () => new Response("{}", { status: 200 }),
    });
    const pSrv = createServer((req, res) => void proxy.handleChatCompletions(req, res));
    const proxyPort = await listenEphemeral(pSrv);
    try {
      for (const marker of ["shortage_kg", "delivery_deadline", "delivery_zone", "rfq_id"]) {
        const res = await fetch(`http://127.0.0.1:${proxyPort}/api/llm/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: "alibaba/qwen3.8-flash",
            messages: [{ role: "user", content: `leak ${marker}` }],
          }),
        });
        assert.equal(res.status, 400, `Proxy must block ${marker}`);
      }
    } finally {
      await closeServer(pSrv);
    }
  } finally {
    await Promise.all([closeServer(sA.server), closeServer(sB.server), closeServer(sC.server)]);
  }
});

test("R02: shortage-plan-only, bad/unknown tools, duplicate/wrong/conflicting normalizations never report OTARI_VERIFIED", async () => {
  const buyerData = loadRoleJson<BuyerRoleData>("buyer.json");
  const sellerCData = loadRoleJson<SellerRoleData>("seller-C.json");
  const sC = createSellerServer(sellerCData, "127.0.0.1", 0);
  const pC = await listenEphemeral(sC.server);
  const peerC: PeerDescriptor = { id: "C", origin: `http://127.0.0.1:${pC}`, network: "seller_c_supply" };
  const rfq = buildMinimalRfq(buyerData, "2026-12-27", "RFQ-r02")!;

  try {
    // Case 1: Model calls ONLY website_get_shortage_plan and returns empty normalization.
    let step = 0;
    const planOnlyLlm: CallLlmFn = async (_sid, _m, _msgs, tools) => {
      if (tools.some((t) => t.function.name === "normalize_quote")) {
        return { calls: [], rawToolCalls: [], content: "", usageText: "in=1,out=1", respModel: "mock" };
      }
      step += 1;
      if (step === 1) {
        return {
          calls: [{ id: "p1", name: "website_get_shortage_plan", args: {} }],
          rawToolCalls: [],
          content: "",
          usageText: "in=1,out=1",
          respModel: "mock",
        };
      }
      return { calls: [], rawToolCalls: [], content: "Done.", usageText: "in=1,out=1", respModel: "mock" };
    };

    const resPlanOnly = await executeQuoteDiscovery({
      sessionId: "r02-plan-only",
      rfq,
      peerGates: [{ peer: peerC, allowed: true, ready: true }],
      allowedOrigins: [peerC.origin],
      publishedInstructions: "test",
      otariEnabled: true,
      model: "alibaba/qwen3.8-flash",
      lang: "en",
      simulateMismatch: false,
      callLlm: planOnlyLlm,
    });
    assert.equal(resPlanOnly.verificationStatus, "FALLBACK");
    assert.equal(resPlanOnly.toolAuditReasonCode, "SHORTAGE_PLAN_ONLY");
    assert.equal(resPlanOnly.validationBlocked, false);

    // Case 2: Wrong offer_id returned by normalize_quote -> VALIDATION_BLOCKED (DATA_MISMATCH).
    const wrongIdLlm: CallLlmFn = async (_sid, _m, _msgs, tools) => {
      if (tools.some((t) => t.function.name === "normalize_quote")) {
        return {
          calls: [
            {
              id: "n1",
              name: "normalize_quote",
              args: { offer_id: "FAKE-999", normalized_name: "Bread flour A1", normalized_unit: "kg", reason: "ok" },
            },
          ],
          rawToolCalls: [],
          content: "",
          usageText: "in=1,out=1",
          respModel: "mock",
        };
      }
      return { calls: [], rawToolCalls: [], content: "ok", usageText: "in=1,out=1", respModel: "mock" };
    };
    const resWrongId = await executeQuoteDiscovery({
      sessionId: "r02-wrong-id",
      rfq,
      peerGates: [{ peer: peerC, allowed: true, ready: true }],
      allowedOrigins: [peerC.origin],
      publishedInstructions: "test",
      otariEnabled: true,
      model: "alibaba/qwen3.8-flash",
      lang: "en",
      simulateMismatch: false,
      callLlm: wrongIdLlm,
    });
    assert.equal(resWrongId.verificationStatus, "VALIDATION_BLOCKED");
    assert.equal(resWrongId.blockedReasonCode, "DATA_MISMATCH");

    // Case 3: Duplicate normalize_quote for same offer_id -> VALIDATION_BLOCKED (DATA_MISMATCH).
    let capturedOfferId = "";
    const dupLlm: CallLlmFn = async (_sid, _m, msgs, tools) => {
      if (tools.some((t) => t.function.name === "normalize_quote")) {
        const userMsg = msgs.find((m) => m.role === "user")?.content ?? "";
        capturedOfferId = /"offer_id":"([^"]+)"/.exec(userMsg)?.[1] ?? "";
        return {
          calls: [
            { id: "d1", name: "normalize_quote", args: { offer_id: capturedOfferId, normalized_name: "Bread flour A1", normalized_unit: "kg", reason: "ok" } },
            { id: "d2", name: "normalize_quote", args: { offer_id: capturedOfferId, normalized_name: "Bread flour A1", normalized_unit: "kg", reason: "dup" } },
          ],
          rawToolCalls: [],
          content: "",
          usageText: "in=1,out=1",
          respModel: "mock",
        };
      }
      return { calls: [], rawToolCalls: [], content: "ok", usageText: "in=1,out=1", respModel: "mock" };
    };
    const resDup = await executeQuoteDiscovery({
      sessionId: "r02-dup-id",
      rfq,
      peerGates: [{ peer: peerC, allowed: true, ready: true }],
      allowedOrigins: [peerC.origin],
      publishedInstructions: "test",
      otariEnabled: true,
      model: "alibaba/qwen3.8-flash",
      lang: "en",
      simulateMismatch: false,
      callLlm: dupLlm,
    });
    assert.equal(resDup.verificationStatus, "VALIDATION_BLOCKED");
    assert.equal(resDup.blockedReasonCode, "DATA_MISMATCH");

    // Case 4: Conflicting grade in normalized_name -> DATA_MISMATCH.
    const q = makeQuote();
    const conflictName = validateOtariNormalization(
      { offer_id: q.quote_id, normalized_name: "Bread flour Grade B2", normalized_unit: "kg", reason: "wrong grade" },
      q,
      false,
    );
    assert.equal(conflictName.ok, false);
    assert.equal(conflictName.error_code, "DATA_MISMATCH");

    const wrongUnit = validateOtariNormalization(
      { offer_id: q.quote_id, normalized_name: "Bread flour A1", normalized_unit: "lb", reason: "wrong unit" },
      q,
      false,
    );
    assert.equal(wrongUnit.ok, false);
    assert.equal(wrongUnit.error_code, "DATA_MISMATCH");
  } finally {
    await closeServer(sC.server);
  }
});

test("R03: lost Hold response commits on Seller (60->40 kg), status recovers HOLD without leaking token and stays locked", async () => {
  const buyerData = loadRoleJson<BuyerRoleData>("buyer.json");
  const sellerCData = loadRoleJson<SellerRoleData>("seller-C.json");
  const sC = createSellerServer(sellerCData, "127.0.0.1", 0);
  const pC = await listenEphemeral(sC.server);
  const originC = `http://127.0.0.1:${pC}`;
  const sid = "r03-drop-hold";

  try {
    const rfq = buildMinimalRfq(buyerData, "2026-12-27", "RFQ-r03")!;
    const quote = parseQuoteResponse(
      await (await fetch(`${originC}/api/actions/quote?session=${sid}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(rfq),
      })).json(),
    );

    await fetch(`${originC}/api/test/session-config?session=${sid}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ drop_next_hold_response: true }),
    });

    const holdKey = "hold-r03-req-1";
    let dropped = false;
    try {
      await fetch(`${originC}/api/actions/hold?session=${sid}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          quote_id: quote.quote_id,
          qty_kg: 20,
          requested_ttl_seconds: 300,
          idempotency_key: holdKey,
        }),
      });
    } catch {
      dropped = true;
    }
    assert.equal(dropped, true);
    assert.equal(sC.store.getStatusSnapshot(sid).available_kg, 40);

    const statusText = await (
      await fetch(`${originC}/api/actions/status?session=${sid}&hold_request_id=${encodeURIComponent(holdKey)}`)
    ).text();
    assert.equal(statusText.includes("hold_token"), false);
    const st = parseStatusResponse(JSON.parse(statusText));
    assert.equal(st.state, "HOLD");
    assert.equal(st.available_kg, 40);

    const rec = reconcileStatusOutcome(
      {
        sellerId: "C",
        sellerOrigin: originC,
        action: "hold",
        holdRequestId: holdKey,
        requestId: holdKey,
        lockedQtyKg: 20,
        tokenLost: true,
        reason: "NETWORK_LOST",
      },
      st,
    );
    assert.equal(rec.nextPhase, "UNKNOWN");
    if (rec.nextPhase === "UNKNOWN") {
      assert.equal(rec.reasonCode, "HOLD_ACTIVE_TOKEN_LOST");
      assert.equal(rec.tokenLost, true);
      assert.equal(rec.availableKg, 40);
    }
  } finally {
    await closeServer(sC.server);
  }
});

test("R04: session persistence is token-free, locks confirmed PO across reload/tab, converts active hold to UNKNOWN, and flow toggles lang in-place", () => {
  const storage = createMemoryStorage();
  const origin = "http://127.0.0.1:3000";

  saveSessionSummary(storage, origin, {
    version: 1,
    sessionId: "r04-po",
    phase: "CONFIRMED",
    updatedAt: Date.now(),
    confirmedOrder: {
      sellerId: "C",
      sellerOrigin: "http://127.0.0.1:4003",
      holdId: "H-C-1",
      poNumber: "PO-C-0001",
      qtyKg: 20,
      unitPriceVnd: 54000,
      totalVnd: 1080000,
      lotNo: "LOT-C-2026A",
      certId: "COA-C-001",
      sellerAvailableKg: 40,
    },
    auditEntries: [
      {
        time: "08:01:00",
        seller_id: "C",
        action: "confirm",
        reason_code: "PO_CREATED",
        request_id: "c1",
        state: "CONFIRMED",
        stock_before_after: "40 → 40 kg",
      },
    ],
  });

  const restoredPo = loadSessionSummary(storage, origin, "r04-po");
  assert.ok(restoredPo);
  assert.equal(restoredPo.phase, "CONFIRMED");
  assert.equal(restoredPo.confirmedOrder?.poNumber, "PO-C-0001");
  assert.equal(restoredPo.auditEntries.length, 1);

  saveSessionSummary(storage, origin, {
    version: 1,
    sessionId: "r04-hold",
    phase: "ACTIVE_HOLD",
    updatedAt: Date.now(),
    unknownTx: {
      sellerId: "C",
      sellerOrigin: "http://127.0.0.1:4003",
      action: "hold",
      holdId: "H-C-2",
      requestId: "c2",
      lockedQtyKg: 20,
      tokenLost: true,
      reason: "RELOADED_WITHOUT_TOKEN",
    },
    auditEntries: [],
  });
  const restoredHold = loadSessionSummary(storage, origin, "r04-hold");
  assert.ok(restoredHold);
  assert.equal(restoredHold.phase, "UNKNOWN");
  assert.equal(restoredHold.unknownTx?.tokenLost, true);

  // Confirm flow.ts uses an in-place <button id="btn-toggle-lang"> and history.replaceState.
  const flowSrc = readFileSync(resolve(process.cwd(), "src", "buyer", "flow.ts"), "utf8");
  assert.equal(flowSrc.includes("btn-toggle-lang"), true);
  assert.equal(flowSrc.includes("history.replaceState"), true);
});

test("R05: unready or disallowed peers receive ZERO quote HTTP calls while ready peers still run", async () => {
  const buyerData = loadRoleJson<BuyerRoleData>("buyer.json");
  const sA = createSellerServer(loadRoleJson<SellerRoleData>("seller-A.json"), "127.0.0.1", 0);
  const sB = createSellerServer(loadRoleJson<SellerRoleData>("seller-B.json"), "127.0.0.1", 0);
  const sC = createSellerServer(loadRoleJson<SellerRoleData>("seller-C.json"), "127.0.0.1", 0);
  const [pA, pB, pC] = await Promise.all([
    listenEphemeral(sA.server),
    listenEphemeral(sB.server),
    listenEphemeral(sC.server),
  ]);

  const peers: PeerDescriptor[] = [
    { id: "A", origin: `http://127.0.0.1:${pA}`, network: "seller_a_supply" },
    { id: "B", origin: `http://127.0.0.1:${pB}`, network: "seller_b_supply" },
    { id: "C", origin: `http://127.0.0.1:${pC}`, network: "seller_c_supply" },
  ];
  const hitOrigins: string[] = [];
  const spyFetch: typeof fetch = async (input, init) => {
    hitOrigins.push(new URL(String(input)).origin);
    return fetch(input, init);
  };

  try {
    const rfq = buildMinimalRfq(buyerData, "2026-12-27", "RFQ-r05")!;
    const res = await executeQuoteDiscovery({
      sessionId: "r05-gate",
      rfq,
      peerGates: [
        { peer: peers[0]!, allowed: true, ready: true },
        { peer: peers[1]!, allowed: true, ready: true },
        { peer: peers[2]!, allowed: true, ready: false, reason: "Manifest 404" },
      ],
      allowedOrigins: peers.map((p) => p.origin),
      publishedInstructions: "test",
      otariEnabled: false,
      model: "alibaba/qwen3.8-flash",
      lang: "en",
      simulateMismatch: false,
      callLlm: async () => {
        throw new Error("Should not call LLM in fallback mode");
      },
      fetchImpl: spyFetch,
    });

    assert.equal(hitOrigins.includes(peers[2]!.origin), false);
    assert.equal(res.quotes.length, 2);
    assert.equal(res.unavailableSellers.length, 1);
    assert.equal(res.unavailableSellers[0]?.seller_id, "C");
    assert.equal(res.unavailableSellers[0]?.code, "GRAPH_UNAVAILABLE");

    // All declined -> ZERO calls anywhere.
    hitOrigins.length = 0;
    const resNone = await executeQuoteDiscovery({
      sessionId: "r05-all-blocked",
      rfq,
      peerGates: peers.map((peer) => ({ peer, allowed: false, ready: false, reason: "Denied" })),
      allowedOrigins: [],
      publishedInstructions: "test",
      otariEnabled: true,
      model: "alibaba/qwen3.8-flash",
      lang: "en",
      simulateMismatch: false,
      callLlm: async (_sid, _m, _msgs, tools) => {
        // Only local website_get_shortage_plan may be offered; fetch_seller_quote MUST NOT be exposed!
        assert.equal(tools.some((t) => t.function.name === "fetch_seller_quote"), false);
        return { calls: [], rawToolCalls: [], content: "No peers available.", usageText: "in=1,out=1", respModel: "mock" };
      },
      fetchImpl: spyFetch,
    });
    assert.equal(hitOrigins.length, 0);
    assert.equal(resNone.quotes.length, 0);
  } finally {
    await Promise.all([closeServer(sA.server), closeServer(sB.server), closeServer(sC.server)]);
  }
});

test("R06: Seller-confirmed stock (45 -> 25 kg) overrides stale quote stock (60 kg)", async () => {
  const buyerData = loadRoleJson<BuyerRoleData>("buyer.json");
  const sC = createSellerServer(loadRoleJson<SellerRoleData>("seller-C.json"), "127.0.0.1", 0);
  const pC = await listenEphemeral(sC.server);
  const originC = `http://127.0.0.1:${pC}`;
  const sid = "r06-stock";

  try {
    const rfq = buildMinimalRfq(buyerData, "2026-12-27", "RFQ-r06")!;
    const quote = parseQuoteResponse(
      await (await fetch(`${originC}/api/actions/quote?session=${sid}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(rfq),
      })).json(),
    );
    assert.equal(quote.available_kg, 60);

    // Simulator changes Seller C available stock from 60 to 45 before Hold.
    await fetch(`${originC}/api/test/session-config?session=${sid}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ available_kg: 45 }),
    });

    const hold = parseHoldResponse(
      await (await fetch(`${originC}/api/actions/hold?session=${sid}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          quote_id: quote.quote_id,
          qty_kg: 20,
          requested_ttl_seconds: 300,
          idempotency_key: "h-r06",
        }),
      })).json(),
    );
    assert.equal(hold.available_kg, 25);
    assert.equal(formatConfirmedStockChange("hold", hold.available_kg, hold.locked_qty_kg), "45 → 25 kg");

    const confirm = parseConfirmResponse(
      await (await fetch(`${originC}/api/actions/confirm?session=${sid}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hold_id: hold.hold_id,
          hold_token: hold.hold_token,
          idempotency_key: "c-r06",
        }),
      })).json(),
    );
    assert.equal(confirm.available_kg, 25);
    assert.equal(formatConfirmedStockChange("confirm", confirm.available_kg, hold.locked_qty_kg), "25 → 25 kg");
    assert.equal(formatConfirmedStockChange("hold", undefined, 20), "unknown");
  } finally {
    await closeServer(sC.server);
  }
});

test("R07: changing stock to 100 kg or toggling allow_moq_surplus invalidates old quotes", () => {
  const buyerData = loadRoleJson<BuyerRoleData>("buyer.json");
  const snapshot = {
    on_hand_kg: buyerData.on_hand_kg,
    required_kg: buyerData.required_kg,
    allow_moq_surplus: buyerData.allow_moq_surplus,
  };
  assert.equal(isPolicyStale(snapshot, buyerData), null);
  assert.equal(isPolicyStale(snapshot, { ...buyerData, on_hand_kg: 100 }), "ENOUGH_STOCK");
  assert.equal(isPolicyStale(snapshot, { ...buyerData, allow_moq_surplus: false }), "POLICY_CHANGED");

  // Re-evaluating Seller B quote when allow_moq_surplus turns false rejects it with MOQ_CONFLICT.
  const quoteB = makeQuote({
    quote_id: "Q-B-1",
    seller_id: "B",
    moq_kg: 50,
    unit_price_vnd: 50000,
    eta: "2026-12-27T10:00:00+07:00",
  });
  const evalB = evaluateQuote(quoteB, { ...buyerData, allow_moq_surplus: false }, "2026-12-27");
  assert.equal(evalB.decision, "REJECTED");
  assert.equal(evalB.reason_code, "MOQ_CONFLICT");
});

test("R08: fallback raw_unit='lb' returns FALLBACK_MISSING_FIELDS and tampered Hold total_vnd=1 is blocked", () => {
  const badUnitQuote = makeQuote({ raw_unit: "lb" });
  const fbCheck = validateOtariNormalization(null, badUnitQuote, true);
  assert.equal(fbCheck.ok, false);
  assert.equal(fbCheck.error_code, "FALLBACK_MISSING_FIELDS");

  const expected = {
    sellerId: "C",
    quoteId: "Q-C-1",
    orderQtyKg: 20,
    unitPriceVnd: 54000,
    totalVnd: 1080000,
    eta: "2026-12-27T10:30:00+07:00",
    lotNo: "LOT-C-2026A",
    certId: "COA-C-001",
  };

  const validHold = {
    seller_id: "C",
    quote_id: "Q-C-1",
    state: "HOLD",
    locked_qty_kg: 20,
    unit_price_vnd: 54000,
    total_vnd: 1080000,
    eta: "2026-12-27T10:30:00+07:00",
    lot_no: "LOT-C-2026A",
    issued_at: "2026-12-27T08:00:00+07:00",
    expires_at: "2026-12-27T08:05:00+07:00",
    coa: {
      cert_id: "COA-C-001",
      lot_no: "LOT-C-2026A",
      status: "VALID",
      expires_at: "2026-12-27T23:59:00+07:00",
    },
  };
  assert.equal(validateHoldMatchesApproval(validHold, expected).ok, true);

  const tamperedTotal = validateHoldMatchesApproval({ ...validHold, total_vnd: 1 }, expected);
  assert.equal(tamperedTotal.ok, false);
  if (!tamperedTotal.ok) {
    assert.equal(tamperedTotal.code, "HOLD_VALIDATION_MISMATCH");
    assert.ok(tamperedTotal.reasons.some((r) => r.includes("total_vnd")));
  }

  const tamperedLot = validateHoldMatchesApproval({ ...validHold, lot_no: "LOT-WRONG" }, expected);
  assert.equal(tamperedLot.ok, false);

  const tamperedSeller = validateHoldMatchesApproval({ ...validHold, seller_id: "B" }, expected);
  assert.equal(tamperedSeller.ok, false);

  const tamperedState = validateHoldMatchesApproval({ ...validHold, state: "CONFIRMED" }, expected);
  assert.equal(tamperedState.ok, false);
});

test("R09: lost Release response restores Seller (40->60 kg), reconciles ROLLED_BACK; HOLD & NOT_FOUND stay UNKNOWN", async () => {
  const buyerData = loadRoleJson<BuyerRoleData>("buyer.json");
  const sC = createSellerServer(loadRoleJson<SellerRoleData>("seller-C.json"), "127.0.0.1", 0);
  const pC = await listenEphemeral(sC.server);
  const originC = `http://127.0.0.1:${pC}`;
  const sid = "r09-drop-release";

  try {
    const rfq = buildMinimalRfq(buyerData, "2026-12-27", "RFQ-r09")!;
    const quote = parseQuoteResponse(
      await (await fetch(`${originC}/api/actions/quote?session=${sid}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(rfq),
      })).json(),
    );
    const hold = parseHoldResponse(
      await (await fetch(`${originC}/api/actions/hold?session=${sid}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          quote_id: quote.quote_id,
          qty_kg: 20,
          requested_ttl_seconds: 300,
          idempotency_key: "h-r09",
        }),
      })).json(),
    );
    assert.equal(sC.store.getStatusSnapshot(sid).available_kg, 40);

    await fetch(`${originC}/api/test/session-config?session=${sid}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ drop_next_release_response: true }),
    });

    let dropped = false;
    try {
      await fetch(`${originC}/api/actions/release?session=${sid}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hold_id: hold.hold_id,
          hold_token: hold.hold_token,
          idempotency_key: "rel-r09",
        }),
      });
    } catch {
      dropped = true;
    }
    assert.equal(dropped, true);
    assert.equal(sC.store.getStatusSnapshot(sid).available_kg, 60);

    const st = parseStatusResponse(
      await (await fetch(`${originC}/api/actions/status?session=${sid}&hold_id=${encodeURIComponent(hold.hold_id)}`)).json(),
    );
    const relOutcome = reconcileStatusOutcome(
      {
        sellerId: "C",
        sellerOrigin: originC,
        action: "release",
        holdId: hold.hold_id,
        requestId: "rel-r09",
        lockedQtyKg: 20,
        tokenLost: false,
        reason: "NETWORK_LOST",
      },
      st,
    );
    assert.equal(relOutcome.nextPhase, "ROLLED_BACK");
    assert.equal(relOutcome.availableKg, 60);

    // Confirm still HOLD -> stay UNKNOWN.
    const stillHold = reconcileStatusOutcome(
      {
        sellerId: "C",
        sellerOrigin: originC,
        action: "confirm",
        holdId: "H-C-99",
        requestId: "c-99",
        lockedQtyKg: 20,
        tokenLost: false,
        reason: "NETWORK_LOST",
      },
      { state: "HOLD", hold_id: "H-C-99", slot_restored: false, available_kg: 40 },
    );
    assert.equal(stillHold.nextPhase, "UNKNOWN");
    if (stillHold.nextPhase === "UNKNOWN") {
      assert.equal(stillHold.reasonCode, "HOLD_STILL_ACTIVE");
    }

    // Lost process / NOT_FOUND -> stay UNKNOWN.
    const notFound = reconcileStatusOutcome(
      {
        sellerId: "C",
        sellerOrigin: originC,
        action: "confirm",
        holdId: "H-C-99",
        requestId: "c-99",
        lockedQtyKg: 20,
        tokenLost: false,
        reason: "NETWORK_LOST",
      },
      { state: "NOT_FOUND", slot_restored: false, available_kg: 60 },
    );
    assert.equal(notFound.nextPhase, "UNKNOWN");
    if (notFound.nextPhase === "UNKNOWN") {
      assert.equal(notFound.reasonCode, "RECORD_NOT_FOUND_OR_PROCESS_LOST");
    }
  } finally {
    await closeServer(sC.server);
  }
});

test("Deploy readiness: PUBLIC_ORIGIN publishes clean HTTPS URLs in Buyer and Seller manifests", async () => {
  const buyerData = loadRoleJson<BuyerRoleData>("buyer.json");
  const sellerCData = loadRoleJson<SellerRoleData>("seller-C.json");

  const sC = createSellerServer(
    sellerCData,
    "127.0.0.1",
    0,
    undefined,
    "https://seller-c.example.test///",
  );
  const buyerSrv = createBuyerServer(buyerData, {
    host: "127.0.0.1",
    port: 0,
    publicOrigin: "https://buyer.example.test/",
    sellerAOrigin: "https://seller-a.example.test/",
    sellerBOrigin: "https://seller-b.example.test/",
    sellerCOrigin: "https://seller-c.example.test/",
    otariProxy: new OtariProxy({ apiKey: "otk_test_fake" }),
  });

  const [pC, pBuyer] = await Promise.all([
    listenEphemeral(sC.server),
    listenEphemeral(buyerSrv.server),
  ]);

  try {
    const sellerManifest = (await (
      await fetch(`http://127.0.0.1:${pC}/agent-manifest.json`)
    ).json()) as { agent_facts?: { origin?: string } };
    assert.equal(sellerManifest.agent_facts?.origin, "https://seller-c.example.test");

    const buyerManifest = (await (
      await fetch(`http://127.0.0.1:${pBuyer}/agent-manifest.json`)
    ).json()) as { llm_router: { base_url: string; publisher_funded?: boolean }; allowed_peers: string[] };
    assert.equal(buyerManifest.llm_router.base_url, "https://buyer.example.test/api/llm/v1");
    assert.equal(buyerManifest.llm_router.publisher_funded, true);
    assert.deepEqual(buyerManifest.allowed_peers, [
      "https://seller-a.example.test",
      "https://seller-b.example.test",
      "https://seller-c.example.test",
    ]);
  } finally {
    await Promise.all([closeServer(sC.server), closeServer(buyerSrv.server)]);
  }
});
