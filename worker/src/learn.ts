// Spec learning: an LLM looks at real pages from an agent's site and writes an
// extraction Spec, which we test on sample listings before trusting it.

import type { Env } from "./env";
import {
  GATSBY_PAGE_DATA,
  extractIndexLinks,
  matchesLinkPattern,
  extractListing,
  isGatsby,
  isSpec,
  jsonToHtml,
  normaliseDataFields,
  safeRegex,
  scoreSpec,
  slimHtml,
  slimJson,
  toDataUrl,
  type Spec,
} from "./spec";
import { politeFetch } from "./fetcher";
import { areaOutcodes, collectLinks, fetchListing, filterUrlsByArea, readSitemap, shapeRegex, siteSitemaps, specificShape, urlGroups, LETTINGS_URL } from "./discover";
import { parse } from "node-html-parser";

/** A learned spec must get the core fields from this share of sample listings. */
export const PASS_SCORE = 0.66;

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

/** Learn a spec from the sales index page (or sitemap) plus a few listing pages, then validate it. */
export async function learnSpec(env: Env, searchUrl: string): Promise<LearnResult> {
  const index = await politeFetch(searchUrl);

  // Step 1: index rule from the sales page's HTML.
  let indexRule: Spec["index"] | undefined;
  let links: string[] = [];
  const idx = (await askJson(
    env,
    `This is the sales index page ${index.finalUrl}. Write ONLY the "index" part of the Spec as {"index": {...}}.\n\n${slimHtml(index.html, 20_000)}`,
  ).catch(() => ({}))) as { index?: Spec["index"] };
  if (idx.index?.linkSelector) {
    indexRule = idx.index;
    links = extractIndexLinks(index.html, index.finalUrl, { version: 1, index: idx.index, fields: {} }).links;
  }
  console.log("learn: index page", index.finalUrl, JSON.stringify(idx.index ?? null), `${links.length} links`);

  // Step 1b: a page drawn by JavaScript has no listing links in its HTML. Sitemaps list every page, so try those.
  if (links.length < 2) {
    const fromSitemap = await learnSitemapIndex(env, index.finalUrl);
    if (fromSitemap) ({ index: indexRule, links } = fromSitemap);
  }
  if (!indexRule || links.length < 2) throw new Error(`found only ${links.length} property links (index page and sitemap)`);

  // Step 2: field rules from sample listings, preferring ones in our area.
  const inArea = filterUrlsByArea(links, areaOutcodes(env.AREA_OUTCODES));
  const candidates = inArea.length >= 2 ? inArea : links;
  const pages = [] as Array<{ url: string; html: string }>;
  for (const url of candidates.slice(0, 4)) {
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
  ).catch(() => ({}))) as { fields?: Spec["fields"] };
  let spec: Spec = { version: 1, index: indexRule, fields: f.fields ?? {} };
  let score = scoreSpec(pages.map((p) => extractListing(p.html, p.url, spec)));
  console.log("learn: fields from HTML scored", score, "on", pages.map((p) => p.url).join(" "));

  // Step 2b: Gatsby sites often leave listing details out of the HTML and load them from page data.
  if (score < PASS_SCORE && pages.some((p) => isGatsby(p.html))) {
    const data = await learnDataFields(env, indexRule, pages.map((p) => p.url));
    console.log("learn: fields from page data scored", data?.score ?? "n/a");
    if (data && data.score > score) ({ spec, score } = data);
  }
  if (!isSpec(spec)) throw new Error("invalid spec");
  return { spec, score, samples: pages.length };
}

/** Find the for-sale listing pages among the site's sitemap URLs. The model only says which
 *  groups of same-shaped URLs are listings; the regex is built from those shapes, not written by it. */
export async function learnSitemapIndex(env: Env, pageUrl: string): Promise<{ index: Spec["index"]; links: string[] } | undefined> {
  const origin = new URL(pageUrl).origin;
  const roots = (await siteSitemaps(origin)).slice(0, 3);
  const entries: Array<{ url: string; from: string }> = [];
  for (const sm of roots) {
    try {
      entries.push(...(await readSitemap(sm)));
    } catch {
      /* no sitemap there */
    }
  }
  const urls = [...new Set(entries.map((e) => e.url))];
  console.log("learn: sitemaps", roots.join(" "), `${urls.length} urls`);
  if (urls.length < 2) return undefined;

  const groups = urlGroups(urls);
  const res = (await askJson(
    env,
    `These are the kinds of page in the sitemaps of ${origin}, with how many pages of each kind and example URLs:\n${groups
      .map((g, i) => `[${i + 1}] ${g.count} pages, e.g. ${g.examples.join(" , ")}`)
      .join("\n")}\n\nReturn {"groups": [numbers]}: the groups whose pages each show ONE individual residential property FOR SALE. Leave out lettings or to-rent pages, search or results pages, area guides, news, team and other pages.`,
  ).catch(() => ({}))) as { groups?: unknown[] };
  const chosen = (res.groups ?? []).map((n) => groups[Number(n) - 1]).filter((g) => g && specificShape(g.shape) && !LETTINGS_URL.test(g.shape));
  if (!chosen.length) return undefined;
  const linkPattern = chosen.map((g) => shapeRegex(g.shape)).join("|");
  const re = safeRegex(linkPattern)!;
  const hits = entries.filter((e) => matchesLinkPattern(re, e.url));
  const links = [...new Set(hits.map((h) => h.url))];
  console.log("learn: sitemap groups", chosen.map((g) => `${g.shape} (${g.count})`).join(" "), `→ ${linkPattern}, ${links.length} matches`);
  if (links.length < 2) return undefined;

  // Keep the narrowest sitemap that holds them all, as a path so a platform spec also works on other agents' domains.
  const sources = [...new Set(hits.map((h) => h.from))];
  const sitemap = new URL(sources.length === 1 ? sources[0] : roots[0]);
  return { index: { sitemap: sitemap.origin === origin ? sitemap.pathname + sitemap.search : sitemap.toString(), linkPattern }, links };
}

/** Learn jsonPath field rules from listings' Gatsby page data. */
async function learnDataFields(env: Env, index: Spec["index"], urls: string[]): Promise<{ spec: Spec; score: number } | undefined> {
  const base: Spec = { version: 1, index, dataUrl: GATSBY_PAGE_DATA, fields: {} };
  const docs = [] as Array<{ url: string; json: unknown }>;
  for (const url of urls) {
    try {
      const { html } = await politeFetch(toDataUrl(url, base)!);
      docs.push({ url, json: JSON.parse(html) });
    } catch {
      /* skip */
    }
  }
  if (docs.length < 2) return undefined;
  const f = (await askJson(
    env,
    `Each listing on this site has a JSON data file. Here are two. Write ONLY {"fields": {...}} where every rule is {"jsonPath": "dotted.path"}, starting from the top level shown. Use numeric segments for array items (e.g. "images.0.url") and add "all": true for features.\n\nLISTING 1 ${docs[0].url}\n${JSON.stringify(slimJson(docs[0].json)).slice(0, 12_000)}\n\nLISTING 2 ${docs[1].url}\n${JSON.stringify(slimJson(docs[1].json)).slice(0, 6_000)}`,
  ).catch(() => ({}))) as { fields?: Spec["fields"] };
  const spec: Spec = { ...base, fields: normaliseDataFields(f.fields ?? {}) };
  const score = scoreSpec(docs.map((d) => extractListing(jsonToHtml(JSON.stringify(d.json)), d.url, spec)));
  return { spec, score };
}

/** Does an existing platform spec already work for this agent? Any failure (e.g. its sitemap path
 *  doesn't exist on this domain) just means no, so the agent goes on to learn its own spec. */
export async function specWorksFor(env: Env, spec: Spec, searchUrl: string): Promise<boolean> {
  let links: string[];
  try {
    links = filterUrlsByArea(await collectLinks(spec, searchUrl), areaOutcodes(env.AREA_OUTCODES));
  } catch {
    return false;
  }
  if (links.length < 2) return false;
  const samples = [];
  for (const url of links.slice(0, 2)) {
    try {
      const p = await fetchListing(url, spec);
      samples.push(extractListing(p.doc, p.url, spec));
    } catch {
      /* counts as a miss */
    }
  }
  return samples.length >= 2 && scoreSpec(samples) >= 0.5;
}
