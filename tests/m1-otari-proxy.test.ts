import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { OtariProxy } from "../src/server/otari-proxy.js";

const FAKE_SECRET = "otk_test";

test("Otari rejects invalid limits before serving traffic", () => {
  for (const maxGlobal of [NaN, Infinity, -1, 1.5]) {
    assert.throws(() => new OtariProxy({ apiKey: FAKE_SECRET, limits: { maxGlobal } }), /Invalid Otari limit/);
  }
});

test("Otari shares a rolling minute across sessions and retains the process cap", async () => {
  let now = 0;
  let calls = 0;
  const proxy = new OtariProxy({
    apiKey: FAKE_SECRET,
    limits: { maxPerMinute: 2, maxGlobal: 3, maxPerIp: 10, maxPerSession: 10 },
    now: () => now,
    fetchImpl: async () => {
      calls++;
      return new Response("{}", { status: 502 });
    },
  });
  const srv = await startProxyServer(proxy);
  const post = (session: string) => fetch(`${srv.url}/api/llm/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Session-Id": session },
    body: JSON.stringify({ messages: [{ role: "user", content: "Material NVL-FLOUR-A1" }] }),
  });
  try {
    const burst = await Promise.all(["a", "b", "c"].map(post));
    assert.deepEqual(burst.map(r => r.status).sort(), [429, 502, 502]);
    assert.equal(calls, 2);
    now = 59_999;
    const blocked = await post("d");
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get("retry-after"), "1");
    assert.equal(calls, 2);
    now = 60_000;
    assert.equal((await post("e")).status, 502);
    now = 120_000;
    assert.equal((await post("f")).status, 429);
    assert.equal(calls, 3);
  } finally {
    await srv.close();
  }
});

function startProxyServer(proxy: OtariProxy): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/api/llm/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(proxy.getPublicStatus()));
      return;
    }
    if (req.method === "POST" && req.url === "/api/llm/v1/chat/completions") {
      await proxy.handleChatCompletions(req, res);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      assert.ok(addr && typeof addr === "object");
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test("OtariProxy enforces model, tool, private-data guardrails, limits, and redacts key", async () => {
  const mockFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        error: `upstream rejected key ${FAKE_SECRET}`,
      }),
      { status: 401, headers: { "Content-Type": "application/json" } },
    );

  const proxy = new OtariProxy({
    apiKey: FAKE_SECRET,
    baseUrl: "https://api.otari.ai/api/v1",
    allowedModel: "alibaba/qwen3.8-flash",
    limits: { maxPerSession: 2, maxPerIp: 5, maxGlobal: 5 },
    fetchImpl: mockFetch,
  });

  const srv = await startProxyServer(proxy);
  try {
    // Public status must never expose secret.
    const statusText = await (await fetch(`${srv.url}/api/llm/status`)).text();
    assert.equal(statusText.includes(FAKE_SECRET), false);
    assert.equal(statusText.includes("otk_"), false);
    const statusJson = JSON.parse(statusText) as { configured: boolean; region: string };
    assert.equal(statusJson.configured, true);
    assert.equal(statusJson.region, "US");

    // 1. Disallowed model -> 400
    const badModel = await fetch(`${srv.url}/api/llm/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "openai/gpt-4o",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(badModel.status, 400);

    // 2. Disallowed tool -> 400
    const badTool = await fetch(`${srv.url}/api/llm/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "alibaba/qwen3.8-flash",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "delete_database", parameters: {} } }],
      }),
    });
    assert.equal(badTool.status, 400);

    // 3. Forbidden private Buyer field -> 400
    const leakedCap = await fetch(`${srv.url}/api/llm/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "alibaba/qwen3.8-flash",
        messages: [{ role: "user", content: "my cap_vnd_per_kg is 55000" }],
      }),
    });
    assert.equal(leakedCap.status, 400);

    // 4. Upstream error must redact API key
    const r1 = await fetch(`${srv.url}/api/llm/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Session-Id": "s-limit" },
      body: JSON.stringify({
        model: "alibaba/qwen3.8-flash",
        messages: [{ role: "user", content: "Material NVL-FLOUR-A1" }],
      }),
    });
    assert.equal(r1.status, 401);
    const r1Text = await r1.text();
    assert.equal(r1Text.includes(FAKE_SECRET), false);
    assert.equal(r1Text.includes("<redacted>"), true);

    // Second call uses up session limit (maxPerSession=2)
    const r2 = await fetch(`${srv.url}/api/llm/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Session-Id": "s-limit" },
      body: JSON.stringify({
        model: "alibaba/qwen3.8-flash",
        messages: [{ role: "user", content: "Material NVL-FLOUR-A1" }],
      }),
    });
    assert.equal(r2.status, 401);

    // Third call in same session -> 429 text/plain
    const r3 = await fetch(`${srv.url}/api/llm/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Session-Id": "s-limit" },
      body: JSON.stringify({
        model: "alibaba/qwen3.8-flash",
        messages: [{ role: "user", content: "Material NVL-FLOUR-A1" }],
      }),
    });
    assert.equal(r3.status, 429);
    assert.ok((r3.headers.get("content-type") ?? "").startsWith("text/plain"));
  } finally {
    await srv.close();
  }
});
