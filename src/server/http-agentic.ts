import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, normalize, resolve, sep } from "node:path";

const MIME_BY_EXT: Record<string, string> = {
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

export function setAgenticCorsHeaders(res: ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

export function sendJson(
  res: ServerResponse,
  status: number,
  data: unknown,
  cors = false,
): void {
  if (cors) {
    setAgenticCorsHeaders(res);
  }
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data, null, 2));
}

export function handleAgenticOptions(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  allowedPaths: ReadonlySet<string>,
): boolean {
  if (req.method !== "OPTIONS" || !allowedPaths.has(pathname)) {
    return false;
  }
  setAgenticCorsHeaders(res);
  res.writeHead(204);
  res.end();
  return true;
}

export function readJsonBody(req: IncomingMessage, maxBytes = 65536): Promise<unknown> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body exceeds 64 KB limit"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolvePromise(text.length === 0 ? {} : JSON.parse(text));
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    req.on("error", (err) => reject(err));
  });
}

export function tryServeStaticFile(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  prefix: string,
  rootDir: string,
): boolean {
  if (req.method !== "GET" || !pathname.startsWith(prefix)) {
    return false;
  }

  let decodedRel: string;
  try {
    decodedRel = decodeURIComponent(pathname.slice(prefix.length));
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Bad request");
    return true;
  }

  if (decodedRel.length === 0 || decodedRel.includes("\0")) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return true;
  }

  const rootResolved = resolve(rootDir);
  const safePath = normalize(resolve(rootResolved, decodedRel));
  const rootPrefix = rootResolved.endsWith(sep) ? rootResolved : `${rootResolved}${sep}`;

  if (!safePath.startsWith(rootPrefix) || !existsSync(safePath) || !statSync(safePath).isFile()) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return true;
  }

  const contentType = MIME_BY_EXT[extname(safePath).toLowerCase()] ?? "application/octet-stream";
  setAgenticCorsHeaders(res);
  res.writeHead(200, { "Content-Type": contentType });
  res.end(readFileSync(safePath));
  return true;
}

export function tryServeRuntimeFile(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  runtimeRoot: string,
): boolean {
  return tryServeStaticFile(req, res, pathname, "/runtime/", runtimeRoot);
}
