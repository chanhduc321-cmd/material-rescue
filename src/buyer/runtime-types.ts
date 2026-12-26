import type { AgentManifest } from "../shared/contracts.js";

export interface TraceEventDetail {
  seq?: number;
  t?: number;
  wall?: number;
  phase: "start" | "update" | "end" | "note";
  kind: string;
  status?: string;
  origin?: string;
  peerOrigin?: string;
  network?: string;
  frontMan?: string;
  url?: string;
  error?: string;
  [key: string]: unknown;
}

export interface TraceBus extends EventTarget {
  events: TraceEventDetail[];
  note(kind: string, fields?: Record<string, unknown>): void;
  export(): { version: number; generatedAt: string; events: TraceEventDetail[] };
}

export interface CompiledAgentSpec {
  name?: string;
  tools?: string[];
  instructions?: string;
  [key: string]: unknown;
}

export interface CompiledNetwork {
  name: string;
  findFrontMan(): string | null;
  getAgentSpec(name: string | null): CompiledAgentSpec | null;
}

export interface PeerConsentInfo {
  peerOrigin: string;
  peerNetwork?: string;
  targetUrl?: string;
  label?: string;
  [key: string]: unknown;
}

export interface PeerSession {
  network: CompiledNetwork;
  base: string;
  manifest: AgentManifest;
  brand?: string;
  fetchedUrls?: {
    manifest: string;
    hocon: string;
    toolBundle: string | null;
  };
}

export interface EngineTop {
  network: CompiledNetwork;
  base: string;
  manifest: AgentManifest;
}

export interface EngineOptions {
  originUrl?: string;
  sandboxWorkerUrl?: string;
  byokKey?: string;
  routerOverride?: string;
  modelOverride?: string;
}

export interface EngineInstance {
  trace: TraceBus;
  top: EngineTop | null;
  onConsent: ((info: PeerConsentInfo) => Promise<"allow" | "always" | "decline">) | null;
  loadTop(): Promise<{
    network: CompiledNetwork;
    manifest: AgentManifest;
    validation: { errors: string[]; warnings: string[]; externals: string[]; mcps: string[] };
  }>;
  requestConsent(info: PeerConsentInfo): Promise<"allow" | "decline">;
  resolveRemote(
    ref: string,
    chain: string[],
    parentSpan: string | null,
    sourceManifest: AgentManifest,
    sourceBase?: string,
  ): Promise<PeerSession>;
}

export interface AgenticEngineModule {
  Engine: new (options?: EngineOptions) => EngineInstance;
}
