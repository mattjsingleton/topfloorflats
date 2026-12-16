// Extraction specs and the fixed interpreter that runs them.
//
// The LLM never writes code that we execute. It writes a Spec (plain JSON:
// CSS selectors, attribute names, regexes, JSON paths) and this interpreter
// applies it to a page. That keeps scraping logic safe, reviewable and easy
// to roll back, and works inside Workers where eval/new Function are blocked.

import { parse, type HTMLElement } from "node-html-parser";

export interface FieldRule {
  /** CSS selector. */
  selector: string;
  /** Attribute to read. "text" (default) = text content, "html" = inner HTML,
   *  "json" = parse the element's text as JSON and apply jsonPath. */
  attr?: string;
  /** Dotted path into parsed JSON, e.g. "props.pageProps.property.price". */
  jsonPath?: string;
  /** Optional regex; first capture group (or whole match) is kept. */
  regex?: string;
  /** Collect every match instead of the first. */
  all?: boolean;
}

export interface Spec {
  version: 1;
  /** How to find listing links: on the agent's sales index page, or in its sitemap. */
  index: {
    /** <a> elements on the sales index page that link to individual listings. */
    linkSelector?: string;
    /** For JavaScript-only index pages: a sitemap (path or URL) that lists the listing pages. */
    sitemap?: string;
    /** Optional regex the absolute URL must match, e.g. "/property/\\d+". Required with sitemap. */
    linkPattern?: string;
    /** Selector for the "next page" link, if paginated. */
    nextSelector?: string;
    /** Follow the index page's own pagination links (page 2, 3, ...), as far as robots.txt allows. */
    paginate?: boolean;
    /** The index page only shows its listings once JavaScript runs: render it in a browser. */
    render?: boolean;
    maxPages?: number;
  };
  /** Optional: read each listing from a JSON data URL instead of its HTML page, made by regex
   *  replacement on the listing URL (e.g. Gatsby's /page-data/<path>/page-data.json). Field rules
   *  then use selector "#data", attr "json" and a jsonPath. */
  dataUrl?: { find: string; replace: string };
  /** Listing pages only show their details once JavaScript runs: render each in a browser. */
  renderListings?: boolean;
  fields: Partial<Record<FieldName, FieldRule>>;
}

export type FieldName =
  | "title"
  | "price"
  | "address"
  | "bedrooms"
  | "description"
  | "features"
  | "floorplan"
  | "image"
  | "propertyType"
  | "status";

export interface Extracted {
  title?: string;
  price?: number;
  address?: string;
  postcode?: string;
  bedrooms?: number;
  description?: string;
  features?: string[];
  floorplan?: string;
  image?: string;
  propertyType?: string;
  status?: string;
}

const clean = (s: string) => s.replace(/\s+/g, " ").trim();

export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const key of path.replace(/\[(\d+)\]/g, ".$1").split(".").filter(Boolean)) {
    if (cur == null) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

function readRule(root: HTMLElement, rule: FieldRule, baseUrl: string): string[] {
  let nodes: HTMLElement[];
  try {
    // A json rule tries every match: pages often carry several JSON-LD blocks (one for the
    // listing, others for the local area or the agent), and the first isn't always the listing.
    nodes = rule.all || rule.attr === "json" ? root.querySelectorAll(rule.selector) : ([root.querySelector(rule.selector)].filter(Boolean) as HTMLElement[]);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const el of nodes) {
    let values: string[] = [];
    const attr = rule.attr ?? "text";
    if (attr === "text") values = [el.textContent];
    else if (attr === "html") values = [el.innerHTML];
    else if (attr === "json") {
      try {
        const v = getPath(JSON.parse(el.textContent), rule.jsonPath ?? "");
        if (Array.isArray(v)) values = v.map((x) => (typeof x === "string" ? x : JSON.stringify(x)));
        else if (v != null) values = [typeof v === "string" ? v : String(v)];
        // Rich-text fields in JSON often hold HTML ("<p>…</p>"): keep the text.
        values = values.map((x) => (/<\/?[a-z][^>]*>/i.test(x) ? parse(x).textContent : x));
      } catch {
        values = [];
      }
    } else {
      const v = el.getAttribute(attr);
      if (v) values = [v];
    }
    if (rule.attr === "json" && !rule.all && out.length) break;
    for (let v of values) {
      if (rule.regex) {
        try {
          const m = new RegExp(rule.regex, "i").exec(v);
          if (!m) continue;
          v = m[1] ?? m[0];
        } catch {
          continue;
        }
      }
      v = attr === "html" ? v : clean(v);
      if (["src", "href", "data-src", "data-href", "srcset"].includes(attr)) v = absolutise(v.split(/\s+/)[0], baseUrl);
      if (v) out.push(v);
    }
  }
  return out;
}

export function absolutise(href: string, base: string): string {
  try {
    return new URL(href, base).toString();
  } catch {
    return "";
  }
}

export const parsePrice = (s?: string): number | undefined => {
  if (!s) return undefined;
  const m = /£\s?([\d,]{4,})/.exec(s) ?? /([\d,]{5,})/.exec(s);
  if (!m) return undefined;
  const n = Number(m[1].replace(/,/g, ""));
  return Number.isFinite(n) && n > 10_000 ? n : undefined;
};

export const parseBedrooms = (s?: string): number | undefined => {
  if (!s) return undefined;
  if (/studio/i.test(s)) return 0;
  const m = /(\d+)\s*(?:bed|bedroom)/i.exec(s) ?? /^\s*(\d+)\s*$/.exec(s);
  return m ? Number(m[1]) : undefined;
};

const POSTCODE = /\b([A-Z]{1,2}\d[A-Z\d]?)(?:\s*(\d[A-Z]{2}))?\b/;
export const parsePostcode = (s?: string): string | undefined => {
  if (!s) return undefined;
  // Search from the end: addresses finish with the postcode.
  const parts = s.toUpperCase().split(",").reverse();
  for (const p of parts) {
    const m = POSTCODE.exec(p.trim());
    if (m) return m[2] ? `${m[1]} ${m[2]}` : m[1];
  }
  return undefined;
};

const FULL_POSTCODE = /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/i;
const NOT_A_LISTING = /\b(Organization|RealEstateAgent|LocalBusiness|Corporation|WebSite|WebPage|BreadcrumbList|Person|SiteNavigationElement)\b/;

/** A schema.org PostalAddress as one line, using the full postcode where the street only has
 *  the district ("Manor Road, Beckenham, BR3" + "BR3 5LE" → "Manor Road, Beckenham, BR3 5LE"). */
export function formatAddress(a: { streetAddress?: string; addressLocality?: string; postalCode?: string }): string | undefined {
  let street = (a.streetAddress ?? "").trim();
  const pc = (a.postalCode ?? "").trim().toUpperCase();
  const outcode = pc.split(/\s+/)[0];
  if (pc && outcode && new RegExp(`[,\\s]${outcode}$`, "i").test(street) && pc !== outcode) street = street.slice(0, -outcode.length).replace(/[,\s]+$/, "");
  const parts = [street];
  if (a.addressLocality && !street.toLowerCase().includes(a.addressLocality.toLowerCase())) parts.push(a.addressLocality);
  if (pc && !street.toUpperCase().includes(pc)) parts.push(pc);
  return parts.filter(Boolean).join(", ") || undefined;
}

/** Generic signals most agent sites expose regardless of template. */
function genericFallbacks(root: HTMLElement, baseUrl: string): Extracted {
  const out: Extracted = {};
  for (const s of root.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const data = JSON.parse(s.textContent);
      for (const item of Array.isArray(data) ? data : [data, ...(data["@graph"] ?? [])]) {
        if (!item || typeof item !== "object") continue;
        // The agent's own details (office address, logo) sit alongside the listing: skip them.
        if (NOT_A_LISTING.test([item["@type"]].flat().join(" "))) continue;
        // Offers come nested ("offers": {...}) or as their own @graph item ({"@type": "Offer"}).
        const offers = item.offers ?? item.offer ?? (item["@type"] === "Offer" ? item : undefined);
        const offer = Array.isArray(offers) ? offers[0] : offers;
        // The property itself may be nested (RealEstateListing → mainEntity, or offers → itemOffered).
        const thing = item.mainEntity ?? item.itemOffered ?? offer?.itemOffered ?? {};
        if (offer?.price && !out.price) out.price = parsePrice(String(offer.price));
        const addr = item.address ?? thing.address;
        if (addr) {
          const a = typeof addr === "string" ? addr : formatAddress(addr);
          // Pages can repeat the listing with more or less detail (Winkworth: "BR3", then "BR3 5JZ").
          if (a && (!out.address || (!FULL_POSTCODE.test(out.address) && FULL_POSTCODE.test(a)))) out.address = a;
        }
        // Several blocks may have a description ("Local area surrounding the property"): keep the longest.
        const desc = item.description ?? thing.description;
        if (desc && String(desc).length > (out.description?.length ?? 0)) out.description = clean(String(desc));
        const beds = thing.numberOfBedrooms ?? item.numberOfBedrooms ?? item.numberOfRooms;
        if (beds != null && out.bedrooms == null) out.bedrooms = Number(beds) || undefined;
        const media = [thing.subjectOf, item.subjectOf].flat().filter(Boolean) as Array<{ name?: string; contentUrl?: string }>;
        const plan = media.find((m) => /floor ?plan/i.test(m?.name ?? "") && m.contentUrl);
        if (plan && !out.floorplan) out.floorplan = absolutise(plan.contentUrl!, baseUrl);
      }
    } catch {
      /* ignore malformed JSON-LD */
    }
  }
  const og = (p: string) => root.querySelector(`meta[property="${p}"]`)?.getAttribute("content");
  out.image ??= og("og:image") ? absolutise(og("og:image")!, baseUrl) : undefined;
  out.title ??= og("og:title") ?? root.querySelector("title")?.textContent?.trim();
  out.description ??= og("og:description") ?? root.querySelector('meta[name="description"]')?.getAttribute("content") ?? undefined;
  return out;
}

/** A rule that hits a short element (say a "Description" heading) shouldn't beat a fuller fallback. */
const bestText = (rule?: string, fallback?: string) => (rule && (rule.length >= 80 || rule.length >= (fallback?.length ?? 0)) ? rule : fallback ?? rule);

export function extractListing(html: string, url: string, spec?: Spec): Extracted {
  const root = parse(html);
  const one = (f: FieldName) => (spec?.fields[f] ? readRule(root, spec.fields[f]!, url)[0] : undefined);
  const many = (f: FieldName) => (spec?.fields[f] ? readRule(root, { ...spec.fields[f]!, all: true }, url) : []);

  const fb = genericFallbacks(root, url);
  const priceText = one("price");
  // A rule that reads only the street ("Albemarle Road") loses the postcode the JSON-LD has.
  const ruleAddress = one("address");
  const address = ruleAddress && parsePostcode(ruleAddress) ? ruleAddress : fb.address && parsePostcode(fb.address) ? fb.address : ruleAddress ?? fb.address;
  const out: Extracted = {
    title: one("title") ?? fb.title,
    price: parsePrice(priceText) ?? fb.price,
    address,
    postcode: parsePostcode(address) ?? parsePostcode(one("title") ?? fb.title),
    bedrooms: parseBedrooms(one("bedrooms")) ?? fb.bedrooms,
    description: bestText(one("description"), fb.description),
    features: many("features"),
    floorplan: one("floorplan") ?? fb.floorplan,
    image: one("image") ?? fb.image,
    propertyType: one("propertyType"),
    status: one("status"),
  };
  if (out.bedrooms == null) out.bedrooms = parseBedrooms(out.title);
  return out;
}

export function extractIndexLinks(html: string, url: string, spec: Spec): { links: string[]; next?: string } {
  if (!spec.index.linkSelector) return { links: [] };
  const root = parse(html);
  const pattern = spec.index.linkPattern ? safeRegex(spec.index.linkPattern) : undefined;
  const links = new Set<string>();
  for (const href of readRule(root, { selector: spec.index.linkSelector, attr: "href", all: true }, url)) {
    if (!href.startsWith("http")) continue;
    if (pattern && !matchesLinkPattern(pattern, href)) continue;
    links.add(href.split("#")[0]);
  }
  const next = spec.index.nextSelector ? readRule(root, { selector: spec.index.nextSelector, attr: "href" }, url)[0] : undefined;
  return { links: [...links], next };
}

/** linkPattern may be written for the whole URL or just its path ("^/property-for-sale/"): accept either. */
export function matchesLinkPattern(pattern: RegExp, url: string): boolean {
  if (pattern.test(url)) return true;
  try {
    const u = new URL(url);
    return pattern.test(u.pathname + u.search);
  } catch {
    return false;
  }
}

export function safeRegex(s?: string): RegExp | undefined {
  if (!s) return undefined;
  try {
    return new RegExp(s, "i");
  } catch {
    return undefined;
  }
}

// Includes schema.org availability values, which some agents use as the status
// (Winkworth shows "Under Offer" and marks it LimitedAvailability).
const OFF_MARKET = /\b(sold|sale agreed|under offer|stc|sstc|reserved|withdrawn|exchanged|completed|to let|let agreed|let|LimitedAvailability|SoldOut|OutOfStock|Discontinued)\b/i;

/** Is a listing with this status text still on the market for sale? No status counts as yes. */
export const isForSale = (status?: string) => !status || !OFF_MARKET.test(status);

/** Which core fields a sample is missing, for learner diagnostics. */
export function missingCore(x: Extracted): string[] {
  return [!x.price && "price", !x.address && "address", (x.description?.length ?? 0) <= 80 && "description"].filter(Boolean) as string[];
}

/** A spec is good enough if most sample pages yield the core fields. */
export function scoreSpec(samples: Extracted[]): number {
  if (!samples.length) return 0;
  const ok = samples.filter((s) => s.price && s.address && (s.description?.length ?? 0) > 80).length;
  return ok / samples.length;
}

export function isSpec(x: unknown): x is Spec {
  const s = x as Spec;
  return !!s && typeof s === "object" && !!(s.index?.linkSelector || s.index?.sitemap) && typeof s.fields === "object";
}

/** The JSON data URL for a listing, if the spec reads listings from JSON. */
export function toDataUrl(url: string, spec?: Spec): string | undefined {
  if (!spec?.dataUrl) return undefined;
  const re = safeRegex(spec.dataUrl.find);
  if (!re || !re.test(url)) return undefined;
  return url.replace(re, spec.dataUrl.replace);
}

/** Gatsby keeps each page's data at /page-data/<path>/page-data.json. */
export const GATSBY_PAGE_DATA = { find: "^(https?://[^/]+)(/.*?)/?$", replace: "$1/page-data$2/page-data.json" };
export const isGatsby = (html: string) => /window\.pagePath\s*=|id="___gatsby"/.test(html);

/** Wrap a JSON document so the interpreter can read it with { selector: "#data", attr: "json" }. */
export function jsonToHtml(json: string): string {
  return `<html><body><script type="application/json" id="data">${json.replace(/</g, "\\u003c")}</script></body></html>`;
}

/** Data-mode rules only need a jsonPath; fill in the selector and attr. */
export function normaliseDataFields(fields: Spec["fields"]): Spec["fields"] {
  const out: Spec["fields"] = {};
  for (const [k, r] of Object.entries(fields ?? {}) as Array<[FieldName, FieldRule]>) {
    if (r?.jsonPath) out[k] = { ...r, selector: "#data", attr: "json" };
  }
  return out;
}

/** Shrink a JSON document for an LLM prompt: drop empty values, shorten long strings and arrays. */
export function slimJson(v: unknown): unknown {
  if (Array.isArray(v)) return v.length > 4 ? [...v.slice(0, 3).map(slimJson), `…${v.length - 3} more`] : v.map(slimJson);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v)
        .filter(([, x]) => x !== null && x !== "" && !(Array.isArray(x) && !x.length))
        .map(([k, x]) => [k, slimJson(x)]),
    );
  }
  if (typeof v === "string" && v.length > 300) return v.slice(0, 300) + "…";
  return v;
}

const KEEP_ATTRS = new Set(["id", "class", "href", "src", "data-src", "content", "property", "name", "itemprop", "type", "alt"]);
const CHROME = /cookie|newsletter|modal|popup|mega-?menu|off-?canvas|share|social/i;

/** Shrink a page for an LLM prompt, keeping what extraction rules can target: the JSON data
 *  scripts (JSON-LD, __NEXT_DATA__) and the main content, minus site chrome (nav, header,
 *  footer, forms, cookie banners) and attributes a selector wouldn't use. Agent pages are
 *  often 200 KB–1 MB, and a plain cut used to leave the model only menus. */
export function slimHtml(html: string, maxChars = 24_000): string {
  const root = parse(html, { comment: false });
  const data = root
    .querySelectorAll("script")
    .filter((el) => (el.getAttribute("type") ?? "").includes("json") || el.getAttribute("id") === "__NEXT_DATA__")
    .map((el) => {
      const t = el.textContent.length > 6000 ? el.textContent.slice(0, 6000) + "…" : el.textContent;
      return `<script type="${el.getAttribute("type") ?? ""}"${el.getAttribute("id") ? ` id="${el.getAttribute("id")}"` : ""}>${t}</script>`;
    });
  const meta = root.querySelectorAll('meta[property^="og:"], title').map((el) => el.toString());

  // Prefer <main>, then role=main, then the biggest <article> (menus and footers have small ones).
  const articles = root.querySelectorAll("article").sort((x, y) => y.textContent.length - x.textContent.length);
  const main = root.querySelector("main") ?? root.querySelector("[role=main]") ?? articles[0] ?? null;
  const body = main ?? root.querySelector("body") ?? root;
  if (!main) for (const el of body.querySelectorAll("header, footer, nav, aside")) el.remove();
  for (const el of body.querySelectorAll("script, style, svg, noscript, iframe, link, form, select, button, input, textarea, template, source, nav")) el.remove();
  for (const el of body.querySelectorAll("*")) {
    if (CHROME.test(`${el.getAttribute("id") ?? ""} ${el.getAttribute("class") ?? ""}`) && !el.querySelector("h1")) {
      el.remove();
      continue;
    }
    for (const name of Object.keys(el.attributes)) {
      if (!KEEP_ATTRS.has(name.toLowerCase())) el.removeAttribute(name);
    }
    const cls = el.getAttribute("class");
    if (cls && cls.split(/\s+/).length > 3) el.setAttribute("class", cls.split(/\s+/).slice(0, 3).join(" "));
  }
  return [...meta, ...data, body.toString()].join(" ").replace(/\s+/g, " ").slice(0, maxChars);
}
