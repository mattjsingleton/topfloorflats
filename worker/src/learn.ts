// Spec learning: an LLM looks at real pages from an agent's site and writes an
// extraction Spec, which we test on sample listings before trusting it.

import type { Env } from "./env";
import { extractIndexLinks, extractListing, isSpec, scoreSpec, slimHtml, type Spec } from "./spec";
import { politeFetch } from "./fetcher";
import { parse } from "node-html-parser";

const SPEC_PROMPT = `You write extraction specs for UK estate agent websites.
Return ONLY a JSON object, no prose, matching this TypeScript type:

type FieldRule = { selector: string; attr?: "text" | "html" | "json" | string; jsonPath?: string; regex?: string; all?: boolean };
type Spec = {
  version: 1;
  index: { linkSelector: string; linkPattern?: string; nextSelector?: string; maxPages?: number };
  fields: { title?: FieldRule; price?: FieldRule; address?: FieldRule; bedrooms?: FieldRule; description?: FieldRule;
            features?: FieldRule; floorplan?: FieldRule; image?: FieldRule; propertyType?: FieldRule; status?: FieldRule };
};

Rules:
- Selectors must be plain CSS that works with querySelector (no :contains, no XPath).
- index.linkSelector selects <a> elements linking to individual property pages on the sales index page.
- index.linkPattern is a regex the property URLs match (e.g. "/property/[0-9]+"), to skip other links.
- fields.floorplan must point at the floorplan image or link (attr "src", "data-src" or "href").
- fields.features selects each key-feature bullet (set all: true).
- If data lives in a JSON <script> (JSON-LD or __NEXT_DATA__), use attr "json" plus jsonPath.
- Prefer stable class names or ids over long positional chains.`;

async function askJson(env: Env, user: string): Promise<unknown> {
  const res = (await env.AI.run(env.SPEC_MODEL as Parameters<Env["AI"]["run"]>[0], {
    messages: [
      { role: "system", content: SPEC_PROMPT },
      { role: "user", content: user },
    ],
    max_tokens: 1500,
    temperature: 0.1,
  } as never)) as { response?: unknown };
  const r = res.response ?? res;
  if (typeof r === "object") return r;
  const text = String(r);
  const m = /\{[\s\S]*\}/.exec(text);
  if (!m) throw new Error("model returned no JSON");
  return JSON.parse(m[0]);
}

/** Pick the agent's "properties for sale" page from its homepage links. */
export async function findSearchUrl(env: Env, baseUrl: string): Promise<string> {
  const { html, finalUrl } = await politeFetch(baseUrl);
  const links = parse(html)
    .querySelectorAll("a[href]")
    .map((a) => ({ text: a.textContent.replace(/\s+/g, " ").trim().slice(0, 60), href: new URL(a.getAttribute("href")!, finalUrl).toString() }))
    .filter((l) => l.href.startsWith("http") && new URL(l.href).hostname === new URL(finalUrl).hostname);
  const likely = links.filter((l) => /sale|buy|search|propert/i.test(l.text + " " + l.href)).slice(0, 60);
  if (!likely.length) throw new Error("no sales links found on homepage");
  const res = (await askJson(
    env,
    `Homepage: ${finalUrl}\nLinks:\n${likely.map((l) => `- "${l.text}" ${l.href}`).join("\n")}\n\nReturn {"url": "..."} for the page that lists ALL residential properties for sale (not lettings, not a single property, not valuations).`,
  )) as { url?: string };
  if (!res.url) throw new Error("model did not choose a sales URL");
  return res.url;
}

export interface LearnResult {
  spec: Spec;
  score: number;
  samples: number;
}

/** Learn a spec from the sales index page plus a few listing pages, then validate it. */
export async function learnSpec(env: Env, searchUrl: string): Promise<LearnResult> {
  const index = await politeFetch(searchUrl);

  // Step 1: index spec.
  const idx = (await askJson(
    env,
    `This is the sales index page ${index.finalUrl}. Write ONLY the "index" part of the Spec as {"index": {...}}.\n\n${slimHtml(index.html, 20_000)}`,
  )) as { index?: Spec["index"] };
  if (!idx.index?.linkSelector) throw new Error("no index rule learned");
  const draftIndex: Spec = { version: 1, index: idx.index, fields: {} };
  const { links } = extractIndexLinks(index.html, index.finalUrl, draftIndex);
  if (links.length < 2) throw new Error(`index rule found only ${links.length} property links`);

  // Step 2: field spec from two listing pages.
  const pages = [] as Array<{ url: string; html: string }>;
  for (const url of links.slice(0, 4)) {
    try {
      const p = await politeFetch(url);
      pages.push({ url: p.finalUrl, html: p.html });
    } catch {
      /* skip */
    }
    if (pages.length >= 3) break;
  }
  if (pages.length < 2) throw new Error("could not fetch sample listings");
  const f = (await askJson(
    env,
    `Two property pages from the same site. Write ONLY the "fields" part as {"fields": {...}}.\n\nPAGE 1 ${pages[0].url}\n${slimHtml(pages[0].html, 14_000)}\n\nPAGE 2 ${pages[1].url}\n${slimHtml(pages[1].html, 8_000)}`,
  )) as { fields?: Spec["fields"] };
  const spec: Spec = { version: 1, index: idx.index, fields: f.fields ?? {} };
  if (!isSpec(spec)) throw new Error("invalid spec");

  // Step 3: validate on every sample page.
  const score = scoreSpec(pages.map((p) => extractListing(p.html, p.url, spec)));
  return { spec, score, samples: pages.length };
}

/** Does an existing platform spec already work for this agent? */
export async function specWorksFor(spec: Spec, searchUrl: string): Promise<boolean> {
  const index = await politeFetch(searchUrl);
  const { links } = extractIndexLinks(index.html, index.finalUrl, spec);
  if (links.length < 2) return false;
  const samples = [];
  for (const url of links.slice(0, 2)) {
    const p = await politeFetch(url);
    samples.push(extractListing(p.html, p.finalUrl, spec));
  }
  return scoreSpec(samples) >= 0.5;
}
