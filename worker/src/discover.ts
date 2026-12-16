// Finding an agent's listing URLs and fetching each listing, as a spec describes:
// from the sales index page, or from the site's sitemap when the index page is
// drawn by JavaScript; and from each listing's HTML, or its JSON data URL.

import { politeFetch, robotsSitemaps } from "./fetcher";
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

export const areaOutcodes = (s: string) =>
  s
    .split(",")
    .map((x) => x.trim().toUpperCase())
    .filter(Boolean);

/** More different values than this at one position, under the same parent, means the position varies. */
const MANY_VALUES = 20;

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
      const varies = /\d/.test(seg) || seg.length > 40 || (isLast && (seg.match(/-/g)?.length ?? 0) >= 3) || values.get(p.shape.join("/"))!.size > MANY_VALUES;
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
export async function collectLinks(spec: Spec, searchUrl: string): Promise<string[]> {
  const isLetting = (u: string) => {
    try {
      return LETTINGS_URL.test(new URL(u).pathname);
    } catch {
      return true;
    }
  };
  return (await collectAllLinks(spec, searchUrl)).filter((u) => !isLetting(u));
}

async function collectAllLinks(spec: Spec, searchUrl: string): Promise<string[]> {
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
  let page: string | undefined = searchUrl;
  for (let i = 0; page && i < Math.min(spec.index.maxPages ?? 5, 10); i++) {
    const { html, finalUrl } = await politeFetch(page);
    const res = extractIndexLinks(html, finalUrl, spec);
    res.links.forEach((l) => links.add(l));
    page = res.next && res.next !== page ? res.next : undefined;
  }
  return [...links];
}

/** A listing as a document the spec's field rules can read: its HTML, or its JSON data wrapped as #data. */
export async function fetchListing(url: string, spec?: Spec): Promise<{ doc: string; url: string }> {
  const dataUrl = toDataUrl(url, spec);
  if (dataUrl) {
    const { html } = await politeFetch(dataUrl);
    return { doc: jsonToHtml(html), url };
  }
  const { html, finalUrl } = await politeFetch(url);
  return { doc: html, url: finalUrl };
}
