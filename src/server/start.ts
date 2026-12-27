import { spawn } from "node:child_process";
import { resolve } from "node:path";

const role = (process.env.SERVICE_ROLE ?? "buyer").trim().toLowerCase();
const root = process.cwd();

let entryPath: string;
const args: string[] = [];

if (role === "buyer") {
  entryPath = resolve(root, "dist", "server", "buyer", "server.js");
} else if (role === "seller" || role === "seller-a" || role === "seller-b" || role === "seller-c") {
  entryPath = resolve(root, "dist", "server", "seller", "server.js");
  if (role === "seller-a") args.push("--seller", "A");
  else if (role === "seller-b") args.push("--seller", "B");
  else if (role === "seller-c") args.push("--seller", "C");
} else {
  console.error(
    `Unknown SERVICE_ROLE='${role}'. Expected 'buyer', 'seller' (with SELLER_ID=A|B|C), 'seller-a', 'seller-b', or 'seller-c'.`,
  );
  process.exit(1);
}

const child = spawn(process.execPath, [entryPath, ...args], {
  stdio: "inherit",
  env: process.env,
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
