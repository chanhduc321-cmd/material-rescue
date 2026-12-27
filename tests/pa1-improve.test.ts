import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { createSellerServer } from "../src/seller/server.js";
import {
  buildDecisionExplanation,
  evaluateQuote,
  rankEvaluatedOffers,
} from "../src/buyer/rules.js";
import {
  toVietnamTimestamp,
  type BuyerRoleData,
  type QuoteResponse,
  type RfqPayload,
  type SellerRoleData,
  type SellerSessionSnapshot,
} from "../src/shared/contracts.js";

const SESSION_DATE = "2026-12-26";

const buyerData: BuyerRoleData = {
  required_kg: 100,
  on_hand_kg: 80,
  cap_vnd_per_kg: 55000,
  allow_moq_surplus: true,
  material_code: "NVL-FLOUR-A1",
  material_label: "Bột mì làm bánh mì · A1",
  zone: "HCMC-D7",
  grade: "A1",
  standard: "ISO-22000",
  deadline: "11:00",
};

const sellerCConfig: SellerRoleData = {
  seller_id: "C",
  material_code: "NVL-FLOUR-A1",
  zone: "HCMC-D7",
  grade: "A1",
  standard: "ISO-22000",
  ttl_seconds: 300,
  unit_price_vnd: 54000,
  moq_kg: 20,
  eta: "10:30",
  initial_available_kg: 60,
};

function makeRfq(rfqId: string): RfqPayload {
  return {
    rfq_id: rfqId,
    material_code: "NVL-FLOUR-A1",
    qty_kg: 20,
    delivery_deadline: toVietnamTimestamp(SESSION_DATE, "11:00"),
    delivery_zone: "HCMC-D7",
    required_qc: { grade: "A1", standard: "ISO-22000", coa_required: true },
  };
}

function makeQuote(overrides: Partial<QuoteResponse> = {}): QuoteResponse {
  const sellerId = overrides.seller_id ?? "C";
  const lotNo = overrides.lot_no ?? `LOT-${sellerId}-2026A`;
  return {
    quote_id: `Q-${sellerId}-1`,
    seller_id: sellerId,
    material_code: "NVL-FLOUR-A1",
    raw_description: `Raw flour ${sellerId}`,
    raw_unit: "kg",
    available_kg: 60,
    moq_kg: 20,
    unit_price_vnd: 54000,
    eta: toVietnamTimestamp(SESSION_DATE, "10:30"),
    zone: "HCMC-D7",
    grade: "A1",
    standard: "ISO-22000",
    lot_no: lotNo,
    coa: {
      cert_id: `COA-${sellerId}-001`,
      lot_no: lotNo,
      status: "VALID",
      expires_at: toVietnamTimestamp(SESSION_DATE, "23:59"),
    },
    ...overrides,
  };
}

test("F03: live stock drop blocks hold, PO stays immutable, offline returns 503, reset restores session", async () => {
  const { server, store } = createSellerServer(sellerCConfig, "127.0.0.1", 0);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Drop stock between quote and hold in f03-stock.
    const quote = (await (
      await fetch(`${baseUrl}/api/actions/quote?session=f03-stock`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(makeRfq("RFQ-f03-1")),
      })
    ).json()) as QuoteResponse;
    assert.equal(quote.available_kg, 60);
    assert.ok(quote.raw_description.includes("ISO-22000"));

    await fetch(`${baseUrl}/api/test/session-config?session=f03-stock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ available_kg: 10 }),
    });

    const holdRes = await fetch(`${baseUrl}/api/actions/hold?session=f03-stock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        quote_id: quote.quote_id,
        qty_kg: 20,
        requested_ttl_seconds: 300,
        idempotency_key: "h-f03-fail",
      }),
    });
    assert.equal(holdRes.status, 409);
    const holdErr = (await holdRes.json()) as { error_code: string };
    assert.equal(holdErr.error_code, "INSUFFICIENT_STOCK");

    // Separate session must remain untouched at 60 kg.
    assert.equal(store.getStatusSnapshot("f03-other").available_kg, 60);

    // 2. Offline mode returns 503 SELLER_OFFLINE.
    await fetch(`${baseUrl}/api/test/session-config?session=f03-stock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ offline_mode: true }),
    });
    const offRes = await fetch(`${baseUrl}/api/actions/quote?session=f03-stock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(makeRfq("RFQ-f03-off")),
    });
    assert.equal(offRes.status, 503);

    // 3. Reset restores session back to 60 kg and online.
    const resetSnap = (await (
      await fetch(`${baseUrl}/api/test/session-reset?session=f03-stock`, { method: "POST" })
    ).json()) as SellerSessionSnapshot;
    assert.equal(resetSnap.available_kg, 60);
    assert.equal(resetSnap.offline_mode, false);

    // 4. Existing confirmed PO is never altered by subsequent stock edits.
    const qPo = store.quote("f03-po", makeRfq("RFQ-po"));
    const hPo = store.hold("f03-po", {
      quote_id: qPo.quote_id,
      qty_kg: 20,
      requested_ttl_seconds: 300,
      idempotency_key: "h-po",
    });
    const cPo = store.confirm("f03-po", {
      hold_id: hPo.hold_id,
      hold_token: hPo.hold_token,
      idempotency_key: "c-po",
    });
    store.configureSession("f03-po", { available_kg: 99, unit_price_vnd: 56000 });
    const afterSnap = store.getStatusSnapshot("f03-po");
    assert.equal(afterSnap.available_kg, 99);
    assert.equal(afterSnap.holds[0]?.po_number, cPo.po_number);
    assert.equal(afterSnap.holds[0]?.unit_price_vnd, 54000);
    assert.equal(afterSnap.holds[0]?.state, "CONFIRMED");

    // 5. Seller HTML page includes F03 controls (EN default + VI option), valid inline JS, and no hold_token.
    const html = await (await fetch(`${baseUrl}/?session=f03-po`)).text();
    assert.equal(html.includes("Simulate disruption"), true);
    assert.equal(html.includes(hPo.hold_token), false);
    const htmlVi = await (await fetch(`${baseUrl}/?session=f03-po&lang=vi`)).text();
    assert.equal(htmlVi.includes("Mô phỏng biến cố"), true);
    const scriptMatch = /<script>([\s\S]*?)<\/script>/i.exec(html);
    assert.ok(scriptMatch && scriptMatch[1]);
    new vm.Script(scriptMatch[1]);
    assert.equal(scriptMatch[1].includes("function applyDisruption"), true);
    assert.equal(scriptMatch[1].includes("&quot;"), false);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("F05: grounded explanations after COA rollback with allowMoqSurplus true and false", () => {
  const quoteA = makeQuote({
    seller_id: "A",
    available_kg: 100,
    moq_kg: 20,
    unit_price_vnd: 48000,
    eta: toVietnamTimestamp(SESSION_DATE, "14:00"),
  });
  const quoteB = makeQuote({
    seller_id: "B",
    available_kg: 100,
    moq_kg: 50,
    unit_price_vnd: 50000,
    eta: toVietnamTimestamp(SESSION_DATE, "10:00"),
  });
  const quoteC = makeQuote({
    seller_id: "C",
    available_kg: 60,
    moq_kg: 20,
    unit_price_vnd: 54000,
    eta: toVietnamTimestamp(SESSION_DATE, "10:30"),
  });

  const rankedAllowed = rankEvaluatedOffers([
    evaluateQuote(quoteA, buyerData, SESSION_DATE),
    evaluateQuote(quoteB, buyerData, SESSION_DATE),
    evaluateQuote(quoteC, buyerData, SESSION_DATE),
  ]);
  const linesAllowed = buildDecisionExplanation(rankedAllowed, {
    allowMoqSurplus: true,
    rolledBackSellerId: "C",
    rollbackReason: "COA_INVALID_AT_CONFIRM",
  });
  assert.ok(linesAllowed.some((l) => l.includes("COA_INVALID_AT_CONFIRM")));
  assert.ok(linesAllowed.some((l) => l.includes("Seller B") && l.includes("1.420.000") && l.includes("Chưa giữ hàng")));

  const strictBuyer: BuyerRoleData = { ...buyerData, allow_moq_surplus: false };
  const rankedStrict = rankEvaluatedOffers([
    evaluateQuote(quoteA, strictBuyer, SESSION_DATE),
    evaluateQuote(quoteB, strictBuyer, SESSION_DATE),
    evaluateQuote(quoteC, strictBuyer, SESSION_DATE),
  ]);
  const linesStrict = buildDecisionExplanation(rankedStrict, {
    allowMoqSurplus: false,
    rolledBackSellerId: "C",
    rollbackReason: "COA_INVALID_AT_CONFIRM",
  });
  assert.ok(linesStrict.some((l) => l.includes("MOQ_CONFLICT") && l.includes("DEADLINE_EXCEEDED")));
  assert.ok(linesStrict.every((l) => !l.includes("Đề xuất lại Seller B")));
});
