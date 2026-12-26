import test from "node:test";
import assert from "node:assert/strict";
import {
  buildMinimalRfq,
  computeShortageKg,
  evaluateQuote,
  rankEvaluatedOffers,
  validateOtariNormalization,
} from "../src/buyer/rules.js";
import {
  RFQ_ALLOWLIST_KEYS,
  toVietnamTimestamp,
  type BuyerRoleData,
  type QuoteResponse,
} from "../src/shared/contracts.js";

const SESSION_DATE = "2026-12-26";

const baseBuyer: BuyerRoleData = {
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

function makeQuote(overrides: Partial<QuoteResponse> = {}): QuoteResponse {
  const sellerId = overrides.seller_id ?? "C";
  const lotNo = overrides.lot_no ?? `LOT-${sellerId}-2026A`;
  return {
    quote_id: `Q-${sellerId}-1`,
    seller_id: sellerId,
    material_code: "NVL-FLOUR-A1",
    raw_description: `Bột mì A1 ${sellerId}`,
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

test("AC03: shortage 20 then 0, RFQ allowlist has strictly 6 fields", () => {
  assert.equal(computeShortageKg(100, 80), 20);
  const rfq = buildMinimalRfq(baseBuyer, SESSION_DATE, "RFQ-1");
  assert.ok(rfq);
  assert.deepEqual(Object.keys(rfq).sort(), [...RFQ_ALLOWLIST_KEYS].sort());
  assert.equal(rfq.qty_kg, 20);
  assert.equal(rfq.delivery_deadline, "2026-12-26T11:00:00+07:00");
  assert.equal("on_hand_kg" in rfq, false);
  assert.equal("required_kg" in rfq, false);
  assert.equal("cap_vnd_per_kg" in rfq, false);
  assert.equal("allow_moq_surplus" in rfq, false);

  assert.equal(computeShortageKg(100, 100), 0);
  const noRfq = buildMinimalRfq({ ...baseBuyer, on_hand_kg: 100 }, SESSION_DATE, "RFQ-2");
  assert.equal(noRfq, null);
});

test("AC04: A/B/C ranking with allow_moq_surplus true and false", () => {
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
    evaluateQuote(quoteA, baseBuyer, SESSION_DATE),
    evaluateQuote(quoteB, baseBuyer, SESSION_DATE),
    evaluateQuote(quoteC, baseBuyer, SESSION_DATE),
  ]);

  assert.equal(rankedAllowed[0]?.quote.seller_id, "C");
  assert.equal(rankedAllowed[0]?.decision, "RECOMMENDED");
  assert.equal(rankedAllowed[0]?.order_qty_kg, 20);
  assert.equal(rankedAllowed[0]?.total_vnd, 1080000);
  assert.equal(rankedAllowed[0]?.early_minutes, 30);

  assert.equal(rankedAllowed[1]?.quote.seller_id, "B");
  assert.equal(rankedAllowed[1]?.decision, "REQUIRES_APPROVAL");
  assert.equal(rankedAllowed[1]?.order_qty_kg, 50);
  assert.equal(rankedAllowed[1]?.surplus_kg, 30);
  assert.equal(rankedAllowed[1]?.total_vnd, 2500000);
  assert.equal(rankedAllowed[1]?.delta_vnd_vs_top, 1420000);

  assert.equal(rankedAllowed[2]?.quote.seller_id, "A");
  assert.equal(rankedAllowed[2]?.decision, "REJECTED");
  assert.equal(rankedAllowed[2]?.reason_code, "DEADLINE_EXCEEDED");

  const strictBuyer: BuyerRoleData = { ...baseBuyer, allow_moq_surplus: false };
  const evalBStrict = evaluateQuote(quoteB, strictBuyer, SESSION_DATE);
  assert.equal(evalBStrict.decision, "REJECTED");
  assert.equal(evalBStrict.reason_code, "MOQ_CONFLICT");
});

test("AC05: boundary checks for ETA 11:00, cap 55000/55001, COA, and grade", () => {
  const exactDeadline = evaluateQuote(
    makeQuote({ eta: toVietnamTimestamp(SESSION_DATE, "11:00") }),
    baseBuyer,
    SESSION_DATE,
  );
  assert.equal(exactDeadline.decision, "REJECTED");
  assert.equal(exactDeadline.reason_code, "DEADLINE_EXCEEDED");

  const atCap = evaluateQuote(makeQuote({ unit_price_vnd: 55000 }), baseBuyer, SESSION_DATE);
  assert.equal(atCap.decision, "RECOMMENDED");

  const overCap = evaluateQuote(makeQuote({ unit_price_vnd: 55001 }), baseBuyer, SESSION_DATE);
  assert.equal(overCap.decision, "REJECTED");
  assert.equal(overCap.reason_code, "PRICE_CAP_EXCEEDED");

  const expiredCoa = evaluateQuote(
    makeQuote({
      coa: {
        cert_id: "COA-C-001",
        lot_no: "LOT-C-2026A",
        status: "VALID",
        expires_at: toVietnamTimestamp(SESSION_DATE, "10:00"),
      },
    }),
    baseBuyer,
    SESSION_DATE,
  );
  assert.equal(expiredCoa.decision, "REJECTED");
  assert.equal(expiredCoa.reason_code, "COA_INVALID");

  const wrongGrade = evaluateQuote(makeQuote({ grade: "A2" }), baseBuyer, SESSION_DATE);
  assert.equal(wrongGrade.decision, "REJECTED");
  assert.equal(wrongGrade.reason_code, "GRADE_MISMATCH");
});

test("AC10 (unit): fallback marks otari_verified=false, conflicting data returns DATA_MISMATCH", () => {
  const quoteC = makeQuote({ seller_id: "C", unit_price_vnd: 54000 });
  const fallback = validateOtariNormalization(null, quoteC, true);
  assert.equal(fallback.ok, true);
  assert.equal(fallback.mode, "FALLBACK");
  assert.equal(fallback.otari_verified, false);

  const mismatch = validateOtariNormalization(
    {
      offer_id: quoteC.quote_id,
      normalized_name: "Bột mì A1",
      normalized_unit: "kg",
      unit_price_vnd: 50000,
      reason: "Mismatched price",
    },
    quoteC,
    false,
  );
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error_code, "DATA_MISMATCH");
});
