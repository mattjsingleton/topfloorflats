// Spec learning: an LLM looks at real pages from an agent's site and writes an
// extraction Spec, which we test on sample listings before trusting it.

import type { Env } from "./env";
import {
  GATSBY_PAGE_DATA,
  matchesLinkPattern,
  missingCore,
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
  type FieldName,
  type Spec,
} from "./spec";
import { politeFetch } from "./fetcher";
import { renderPage } from "./render";
import {
  LETTINGS_URL,
  areaOutcodes,
  collectLinks,
  fetchListing,
  filterUrlsByArea,
  isPaginationOf,
  listingPattern,
  pageLinks,
  readSitemap,
  shapeRegex,
  siteSitemaps,
  specificShape,
  urlGroups,
  urlShapes,
} from "./discover";
import { parse, type HTMLElement } from "node-html-parser";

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
  let { html, finalUrl } = await politeFetch(baseUrl);
  if (!/sale|buy|propert/i.test(pageLinks(html, finalUrl).join(" ")) && env.BROWSER) ({ html, finalUrl } = await renderPage(env.BROWSER, baseUrl));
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

  // Step 1: listing links among the sales page's own links.
  let indexRule: Spec["index"] | undefined;
  let links: string[] = [];
  const fromPage = await learnPageIndex(env, index.html, index.finalUrl);
  if (fromPage) ({ index: indexRule, links } = fromPage);

  // Step 1b: a page drawn by JavaScript has no listing links in its HTML. Sitemaps list every page, so try those.
  if (links.length < 2) {
    const fromSitemap = await learnSitemapIndex(env, index.finalUrl);
    if (fromSitemap) ({ index: indexRule, links } = fromSitemap);
  }
  // Step 1c: last resort, render the page in a browser so its JavaScript can draw the listings.
  if (links.length < 2 && env.BROWSER) {
    const rendered = await renderPage(env.BROWSER, index.finalUrl);
    const fromRender = await learnPageIndex(env, rendered.html, rendered.finalUrl);
    console.log("learn: rendered index page", rendered.finalUrl, `${rendered.html.length} bytes`, fromRender ? `${fromRender.links.length} links` : "no listing links");
    if (fromRender) ({ index: indexRule, links } = { index: { ...fromRender.index, render: true }, links: fromRender.links });
  }
  if (!indexRule || links.length < 2) throw new Error(`found only ${links.length} property links (index page, sitemap${env.BROWSER ? ", rendered page" : ""})`);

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
  const htmlSamples = pages.map((p) => extractListing(p.html, p.url, spec));
  let score = scoreSpec(htmlSamples);
  console.log(
    "learn: fields from HTML scored", score, "on", pages.map((p) => p.url).join(" "),
    "| missing:", htmlSamples.map((x) => missingCore(x).join("+") || "none").join(", "),
    "| rules:", JSON.stringify(spec.fields).slice(0, 600),
  );

  // Step 2a: one correction round for fields the rules missed, showing the model where on the
  // page those values seem to be. Floorplans count too: they're how the floor gets read.
  const floorplans = (s: Spec) => pages.filter((p) => extractListing(p.html, p.url, s).floorplan).length;
  const missing: string[] = (["price", "address", "description"] as const).filter((f) => htmlSamples.filter((x) => missingCore(x).includes(f)).length * 2 > htmlSamples.length);
  if (!floorplans(spec)) missing.push("floorplan");
  if ((score < PASS_SCORE && missing.length) || missing.includes("floorplan")) {
    const hints = fieldHints(pages[0].html, missing);
    if (hints.length) {
      const fix = (await askJson(
        env,
        `These extraction rules got nothing for ${missing.join(", ")} on most sample pages:\n${JSON.stringify(Object.fromEntries(missing.map((f) => [f, spec.fields[f as FieldName] ?? null])))}\n\nOn PAGE 1 (${pages[0].url}) the values appear to be here:\n${hints.join("\n")}\n\nReturn ONLY {"fields": {...}} with rules for ${missing.join(", ")} that read those values: a CSS selector for the element (prefer a stable id or class over the full path), or for JSON-LD {"selector": "script[type='application/ld+json']", "attr": "json", "jsonPath": "..."}.`,
      ).catch(() => ({}))) as { fields?: Spec["fields"] };
      const fixed: Spec = { ...spec, fields: { ...spec.fields, ...(fix.fields ?? {}) } };
      const fixedScore = scoreSpec(pages.map((p) => extractListing(p.html, p.url, fixed)));
      console.log("learn: correction for", missing.join("+"), "scored", fixedScore, "with", floorplans(fixed), "floorplans | hints:", hints.length, "| rules:", JSON.stringify(fix.fields ?? null).slice(0, 400));
      if (fixedScore > score || (fixedScore === score && floorplans(fixed) > floorplans(spec))) ({ spec, score } = { spec: fixed, score: fixedScore });
    }
  }

  // Step 2b: Gatsby sites often leave listing details (floorplans included) out of the HTML and
  // load them from page data. Prefer that when it reads as well and finds more floorplans.
  if ((score < PASS_SCORE || !floorplans(spec)) && pages.some((p) => isGatsby(p.html))) {
    const data = await learnDataFields(env, indexRule, pages.map((p) => p.url));
    console.log("learn: fields from page data scored", data?.score ?? "n/a", "with", data?.floorplans ?? 0, "floorplans");
    if (data && (data.score > score || (data.score === score && data.floorplans > floorplans(spec)))) ({ spec, score } = data);
  }
  // Step 2c: on a site whose index needed a browser, the listing pages may too.
  if (score < PASS_SCORE && indexRule.render && env.BROWSER) {
    const rendered = [] as Array<{ url: string; html: string }>;
    for (const p of pages.slice(0, 2)) {
      try {
        const r = await renderPage(env.BROWSER, p.url);
        rendered.push({ url: r.finalUrl, html: r.html });
      } catch {
        /* skip */
      }
    }
    if (rendered.length >= 2) {
      const f2 = (await askJson(
        env,
        `Two property pages from the same site. Write ONLY the "fields" part as {"fields": {...}}.\n\nPAGE 1 ${rendered[0].url}\n${slimHtml(rendered[0].html, 14_000)}\n\nPAGE 2 ${rendered[1].url}\n${slimHtml(rendered[1].html, 8_000)}`,
      ).catch(() => ({}))) as { fields?: Spec["fields"] };
      const viaBrowser: Spec = { ...spec, renderListings: true, fields: f2.fields ?? {} };
      const s2 = scoreSpec(rendered.map((p) => extractListing(p.html, p.url, viaBrowser)));
      console.log("learn: fields from rendered listings scored", s2);
      if (s2 > score) ({ spec, score } = { spec: viaBrowser, score: s2 });
    }
  }
  if (!isSpec(spec)) throw new Error("invalid spec");
  return { spec, score, samples: pages.length };
}

const PRICE_TEXT = /£\s?\d{1,3}(?:,\d{3})+|£\s?\d{5,}/;
const DISTRICT_TEXT = /\b[A-Z]{1,2}\d[A-Z\d]?\b/;
const textOf = (el: HTMLElement) => el.textContent.replace(/\s+/g, " ").trim();

function cssPath(el: HTMLElement): string {
  const parts: string[] = [];
  for (let cur: HTMLElement | null = el, i = 0; cur?.tagName && i < 4; cur = cur.parentNode as HTMLElement | null, i++) {
    const id = cur.getAttribute("id");
    const cls = (cur.getAttribute("class") ?? "").split(/\s+/).filter(Boolean).slice(0, 2);
    parts.unshift(cur.tagName.toLowerCase() + (id ? `#${id}` : "") + cls.map((c) => `.${c}`).join(""));
  }
  return parts.join(" > ");
}

/** Where a page's price, address and description seem to be, for a model to write rules against:
 *  elements whose text looks like each value, and JSON-LD paths holding them. */
export function fieldHints(html: string, missing: string[]): string[] {
  const root = parse(slimHtml(html, 200_000));
  const els = root.querySelectorAll("*").filter((el) => !["SCRIPT", "STYLE", "TITLE", "META"].includes(el.tagName));
  const innermost = (hits: HTMLElement[]) => hits.filter((el) => !hits.some((o) => o !== el && el.querySelectorAll("*").includes(o)));
  const out: string[] = [];
  if (missing.includes("price")) {
    const hits = innermost(els.filter((el) => textOf(el).length < 80 && PRICE_TEXT.test(textOf(el))));
    out.push(...hits.slice(0, 4).map((el) => `price: ${cssPath(el)} → "${textOf(el)}"`));
  }
  if (missing.includes("address")) {
    let hits = innermost(els.filter((el) => textOf(el).length < 120 && DISTRICT_TEXT.test(textOf(el)) && /,|\broad\b|\bstreet\b|\bavenue\b/i.test(textOf(el))));
    if (!hits.length) hits = els.filter((el) => /^H[1-3]$/.test(el.tagName) && textOf(el).length < 120);
    out.push(...hits.slice(0, 4).map((el) => `address: ${cssPath(el)} → "${textOf(el)}"`));
  }
  if (missing.includes("floorplan")) {
    const FLOORPLAN = /floor ?plan|(^|[^a-z])(flp|fp)([^a-z]|$)/i; // "…/FLP_6Kcc_hd.jpg" is a common CDN naming
    const hits = parse(html)
      .querySelectorAll("img, a, source, [data-src]")
      .filter((el) => FLOORPLAN.test(["src", "href", "data-src", "alt", "title", "class", "srcset"].map((a) => el.getAttribute(a) ?? "").join(" ")));
    out.push(
      ...hits.slice(0, 4).map((el) => {
        const attr = ["src", "data-src", "href"].find((a) => el.getAttribute(a)) ?? "src";
        return `floorplan: ${cssPath(el)} [${attr}="${(el.getAttribute(attr) ?? "").slice(0, 120)}"]`;
      }),
    );
  }
  if (missing.includes("description")) {
    const long = els.filter((el) => textOf(el).length > 300);
    const inner = innermost(long).map((el) => (el.tagName === "P" && el.parentNode ? (el.parentNode as HTMLElement) : el));
    out.push(...[...new Set(inner)].slice(0, 3).map((el) => `description: ${cssPath(el)} → "${textOf(el).slice(0, 120)}…"`));
  }
  // JSON-LD: the paths where these values live, block by block (first item of any list only;
  // a block listing nearby schools shouldn't drown out the listing's own fields).
  const want = { price: /^price$/, address: /^(streetAddress|addressLocality|postalCode)$/, description: /^description$/ } as Record<string, RegExp>;
  const ld: Array<{ field: string; text: string; len: number }> = [];
  parse(html)
    .querySelectorAll('script[type="application/ld+json"]')
    .forEach((s, i) => {
      let data: unknown;
      try {
        data = JSON.parse(s.textContent);
      } catch {
        return;
      }
      const walk = (v: unknown, path: string[]) => {
        if (Array.isArray(v)) v.slice(0, 1).forEach((x, j) => walk(x, [...path, String(j)]));
        else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, [...path, k]);
        else
          for (const f of missing)
            if (want[f]?.test(path.at(-1) ?? "") && v != null && String(v).length)
              ld.push({ field: f, len: String(v).length, text: `${f}: JSON-LD block ${i + 1}, jsonPath "${path.join(".")}" → "${String(v).slice(0, 80)}"` });
      };
      walk(data, []);
    });
  for (const f of missing) {
    const mine = ld.filter((x) => x.field === f);
    if (f === "description") mine.sort((a, b) => b.len - a.len);
    out.push(...mine.slice(0, f === "address" ? 4 : 2).map((x) => x.text));
  }
  return out;
}

/** Find the listing links among all the links on a sales results page. Code groups the links
 *  by URL shape; the model only says which groups are listings for sale and what path they share.
 *  (It used to write a CSS selector from the first 20k characters of the page, which on most agent
 *  sites is all menus, so it guessed.) */
export async function learnPageIndex(env: Env, html: string, pageUrl: string): Promise<{ index: Spec["index"]; links: string[] } | undefined> {
  const links = pageLinks(html, pageUrl).filter((u) => !LETTINGS_URL.test(new URL(u).pathname) && !isPaginationOf(pageUrl, u) && u !== pageUrl);
  const paginate = pageLinks(html, pageUrl).some((u) => isPaginationOf(pageUrl, u));
  if (links.length < 2) return undefined;
  const groups = urlGroups(links, 3, 40);
  const res = (await askJson(
    env,
    `These are the links on the property sales results page ${pageUrl}, grouped by URL shape, with how many links of each kind and examples:\n${groups
      .map((g, i) => `[${i + 1}] ${g.count} links, e.g. ${g.examples.join(" , ")}`)
      .join("\n")}\n\nReturn {"groups": [numbers], "prefix": "/path/"}: the groups whose links each open the page of ONE residential property FOR SALE, and the URL path prefix that every such property page on this site starts with. Keep the prefix general: no town, county, area or street names in it. Leave out search, filter, sort, pagination, lettings, valuation, news and other pages. If no group is property pages, return {"groups": []}.`,
  ).catch(() => ({}))) as { groups?: unknown[]; prefix?: unknown };
  const chosen = (res.groups ?? []).map((n) => groups[Number(n) - 1]).filter((g) => g && specificShape(g.shape));
  if (!chosen.length) {
    const title = /<title[^>]*>([^<]*)/i.exec(html)?.[1]?.trim().slice(0, 80);
    console.log("learn: no listing links among", groups.length, "link groups on", pageUrl, `(${html.length} bytes, title ${JSON.stringify(title)})`,
      "| groups:", groups.slice(0, 8).map((g) => `${g.shape} (${g.count})`).join(" "), "| model:", JSON.stringify(res).slice(0, 200));
    return undefined;
  }
  const chosenShapes = new Set(chosen.map((g) => g.shape));
  const shapes = urlShapes(links);
  const listings = links.filter((u) => chosenShapes.has(shapes.get(u)!));
  const others = links.filter((u) => !chosenShapes.has(shapes.get(u)!));
  const linkPattern = listingPattern(listings, others, res.prefix, [...chosenShapes]);
  console.log("learn: page groups", chosen.map((g) => `${g.shape} (${g.count})`).join(" "), "prefix", JSON.stringify(res.prefix), "→", linkPattern, paginate ? "(paginated)" : "");
  if (!linkPattern) return undefined;
  return { index: { linkSelector: "a[href]", linkPattern, ...(paginate ? { paginate: true, maxPages: 10 } : {}) }, links: listings };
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
  if (!chosen.length) {
    console.log("learn: no sitemap group chosen | groups:", groups.slice(0, 10).map((g) => `${g.shape} (${g.count})`).join(" "), "| model:", JSON.stringify(res).slice(0, 200));
    return undefined;
  }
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
async function learnDataFields(env: Env, index: Spec["index"], urls: string[]): Promise<{ spec: Spec; score: number; floorplans: number } | undefined> {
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
  const samples = docs.map((d) => extractListing(jsonToHtml(JSON.stringify(d.json)), d.url, spec));
  return { spec, score: scoreSpec(samples), floorplans: samples.filter((x) => x.floorplan).length };
}

/** Does an existing platform spec already work for this agent? Any failure (e.g. its sitemap path
 *  doesn't exist on this domain) just means no, so the agent goes on to learn its own spec. */
export async function specWorksFor(env: Env, spec: Spec, searchUrl: string): Promise<boolean> {
  let links: string[];
  try {
    links = filterUrlsByArea(await collectLinks(spec, searchUrl, env.BROWSER), areaOutcodes(env.AREA_OUTCODES));
  } catch {
    return false;
  }
  if (links.length < 2) return false;
  const samples = [];
  for (const url of links.slice(0, 2)) {
    try {
      const p = await fetchListing(url, spec, env.BROWSER);
      samples.push(extractListing(p.doc, p.url, spec));
    } catch {
      /* counts as a miss */
    }
  }
  return samples.length >= 2 && scoreSpec(samples) >= 0.5;
}
