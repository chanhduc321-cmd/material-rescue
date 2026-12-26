import test from "node:test";
import assert from "node:assert/strict";
import { SellerError, SellerStore } from "../src/seller/store.js";
import { createSellerServer } from "../src/seller/server.js";
import {
  toVietnamTimestamp,
  type RfqPayload,
  type SellerRoleData,
  type StatusResponse,
} from "../src/shared/contracts.js";

const SESSION_DATE = "2026-12-26";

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
    required_qc: {
      grade: "A1",
      standard: "ISO-22000",
      coa_required: true,
    },
  };
}

test("M1.7 & M1.10 & M3.1: strict RFQ allowlist, session isolation, stock 60->40", () => {
  const store = new SellerStore(sellerCConfig, "http://127.0.0.1:4003");

  // Extra Buyer private field must be rejected.
  assert.throws(
    () => store.quote("sess-bad", { ...makeRfq("RFQ-BAD"), cap_vnd_per_kg: 55000 }),
    (err: unknown) => err instanceof SellerError && err.code === "INVALID_RFQ",
  );

  const q1 = store.quote("sess-1", makeRfq("RFQ-1"));
  assert.equal(q1.unit_price_vnd, 54000);
  assert.equal(q1.eta, "2026-12-26T10:30:00+07:00");
  assert.equal(q1.available_kg, 60);

  const h1 = store.hold("sess-1", {
    quote_id: q1.quote_id,
    qty_kg: 20,
    requested_ttl_seconds: 300,
    idempotency_key: "hold-key-1",
  });
  assert.equal(h1.state, "HOLD");
  assert.equal(store.getStatusSnapshot("sess-1").available_kg, 40);
  assert.equal(store.getStatusSnapshot("sess-2").available_kg, 60);
});

test("AC06: idempotent double hold, idempotent double confirm, forbid release after PO", () => {
  const store = new SellerStore(sellerCConfig, "http://127.0.0.1:4003");
  const q = store.quote("ac06", makeRfq("RFQ-AC06"));

  const h1 = store.hold("ac06", {
    quote_id: q.quote_id,
    qty_kg: 20,
    requested_ttl_seconds: 300,
    idempotency_key: "h-ac06",
  });
  const h2 = store.hold("ac06", {
    quote_id: q.quote_id,
    qty_kg: 20,
    requested_ttl_seconds: 300,
    idempotency_key: "h-ac06",
  });
  assert.equal(h1.hold_id, h2.hold_id);
  assert.equal(store.getStatusSnapshot("ac06").available_kg, 40);

  // Same key + different payload must fail with IDEMPOTENCY_CONFLICT.
  assert.throws(
    () =>
      store.hold("ac06", {
        quote_id: q.quote_id,
        qty_kg: 30,
        requested_ttl_seconds: 300,
        idempotency_key: "h-ac06",
      }),
    (err: unknown) => err instanceof SellerError && err.code === "IDEMPOTENCY_CONFLICT",
  );

  const c1 = store.confirm("ac06", {
    hold_id: h1.hold_id,
    hold_token: h1.hold_token,
    idempotency_key: "c-ac06",
  });
  const c2 = store.confirm("ac06", {
    hold_id: h1.hold_id,
    hold_token: h1.hold_token,
    idempotency_key: "c-ac06",
  });
  assert.equal(c1.state, "CONFIRMED");
  assert.ok(c1.po_number);
  assert.equal(c1.po_number, c2.po_number);
  assert.equal(store.getStatusSnapshot("ac06").available_kg, 40);

  assert.throws(
    () =>
      store.release("ac06", {
        hold_id: h1.hold_id,
        hold_token: h1.hold_token,
        idempotency_key: "r-ac06",
      }),
    (err: unknown) => err instanceof SellerError && err.code === "CANNOT_RELEASE_CONFIRMED_PO",
  );
});

test("AC07: COA failure at confirm auto-rolls back to 60 kg, repeated release stays 60 kg", () => {
  const store = new SellerStore(sellerCConfig, "http://127.0.0.1:4003");
  store.configureSession("ac07", { coa_fail_on_confirm: true });

  const q = store.quote("ac07", makeRfq("RFQ-AC07"));
  const h = store.hold("ac07", {
    quote_id: q.quote_id,
    qty_kg: 20,
    requested_ttl_seconds: 300,
    idempotency_key: "h-ac07",
  });
  assert.equal(store.getStatusSnapshot("ac07").available_kg, 40);

  const c = store.confirm("ac07", {
    hold_id: h.hold_id,
    hold_token: h.hold_token,
    idempotency_key: "c-ac07",
  });
  assert.equal(c.state, "ROLLED_BACK");
  assert.equal(c.po_number, undefined);
  assert.equal(c.error_code, "COA_INVALID_AT_CONFIRM");
  assert.equal(c.slot_restored, true);
  assert.equal(store.getStatusSnapshot("ac07").available_kg, 60);

  const r1 = store.release("ac07", {
    hold_id: h.hold_id,
    hold_token: h.hold_token,
    idempotency_key: "r-ac07-1",
  });
  const r2 = store.release("ac07", {
    hold_id: h.hold_id,
    hold_token: h.hold_token,
    idempotency_key: "r-ac07-2",
  });
  assert.equal(r1.state, "ROLLED_BACK");
  assert.equal(r2.state, "ROLLED_BACK");
  assert.equal(store.getStatusSnapshot("ac07").available_kg, 60);
});

test("AC08: manual release and exact TTL 300s expiry restore stock once and block late confirm", () => {
  let fakeNow = Date.parse("2026-12-26T08:00:00+07:00");
  const store = new SellerStore(sellerCConfig, "http://127.0.0.1:4003", () => fakeNow);

  // Part 1: manual release
  const q1 = store.quote("ac08-rel", makeRfq("RFQ-AC08-1"));
  const h1 = store.hold("ac08-rel", {
    quote_id: q1.quote_id,
    qty_kg: 20,
    requested_ttl_seconds: 300,
    idempotency_key: "h-ac08-1",
  });
  assert.equal(store.getStatusSnapshot("ac08-rel").available_kg, 40);
  store.release("ac08-rel", {
    hold_id: h1.hold_id,
    hold_token: h1.hold_token,
    idempotency_key: "r-ac08-1",
  });
  assert.equal(store.getStatusSnapshot("ac08-rel").available_kg, 60);
  store.release("ac08-rel", {
    hold_id: h1.hold_id,
    hold_token: h1.hold_token,
    idempotency_key: "r-ac08-2",
  });
  assert.equal(store.getStatusSnapshot("ac08-rel").available_kg, 60);

  // Part 2: exact TTL expiration
  const q2 = store.quote("ac08-ttl", makeRfq("RFQ-AC08-2"));
  const h2 = store.hold("ac08-ttl", {
    quote_id: q2.quote_id,
    qty_kg: 20,
    requested_ttl_seconds: 300,
    idempotency_key: "h-ac08-2",
  });
  assert.equal(store.getStatusSnapshot("ac08-ttl").available_kg, 40);

  // Advance clock to exact expires_at (+300s).
  fakeNow += 300_000;
  const st = store.status("ac08-ttl", { hold_id: h2.hold_id });
  assert.equal(st.state, "EXPIRED");
  assert.equal(st.available_kg, 60);
  assert.equal(st.slot_restored, true);

  assert.throws(
    () =>
      store.confirm("ac08-ttl", {
        hold_id: h2.hold_id,
        hold_token: h2.hold_token,
        idempotency_key: "c-ac08-late",
      }),
    (err: unknown) => err instanceof SellerError && err.code === "HOLD_EXPIRED",
  );
  assert.equal(store.getStatusSnapshot("ac08-ttl").available_kg, 60);
});

test("AC09: lost HTTP response after confirm commit recovers original PO via status without leaking token", async () => {
  const { server } = createSellerServer(sellerCConfig, "127.0.0.1", 0);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await fetch(`${baseUrl}/api/test/session-config?session=ac09`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ drop_next_confirm_response: true }),
    });

    const quote = (await (
      await fetch(`${baseUrl}/api/actions/quote?session=ac09`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(makeRfq("RFQ-AC09")),
      })
    ).json()) as { quote_id: string };

    const hold = (await (
      await fetch(`${baseUrl}/api/actions/hold?session=ac09`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          quote_id: quote.quote_id,
          qty_kg: 20,
          requested_ttl_seconds: 300,
          idempotency_key: "h-ac09",
        }),
      })
    ).json()) as { hold_id: string; hold_token: string };

    // Confirm commits on server then socket drops -> client sees network error (UNKNOWN).
    await assert.rejects(
      fetch(`${baseUrl}/api/actions/confirm?session=ac09`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hold_id: hold.hold_id,
          hold_token: hold.hold_token,
          idempotency_key: "c-ac09",
        }),
      }),
    );

    // Recovery: ONLY read status (no retry confirm, no release).
    const statusRes = await fetch(
      `${baseUrl}/api/actions/status?session=ac09&hold_request_id=h-ac09`,
    );
    assert.equal(statusRes.status, 200);
    const statusText = await statusRes.text();
    assert.equal(statusText.includes(hold.hold_token), false);

    const status = JSON.parse(statusText) as StatusResponse;
    assert.equal(status.state, "CONFIRMED");
    assert.ok(status.po_number);
    assert.equal(status.available_kg, 40);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
