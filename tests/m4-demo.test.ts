import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createSellerServer } from "../src/seller/server.js";

interface KernelModule {
  AgentNetwork: new (config: unknown, name: string) => unknown;
  validateNetwork: (network: unknown) => {
    errors: string[];
    warnings: string[];
    externals: string[];
    mcps: string[];
  };
}

async function loadKernel(): Promise<KernelModule> {
  const kernelPath = pathToFileURL(resolve(process.cwd(), "vendor", "agentic-runtime", "kernel.js")).href;
  return (await import(kernelPath)) as KernelModule;
}
import { createBuyerServer } from "../src/buyer/server.js";
import {
  buildMinimalRfq,
  computePitchBMetrics,
  createSafeAuditEntry,
  evaluateQuote,
  rankEvaluatedOffers,
} from "../src/buyer/rules.js";
import {
  parseConfirmResponse,
  parseHoldResponse,
  parseQuoteResponse,
  parseReleaseResponse,
  type AgentManifest,
  type BuyerRoleData,
  type NeuroSanNetworkGraph,
  type SellerRoleData,
} from "../src/shared/contracts.js";

function loadRoleJson<T>(filename: string): T {
  const fullPath = resolve(process.cwd(), "dist", "data", filename);
  return JSON.parse(readFileSync(fullPath, "utf8")) as T;
}

async function listenEphemeral(server: ReturnType<typeof createSellerServer>["server"]): Promise<number> {
  await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", () => resolvePromise()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return addr.port;
}

async function closeServer(server: ReturnType<typeof createSellerServer>["server"]): Promise<void> {
  await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
}

test("M4.3 & M4.4: Pitch B illustrative rounding and safe audit entry allowlist", () => {
  const metricsC = computePitchBMetrics(20, 1080000, 1420000);
  assert.equal(metricsC.estimated_loaves, 250);
  assert.equal(metricsC.usd_approx, 42);
  assert.equal(metricsC.delta_usd_approx, 55);

  const metricsB = computePitchBMetrics(20, 2500000, 1420000);
  assert.equal(metricsB.usd_approx, 96);

  const dirty = {
    time: "08:01:00",
    seller_id: "C",
    action: "hold",
    reason_code: "USER_APPROVED",
    request_id: "hold-1",
    state: "HOLD",
    stock_before_after: "60 -> 40 kg",
    hold_token: "SUPER-SECRET-TOKEN",
  };
  const safe = createSafeAuditEntry(dirty);
  assert.equal("hold_token" in safe, false);
  assert.equal(JSON.stringify(safe).includes("SUPER-SECRET-TOKEN"), false);
});

test("M4.1, M4.6 & M4.7: Full 4-origin demo (A/B/C + Buyer), Turn 1 PO and Turn 2 pre-set COA rollback", async () => {
  const { AgentNetwork, validateNetwork } = await loadKernel();
  const buyerData = loadRoleJson<BuyerRoleData>("buyer.json");
  const sellerAData = loadRoleJson<SellerRoleData>("seller-A.json");
  const sellerBData = loadRoleJson<SellerRoleData>("seller-B.json");
  const sellerCData = loadRoleJson<SellerRoleData>("seller-C.json");

  const sA = createSellerServer(sellerAData, "127.0.0.1", 0);
  const sB = createSellerServer(sellerBData, "127.0.0.1", 0);
  const sC = createSellerServer(sellerCData, "127.0.0.1", 0);

  const pA = await listenEphemeral(sA.server);
  const pB = await listenEphemeral(sB.server);
  const pC = await listenEphemeral(sC.server);

  const origins = {
    A: `http://127.0.0.1:${pA}`,
    B: `http://127.0.0.1:${pB}`,
    C: `http://127.0.0.1:${pC}`,
  };

  const buyerSrv = createBuyerServer(buyerData, {
    host: "127.0.0.1",
    port: 0,
    sellerAOrigin: origins.A,
    sellerBOrigin: origins.B,
    sellerCOrigin: origins.C,
  });
  const pBuyer = await listenEphemeral(buyerSrv.server);
  const buyerOrigin = `http://127.0.0.1:${pBuyer}`;

  try {
    // M4.1: Validate manifests & Neuro SAN graphs across all 4 origins.
    const buyerManifest = (await (await fetch(`${buyerOrigin}/agent-manifest.json`)).json()) as AgentManifest;
    assert.deepEqual(buyerManifest.allowed_peers, [origins.A, origins.B, origins.C]);
    const buyerGraph = (await (await fetch(`${buyerOrigin}/buyer_rescue.network.json`)).json()) as NeuroSanNetworkGraph;
    const buyerVal = validateNetwork(new AgentNetwork(buyerGraph, "buyer_rescue"));
    assert.deepEqual(buyerVal.errors, []);
    assert.equal(buyerVal.externals.length, 3);

    for (const [id, origin] of Object.entries(origins) as Array<["A" | "B" | "C", string]>) {
      const mRes = await fetch(`${origin}/agent-manifest.json`);
      assert.equal(mRes.status, 200);
      const m = (await mRes.json()) as AgentManifest;
      const net = m.networks[0];
      assert.ok(net);
      const g = (await (await fetch(new URL(net.hocon, `${origin}/`).href)).json()) as NeuroSanNetworkGraph;
      const gVal = validateNetwork(new AgentNetwork(g, net.name));
      assert.deepEqual(gVal.errors, []);
      assert.equal((await fetch(`${origin}/fixtures.json`)).status, 404);
      assert.equal((await fetch(`${origin}/action-bridge.html`)).status, 200);
      assert.equal((await fetch(`${origin}/?session=check-${id}`)).status, 200);
    }

    const sessionDate = "2026-12-26";

    // M4.6: Demo Turn 1 (demo-1-e2e) — C wins, holds 20 kg (60->40), confirms 1 PO; B untouched (100 kg).
    const rfq1 = buildMinimalRfq(buyerData, sessionDate, "RFQ-demo-1");
    assert.ok(rfq1);
    const quotes1 = await Promise.all(
      (["A", "B", "C"] as const).map(async (id) => {
        const res = await fetch(`${origins[id]}/api/actions/quote?session=demo-1-e2e`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(rfq1),
        });
        assert.equal(res.status, 200);
        return parseQuoteResponse(await res.json());
      }),
    );
    const ranked1 = rankEvaluatedOffers(quotes1.map((q) => evaluateQuote(q, buyerData, sessionDate)));
    assert.equal(ranked1[0]?.quote.seller_id, "C");
    assert.equal(ranked1[1]?.quote.seller_id, "B");
    assert.equal(ranked1[1]?.delta_vnd_vs_top, 1420000);
    assert.equal(ranked1[2]?.quote.seller_id, "A");
    assert.equal(ranked1[2]?.reason_code, "DEADLINE_EXCEEDED");

    const quoteC1 = ranked1[0]!.quote;
    const holdC1 = parseHoldResponse(
      await (
        await fetch(`${origins.C}/api/actions/hold?session=demo-1-e2e`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            quote_id: quoteC1.quote_id,
            qty_kg: 20,
            requested_ttl_seconds: 300,
            idempotency_key: "h-demo-1",
          }),
        })
      ).json(),
    );
    assert.equal(sC.store.getStatusSnapshot("demo-1-e2e").available_kg, 40);

    const confirmC1 = parseConfirmResponse(
      await (
        await fetch(`${origins.C}/api/actions/confirm?session=demo-1-e2e`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            hold_id: holdC1.hold_id,
            hold_token: holdC1.hold_token,
            idempotency_key: "c-demo-1",
          }),
        })
      ).json(),
    );
    assert.equal(confirmC1.state, "CONFIRMED");
    assert.ok(confirmC1.po_number);
    assert.equal(sC.store.getStatusSnapshot("demo-1-e2e").available_kg, 40);
    assert.equal(sB.store.getStatusSnapshot("demo-1-e2e").available_kg, 100);
    assert.equal(sB.store.getStatusSnapshot("demo-1-e2e").holds.length, 0);

    // Seller HTML page must NEVER expose hold_token.
    const cHtml1 = await (await fetch(`${origins.C}/?session=demo-1-e2e`)).text();
    assert.equal(cHtml1.includes(holdC1.hold_token), false);
    assert.equal(cHtml1.includes(confirmC1.po_number!), true);

    // M4.7: Demo Turn 2 (demo-2-e2e) — pre-configured COA failure at C off-camera.
    assert.equal(sC.store.getStatusSnapshot("demo-2-e2e").coa_fail_on_confirm, true);
    const rfq2 = buildMinimalRfq(buyerData, sessionDate, "RFQ-demo-2");
    assert.ok(rfq2);
    const quoteC2 = parseQuoteResponse(
      await (
        await fetch(`${origins.C}/api/actions/quote?session=demo-2-e2e`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(rfq2),
        })
      ).json(),
    );
    const holdC2 = parseHoldResponse(
      await (
        await fetch(`${origins.C}/api/actions/hold?session=demo-2-e2e`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            quote_id: quoteC2.quote_id,
            qty_kg: 20,
            requested_ttl_seconds: 300,
            idempotency_key: "h-demo-2",
          }),
        })
      ).json(),
    );
    assert.equal(sC.store.getStatusSnapshot("demo-2-e2e").available_kg, 40);

    const confirmC2 = parseConfirmResponse(
      await (
        await fetch(`${origins.C}/api/actions/confirm?session=demo-2-e2e`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            hold_id: holdC2.hold_id,
            hold_token: holdC2.hold_token,
            idempotency_key: "c-demo-2",
          }),
        })
      ).json(),
    );
    assert.equal(confirmC2.state, "ROLLED_BACK");
    assert.equal(confirmC2.po_number, undefined);
    assert.equal(confirmC2.slot_restored, true);
    assert.equal(sC.store.getStatusSnapshot("demo-2-e2e").available_kg, 60);

    // Repeated release must NOT increase stock above 60 kg.
    const relRepeat = parseReleaseResponse(
      await (
        await fetch(`${origins.C}/api/actions/release?session=demo-2-e2e`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            hold_id: holdC2.hold_id,
            hold_token: holdC2.hold_token,
            idempotency_key: "r-demo-2-repeat",
          }),
        })
      ).json(),
    );
    assert.equal(relRepeat.state, "ROLLED_BACK");
    assert.equal(sC.store.getStatusSnapshot("demo-2-e2e").available_kg, 60);
    assert.equal(sB.store.getStatusSnapshot("demo-2-e2e").available_kg, 100);
    assert.equal(sB.store.getStatusSnapshot("demo-2-e2e").holds.length, 0);
  } finally {
    await Promise.all([
      closeServer(buyerSrv.server),
      closeServer(sA.server),
      closeServer(sB.server),
      closeServer(sC.server),
    ]);
  }
});
