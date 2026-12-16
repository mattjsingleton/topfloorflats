// Finding an agent's listing URLs and fetching each listing, as a spec describes:
// from the sales index page, or from the site's sitemap when the index page is
// drawn by JavaScript; and from each listing's HTML, or its JSON data URL.

import { parse } from "node-html-parser";
import type { BrowserWorker } from "@cloudflare/puppeteer";
import { Blocked, politeFetch, robotsSitemaps } from "./fetcher";
import { renderPage } from "./render";
import { extractIndexLinks, jsonToHtml, matchesLinkPattern, safeRegex, toDataUrl, type Spec } from "./spec";

const MAX_CHILD_SITEMAPS = 10;

/** <loc> entries of a sitemap: page URLs, or child sitemaps if it is a sitemap index. */
export function sitemapEntries(xml: string): { urls: string[]; sitemaps: string[] } {
  const loc = (block: string) =>
    [...xml.matchAll(new RegExp(`<${block}\\b[^>]*>[\\s\\S]*?<loc>\\s*(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?\\s*</loc>`, "gi"))].map((m) =>
      m[1].replace(/&amp;/g, "&").trim(),
    );
  return { urls: loc("url"), sitemaps: loc("sitemap") };
}

/** Every page URL in a sitemap, following a sitemap index one level down. Each URL notes which sitemap listed it. */
export async function readSitemap(url: string): Promise<Array<{ url: string; from: string }>> {
  const { html: xml } = await politeFetch(url);
  const { urls, sitemaps } = sitemapEntries(xml);
  const out = urls.map((u) => ({ url: u, from: url }));
  for (const child of sitemaps.slice(0, MAX_CHILD_SITEMAPS)) {
    try {
      const { html } = await politeFetch(child);
      out.push(...sitemapEntries(html).urls.map((u) => ({ url: u, from: child })));
    } catch {
      /* skip a broken child sitemap */
    }
  }
  return out;
}

/** The sitemaps a site advertises in robots.txt, else the conventional /sitemap.xml. */
export async function siteSitemaps(origin: string): Promise<string[]> {
  const listed = await robotsSitemaps(origin);
  return listed.length ? listed : [`${origin}/sitemap.xml`];
}

const OUTCODE = /^[a-z]{1,2}\d[a-z\d]?$/;
const pathTokens = (u: string) => {
  try {
    return new URL(u).pathname.toLowerCase().split(/[^a-z0-9]+/);
  } catch {
    return [];
  }
};

/** Keep listing URLs in our postcode districts, when the site puts the district in its URLs
 *  (e.g. ".../copers-cope-road-beckenham-br3/2389/"). Saves fetching a national site's every listing.
 *  If most URLs carry no district, keep them all: processListing checks the postcode after fetching. */
export function filterUrlsByArea(urls: string[], outcodes: string[]): string[] {
  const want = new Set(outcodes.map((o) => o.trim().toLowerCase()).filter(Boolean));
  if (!want.size) return urls;
  const withDistrict = urls.filter((u) => pathTokens(u).some((t) => OUTCODE.test(t)));
  if (withDistrict.length < urls.length / 2) return urls;
  return urls.filter((u) => pathTokens(u).some((t) => want.has(t)));
}

/** Does this text name one of the area's towns? For listings that give no postcode. */
export function townInArea(text: string, towns?: string): boolean {
  const names = (towns ?? "").split(",").map((t) => t.trim()).filter(Boolean);
  return names.some((t) => new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")}\\b`, "i").test(text));
}

export const areaOutcodes = (s: string) =>
  s
    .split(",")
    .map((x) => x.trim().toUpperCase())
    .filter(Boolean);

/** More different values than this at one position, under the same parent, means the position varies.
 *  The last segment is usually a slug ("manor-road"), so a few siblings are enough there. */
const MANY_VALUES = 20;
const MANY_LAST_VALUES = 3;

// Each URL's "shape", with the path segments that vary from page to page as "*":
// "/property-for-sale/1-bed-flat-br3/2389/" has the shape "/property-for-sale/*/*".
// A segment varies if it has a digit, is a long slug at the end of the path, or is one of
// many different values at its position under the same parent (street names in search URLs).
export function urlShapes(urls: string[]): Map<string, string> {
  const parsed = urls.flatMap((u) => {
    try {
      const url = new URL(u);
      return [{ u, segs: url.pathname.split("/").filter(Boolean), query: !!url.search, shape: [] as string[] }];
    } catch {
      return [];
    }
  });
  const depth = Math.max(0, ...parsed.map((p) => p.segs.length));
  for (let d = 0; d < depth; d++) {
    const values = new Map<string, Set<string>>();
    for (const p of parsed) {
      if (d >= p.segs.length) continue;
      const parent = p.shape.join("/");
      if (!values.has(parent)) values.set(parent, new Set());
      values.get(parent)!.add(p.segs[d]);
    }
    for (const p of parsed) {
      if (d >= p.segs.length) continue;
      const seg = p.segs[d];
      const isLast = d === p.segs.length - 1;
      const siblings = values.get(p.shape.join("/"))!.size;
      // Top-level sections ("/property-for-sale", "/about", ...) are fixed however many a site has.
      const many = d > 0 && (siblings > MANY_VALUES || (isLast && siblings >= MANY_LAST_VALUES));
      const varies = /\d/.test(seg) || seg.length > 40 || many || (d > 0 && isLast && (seg.match(/-/g)?.length ?? 0) >= 3);
      p.shape.push(varies ? "*" : seg);
    }
  }
  return new Map(parsed.map((p) => [p.u, "/" + p.shape.join("/") + (p.query ? "?*" : "")]));
}

export const urlShape = (u: string) => urlShapes([u]).get(u);

/** URLs grouped by shape, biggest groups first, with a couple of examples each, for an LLM to classify. */
export function urlGroups(urls: string[], perGroup = 2, maxGroups = 40): Array<{ shape: string; count: number; examples: string[] }> {
  const groups = new Map<string, { shape: string; count: number; examples: string[] }>();
  for (const [u, shape] of urlShapes(urls)) {
    const g = groups.get(shape) ?? { shape, count: 0, examples: [] };
    g.count++;
    if (g.examples.length < perGroup) g.examples.push(u);
    groups.set(shape, g);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count).slice(0, maxGroups);
}

/** Every same-host link on a page, absolute and without fragments. */
export function pageLinks(html: string, pageUrl: string): string[] {
  const host = new URL(pageUrl).hostname;
  const out = new Set<string>();
  for (const a of parse(html).querySelectorAll("a[href]")) {
    try {
      const u = new URL(a.getAttribute("href")!, pageUrl);
      if (u.hostname === host && u.protocol.startsWith("http")) out.add(u.toString().split("#")[0]);
    } catch {
      /* not a URL */
    }
  }
  return [...out];
}

const PAGE_PATH = /\/(?:page[/-]?\d+|\d+\.html?)\/?$/i;
const PAGE_PARAM = /^(page|p|pg|pagenum|pagenumber|pageindex|start|offset)$/i;

/** Is this link another page of the same results ("/page/2", "?page=2", "/2.html")? */
export function isPaginationOf(searchUrl: string, link: string): boolean {
  let a: URL, b: URL;
  try {
    a = new URL(searchUrl);
    b = new URL(link);
  } catch {
    return false;
  }
  if (a.host !== b.host || a.toString() === b.toString()) return false;
  const base = (p: string) => p.replace(PAGE_PATH, "").replace(/\/$/, "");
  if (base(a.pathname) !== base(b.pathname)) return false;
  const differing = [...new Set([...a.searchParams.keys(), ...b.searchParams.keys()])].filter((k) => a.searchParams.get(k) !== b.searchParams.get(k));
  const pathPaged = PAGE_PATH.test(b.pathname) && b.pathname !== a.pathname;
  if (pathPaged) return differing.every((k) => PAGE_PARAM.test(k));
  return differing.length === 1 && PAGE_PARAM.test(differing[0]) && /^\d+$/.test(b.searchParams.get(differing[0]) ?? "");
}

/** A regex for listing URLs from a shared path prefix ("/property-for-sale/"): anything under it. */
export function prefixPattern(prefix: string): string {
  return `^${prefix.replace(/[.+?^${}()|[\]\\]/g, "\\$&")}[^?#]+`;
}

/** A linkPattern for the chosen listing links that matches all of them and none of the page's
 *  other links. Tries the model's suggested prefix (most general), then their common prefix, then
 *  their exact shapes. */
export function listingPattern(listings: string[], others: string[], suggested: unknown, shapes: string[]): string | undefined {
  const candidates: string[] = [];
  if (typeof suggested === "string" && suggested.trim()) {
    try {
      let p = new URL(suggested.trim(), "https://x.invalid").pathname;
      if (!p.endsWith("/")) p += "/";
      if (p.split("/").some(Boolean)) candidates.push(prefixPattern(p));
    } catch {
      /* not a path */
    }
  }
  const common = commonPrefix(listings);
  if (common) candidates.push(prefixPattern(common));
  const exact = shapes.filter(specificShape).map(shapeRegex);
  if (exact.length) candidates.push(exact.join("|"));
  for (const c of candidates) {
    const re = safeRegex(c);
    if (re && listings.every((u) => matchesLinkPattern(re, u)) && !others.some((u) => matchesLinkPattern(re, u))) return c;
  }
  return undefined;
}

/** The path prefix (whole segments) that the given listing URLs share, if any. */
export function commonPrefix(urls: string[]): string | undefined {
  const paths = urls.map((u) => new URL(u).pathname.split("/").filter(Boolean));
  if (!paths.length) return undefined;
  const common: string[] = [];
  for (let i = 0; ; i++) {
    const seg = paths[0][i];
    // Stop before any listing's last segment: the prefix must leave something after it.
    if (seg === undefined || paths.some((p) => p[i] !== seg || i >= p.length - 1)) break;
    common.push(seg);
  }
  return common.length ? `/${common.join("/")}/` : undefined;
}

/** URL words that mark lettings pages. We only list homes for sale, whatever a model picks. */
export const LETTINGS_URL = /(^|[^a-z])(rent|rental|rentals|letting|lettings|let|to-let|tolet)([^a-z]|$)/i;

// A shape with no fixed path segment, like "/*/*", would match almost any page, so it can't define listings.
export const specificShape = (shape: string) => shape.split(/[/?]/).some((seg) => seg && seg !== "*");

/** A path regex matching every URL of a shape. */
export function shapeRegex(shape: string): string {
  const [path, query] = shape.split("?");
  const body = path
    .split("/")
    .filter(Boolean)
    .map((seg) => (seg === "*" ? "[^/]+" : seg.replace(/[.+?^${}()|[\]\\]/g, "\\$&")))
    .join("/");
  return `^/${body}/?${query !== undefined ? "\\?.*" : ""}$`;
}

/** Listing URLs for an agent, from its index page(s) or its sitemap, as the spec says. Never lettings pages. */
export async function collectLinks(spec: Spec, searchUrl: string, browser?: BrowserWorker): Promise<string[]> {
  const isLetting = (u: string) => {
    try {
      return LETTINGS_URL.test(new URL(u).pathname);
    } catch {
      return true;
    }
  };
  return (await collectAllLinks(spec, searchUrl, browser)).filter((u) => !isLetting(u));
}

async function collectAllLinks(spec: Spec, searchUrl: string, browser?: BrowserWorker): Promise<string[]> {
  const get = (u: string) => (spec.index.render ? renderPage(browser, u) : politeFetch(u));
  const links = new Set<string>();
  if (spec.index.sitemap) {
    const pattern = safeRegex(spec.index.linkPattern);
    const host = new URL(searchUrl).hostname;
    for (const { url } of await readSitemap(new URL(spec.index.sitemap, searchUrl).toString())) {
      try {
        if (new URL(url).hostname === host && (!pattern || matchesLinkPattern(pattern, url))) links.add(url.split("#")[0]);
      } catch {
        /* not a URL */
      }
    }
    return [...links];
  }
  const maxPages = Math.min(spec.index.maxPages ?? 5, 10);
  if (spec.index.paginate) {
    // Walk the results' own page links, breadth first. robots.txt may forbid some (Winkworth
    // disallows "&pageIndex="): those are skipped, not fatal.
    const queue = [searchUrl];
    const seen = new Set(queue);
    for (let n = 0; queue.length && n < maxPages; n++) {
      const page = queue.shift()!;
      let fetched: { html: string; finalUrl: string };
      try {
        fetched = await get(page);
      } catch (e) {
        if (page === searchUrl) throw e;
        if (e instanceof Blocked) continue;
        continue;
      }
      extractIndexLinks(fetched.html, fetched.finalUrl, spec).links.forEach((l) => links.add(l));
      for (const l of pageLinks(fetched.html, fetched.finalUrl)) {
        if (!seen.has(l) && isPaginationOf(searchUrl, l)) {
          seen.add(l);
          queue.push(l);
        }
      }
    }
    return [...links];
  }
  let page: string | undefined = searchUrl;
  for (let i = 0; page && i < maxPages; i++) {
    const { html, finalUrl } = await get(page);
    const res = extractIndexLinks(html, finalUrl, spec);
    res.links.forEach((l) => links.add(l));
    page = res.next && res.next !== page ? res.next : undefined;
  }
  return [...links];
}

/** A listing as a document the spec's field rules can read: its HTML, or its JSON data wrapped as #data. */
export async function fetchListing(url: string, spec?: Spec, browser?: BrowserWorker): Promise<{ doc: string; url: string }> {
  if (spec?.renderListings) {
    const { html, finalUrl } = await renderPage(browser, url);
    return { doc: html, url: finalUrl };
  }
  const dataUrl = toDataUrl(url, spec);
  if (dataUrl) {
    const { html } = await politeFetch(dataUrl);
    return { doc: jsonToHtml(html), url };
  }
  const { html, finalUrl } = await politeFetch(url);
  return { doc: html, url: finalUrl };
}
