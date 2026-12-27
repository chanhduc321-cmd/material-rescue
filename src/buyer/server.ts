import { createServer, type Server } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { extname, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AgentLinksFile,
  AgentManifest,
  BuyerRoleData,
  NeuroSanNetworkGraph,
} from "../shared/contracts.js";
import { handleAgenticOptions, sendJson, tryServeRuntimeFile } from "../server/http-agentic.js";
import { OtariProxy } from "../server/otari-proxy.js";

export interface BuyerServerOptions {
  host: string;
  port: number;
  sellerAOrigin: string;
  sellerBOrigin: string;
  sellerCOrigin: string;
  publicOrigin?: string;
  otariProxy?: OtariProxy;
}

export function createBuyerServer(
  buyerData: BuyerRoleData,
  options: BuyerServerOptions,
): { server: Server; origin: string; networkName: string; otariProxy: OtariProxy } {
  const { host, port } = options;
  const sellerAOrigin = options.sellerAOrigin.trim().replace(/\/+$/, "");
  const sellerBOrigin = options.sellerBOrigin.trim().replace(/\/+$/, "");
  const sellerCOrigin = options.sellerCOrigin.trim().replace(/\/+$/, "");
  const origin = (options.publicOrigin?.trim() || `http://${host}:${port}`).replace(/\/+$/, "");
  const otariProxy = options.otariProxy ?? new OtariProxy();

  const root = process.cwd();
  const indexHtmlPath = resolve(root, "src", "buyer", "index.html");
  const publicJsRoot = resolve(root, "dist", "buyer", "public", "js");
  const runtimeRoot = resolve(root, "vendor", "agentic-runtime");

  const networkName = "buyer_rescue";
  const frontMan = "buyer_coordinator";
  const graphPath = `/${networkName}.network.json`;

  const sellerANetworkUrl = `${sellerAOrigin}/seller_a_supply`;
  const sellerBNetworkUrl = `${sellerBOrigin}/seller_b_supply`;
  const sellerCNetworkUrl = `${sellerCOrigin}/seller_c_supply`;

  const agenticCorsPaths = new Set([
    "/agent-manifest.json",
    graphPath,
    "/links.json",
    "/api/llm/status",
    "/api/llm/v1/chat/completions",
  ]);

  const buyerManifest: AgentManifest = {
    brand: "Material Rescue · Buyer (Lò bánh chị Lan)",
    networks: [
      {
        name: networkName,
        front_man: frontMan,
        hocon: `.${graphPath}`,
        description:
          "Điều phối tìm nguồn bù 20 kg bột mì làm bánh mì A1 bằng cách xin phép và hỏi báo giá trực tiếp từ mạng agent của Seller A, B, C.",
        tags: ["buyer", "procurement", "material-rescue"],
        sample_queries: [
          "Tìm 20 kg bột mì A1 giao trước 11:00 tại HCMC-D7.",
          "So sánh báo giá từ Seller A/B/C theo điều kiện của Buyer.",
        ],
      },
    ],
    llm_router: otariProxy.isConfigured()
      ? {
          base_url: `${origin}/api/llm/v1`,
          mock: false,
          publisher_funded: true,
          byok_router: "https://api.otari.ai/api/v1",
        }
      : {
          base_url: "https://api.otari.ai/api/v1",
          mock: false,
          publisher_funded: false,
          byok_router: "https://api.otari.ai/api/v1",
        },
    allowed_peers: [sellerAOrigin, sellerBOrigin, sellerCOrigin],
    peer_policy: {
      mode: "allowlist",
      allow_origins: [sellerAOrigin, sellerBOrigin, sellerCOrigin],
    },
    deployment: {
      mode: "static",
      self_contained_runtime: true,
      browser_mock: false,
      direct_byok: true,
    },
    actions: {
      version: 1,
      module: "./js/buyer/site-actions.js",
      agentTools: ["get_shortage_plan"],
    },
  };

  const buyerGraph: NeuroSanNetworkGraph = {
    metadata: {
      description:
        "Buyer coordinator network for Material Rescue (UC01: 100/80/20 shortage rescue across Sellers A, B, C).",
      sample_queries: [
        "Tìm 20 kg bột mì A1 giao trước 11:00 tại HCMC-D7.",
      ],
    },
    llm_config: {
      model_name: "alibaba/qwen3.8-flash",
    },
    max_steps: 12,
    link_labels: {
      [sellerANetworkUrl]: "Seller A · Bột mì A1",
      [sellerBNetworkUrl]: "Seller B · Bột mì A1",
      [sellerCNetworkUrl]: "Seller C · Bột mì A1",
    },
    tools: [
      {
        name: frontMan,
        function: {
          description:
            "Coordinates shortage lookup across permitted peer supplier networks without exposing Buyer private state.",
          parameters: {
            type: "object",
            properties: {
              request: {
                type: "string",
                description: "Procurement request describing the material, quantity, deadline, and delivery zone.",
              },
            },
            required: ["request"],
          },
        },
        instructions: [
          "You coordinate the Material Rescue Buyer agent for Lan's bakery.",
          "Only contact peer supplier networks after explicit user permission.",
          "Send only minimum RFQ fields; never share Buyer on-hand stock, price cap, or internal audit state.",
          "Facts come only from tool and peer results. Never invent quotes, lots, COA statuses, or PO numbers.",
        ].join("\n"),
        tools: [
          "website_get_shortage_plan",
          sellerANetworkUrl,
          sellerBNetworkUrl,
          sellerCNetworkUrl,
        ],
      },
      {
        name: "website_get_shortage_plan",
        toolbox: "website_get_shortage_plan",
      },
    ],
  };

  const buyerLinks: AgentLinksFile = {
    version: 1,
    networks: {
      [networkName]: {},
    },
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", origin);

    if (handleAgenticOptions(req, res, url.pathname, agenticCorsPaths)) {
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/llm/status") {
      sendJson(res, 200, otariProxy.getPublicStatus(), true);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/llm/v1/chat/completions") {
      await otariProxy.handleChatCompletions(req, res);
      return;
    }

    if (req.method === "GET" && url.pathname === "/agent-manifest.json") {
      sendJson(res, 200, buyerManifest, true);
      return;
    }

    if (req.method === "GET" && url.pathname === graphPath) {
      sendJson(res, 200, buyerGraph, true);
      return;
    }

    if (req.method === "GET" && url.pathname === "/links.json") {
      sendJson(res, 200, buyerLinks, true);
      return;
    }

    if (tryServeRuntimeFile(req, res, url.pathname, runtimeRoot)) {
      return;
    }

    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      const html = readFileSync(indexHtmlPath, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/buyer-config") {
      sendJson(res, 200, {
        buyer: buyerData,
        seller_origins: {
          A: sellerAOrigin,
          B: sellerBOrigin,
          C: sellerCOrigin,
        },
        seller_c_origin: sellerCOrigin,
      });
      return;
    }

    if (req.method === "GET" && url.pathname.startsWith("/js/")) {
      const relPath = url.pathname.slice("/js/".length);
      const safePath = normalize(resolve(publicJsRoot, relPath));
      if (!safePath.startsWith(publicJsRoot) || !existsSync(safePath) || extname(safePath) !== ".js") {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not found");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end(readFileSync(safePath, "utf8"));
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
  });

  return { server, origin, networkName, otariProxy };
}

const isMainModule =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  const port = Number(process.env.PORT ?? process.env.BUYER_PORT ?? 3000);
  const host = process.env.HOST ?? (process.env.PORT ? "0.0.0.0" : "127.0.0.1");
  const buyerDataPath = resolve(process.cwd(), "dist", "data", "buyer.json");
  if (!existsSync(buyerDataPath)) {
    throw new Error("Missing dist/data/buyer.json. Run `npm run build` first.");
  }
  const buyerData = JSON.parse(readFileSync(buyerDataPath, "utf8")) as BuyerRoleData;
  const railwayDomain = process.env.RAILWAY_PUBLIC_DOMAIN?.trim();
  const publicOrigin =
    process.env.PUBLIC_ORIGIN ??
    process.env.BUYER_PUBLIC_ORIGIN ??
    (railwayDomain ? `https://${railwayDomain}` : undefined);
  const { server, origin, networkName } = createBuyerServer(buyerData, {
    host,
    port,
    publicOrigin,
    sellerAOrigin: process.env.SELLER_A_ORIGIN ?? "http://127.0.0.1:4001",
    sellerBOrigin: process.env.SELLER_B_ORIGIN ?? "http://127.0.0.1:4002",
    sellerCOrigin: process.env.SELLER_C_ORIGIN ?? "http://127.0.0.1:4003",
  });
  server.listen(port, host, () => {
    console.log(`Buyer origin listening on http://${host}:${port} (public: ${origin}, network: ${networkName})`);
  });
}
