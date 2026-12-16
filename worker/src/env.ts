import type { BrowserWorker } from "@cloudflare/puppeteer";

export interface Env {
  DB: D1Database;
  AI: Ai;
  /** Browser Rendering, for agent sites that only show listings via JavaScript. Optional. */
  BROWSER?: BrowserWorker;
  CRAWL: Queue<CrawlMessage>;
  /** Workers AI text model used to write extraction specs. */
  SPEC_MODEL: string;
  /** "clef" (more accurate) or "clef-flash" (faster, cheaper). */
  CLEF_MODEL: "clef" | "clef-flash";
  /** Comma-separated postcode districts to keep, e.g. "BR3,SE20,SE26". Empty = keep all. */
  AREA_OUTCODES: string;
  /** Comma-separated town names in the same area, used only for listings that give no postcode. */
  AREA_TOWNS?: string;
  EPC_API_BASE: string;
  /** "email:apikey" for the EPC register. Optional secret. */
  EPC_AUTH?: string;
  /** Bearer token for /admin routes. Secret. */
  ADMIN_TOKEN?: string;
}

export type CrawlMessage =
  | { type: "agent"; agentId: number }
  | { type: "listing"; agentId: number; url: string };
