import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LETTINGS_URL,
  collectLinks,
  commonPrefix,
  fetchListing,
  filterUrlsByArea,
  isPaginationOf,
  listingPattern,
  pageLinks,
  shapeRegex,
  sitemapEntries,
  specificShape,
  townInArea,
  urlGroups,
  urlShape,
  urlShapes,
} from "../src/discover";
import { matchesLinkPattern } from "../src/spec";
import { GATSBY_PAGE_DATA, extractListing, scoreSpec, type Spec } from "../src/spec";
import { GATSBY_ORIGIN, GATSBY_SITE, PLAIN_ORIGIN, PLAIN_SITE, fakeFetch } from "./fixtures";

afterEach(() => vi.unstubAllGlobals());

describe("sitemaps", () => {
  it("reads page URLs and child sitemaps", () => {
    const idx = sitemapEntries(`<sitemapindex><sitemap><loc>https://a.example/s1.xml</loc><lastmod>2026-01-01</lastmod></sitemap></sitemapindex>`);
    expect(idx).toEqual({ urls: [], sitemaps: ["https://a.example/s1.xml"] });
    const set = sitemapEntries(`<urlset><url><loc> https://a.example/p?a=1&amp;b=2 </loc></url><url><loc><![CDATA[https://a.example/q]]></loc></url></urlset>`);
    expect(set.urls).toEqual(["https://a.example/p?a=1&b=2", "https://a.example/q"]);
  });

  it("collects listing links from a sitemap index, on the agent's own domain", async () => {
    const f = fakeFetch({ [GATSBY_ORIGIN]: GATSBY_SITE });
    vi.stubGlobal("fetch", f.fn);
    const spec: Spec = { version: 1, index: { sitemap: "/sitemap.xml", linkPattern: "^https?://[^/]+/property-for-sale/" }, fields: {} };
    const links = await collectLinks(spec, `${GATSBY_ORIGIN}/property/for-sale/in-london/`);
    expect(links).toHaveLength(3);
    expect(links.every((l) => l.includes("/property-for-sale/"))).toBe(true);
    // Even a pattern that also takes in lettings never yields them.
    const loose: Spec = { version: 1, index: { sitemap: "/sitemap-pages.xml", linkPattern: "/property-" }, fields: {} };
    const all = await collectLinks(loose, `${GATSBY_ORIGIN}/property/for-sale/in-london/`);
    expect(all.some((l) => l.includes("to-rent"))).toBe(false);
    expect(all).toHaveLength(3);
  });
});

describe("area filter on URLs", () => {
  const urls = [
    "https://a.example/property-for-sale/1-bed-flat-copers-cope-road-beckenham-br3/2389/",
    "https://a.example/property-for-sale/2-bed-flat-drummond-road-croydon-cr0/2390/",
    "https://a.example/property-for-sale/1-bed-flat-high-street-penge-se20-103738/",
  ];
  it("keeps our districts when the URLs carry them", () => {
    expect(filterUrlsByArea(urls, ["BR3", "SE20"])).toEqual([urls[0], urls[2]]);
    // BR3 must not match BR30-style tokens or substrings.
    expect(filterUrlsByArea(["https://a.example/x-br30/1/", "https://a.example/y-abr3/2/", "https://a.example/z-br3/3/"], ["BR3"])).toEqual(["https://a.example/z-br3/3/"]);
  });
  it("keeps everything when URLs don't name districts", () => {
    const plain = ["https://a.example/property/1", "https://a.example/property/2"];
    expect(filterUrlsByArea(plain, ["BR3"])).toEqual(plain);
    expect(filterUrlsByArea(urls, [])).toEqual(urls);
  });
});

describe("URL shapes", () => {
  const BB = "https://www.blackandblanc.co.uk";
  it("groups same-shaped URLs, biggest first", () => {
    const listings = [
      `${BB}/property-for-sale/1-bedroom-apartment-for-sale-in-copers-cope-road-beckenham-br3/2389/`,
      `${BB}/property-for-sale/3-bedroom-house-for-sale-in-turnpike-link-croydon-cr0/2401/`,
      `${BB}/property-for-sale/studio-apartment-for-sale-in-high-street-penge-london/2402/`, // no digit in the slug
    ];
    const roads = [...Array(25)].map((_, i) => `${BB}/property/for-sale/in-road-${String.fromCharCode(97 + i)}/type-house/`);
    const other = [`${BB}/new-home-for-sale/4-bedroom-house-for-sale-in-beaufort-drive-b36/3/`, `${BB}/about/our-team/`, `${BB}/`];
    const shapes = urlShapes([...listings, ...roads, ...other]);
    expect(shapes.get(listings[0])).toBe("/property-for-sale/*/*");
    expect(shapes.get(listings[2])).toBe("/property-for-sale/*/*");
    // 25 different road names under /property/for-sale/: that position varies.
    expect(shapes.get(roads[0])).toBe("/property/for-sale/*/type-house");
    // A hyphenated section name that doesn't vary stays literal.
    expect(shapes.get(other[0])).toBe("/new-home-for-sale/*/*");
    expect(urlShape("https://a.example/property-details.aspx?id=12")).toBe("/property-details.aspx?*");
    const g = urlGroups([...listings, ...roads, ...other]);
    expect(g[0]).toEqual({ shape: "/property/for-sale/*/type-house", count: 25, examples: roads.slice(0, 2) });
    expect(g[1]).toEqual({ shape: "/property-for-sale/*/*", count: 3, examples: listings.slice(0, 2) });
  });
  it("spots lettings URLs but not sale ones", () => {
    for (const shape of ["/property-to-rent/*/*", "/lettings/*", "/properties/letting/*/*/*", "/to-let/*", "/rentals/*"]) expect(LETTINGS_URL.test(shape)).toBe(true);
    for (const shape of ["/property-for-sale/*/*", "/properties/sale/*/*/*", "/new-home-for-sale/*/*", "/parent-road/*", "/rentonbury-close/*"]) expect(LETTINGS_URL.test(shape)).toBe(false);
  });
  it("refuses shapes with no fixed segment", () => {
    expect(specificShape("/property-for-sale/*/*")).toBe(true);
    expect(specificShape("/*/*/*")).toBe(false);
    expect(specificShape("/")).toBe(false);
    expect(specificShape("/*?*")).toBe(false);
  });
  it("turns a shape into a regex that matches exactly that shape", () => {
    const re = new RegExp(shapeRegex("/property-for-sale/*/*"));
    expect(matchesLinkPattern(re, `${BB}/property-for-sale/1-bed-br3/2389/`)).toBe(true);
    expect(matchesLinkPattern(re, `${BB}/property-for-sale/1-bed-br3/2389`)).toBe(true);
    expect(matchesLinkPattern(re, `${BB}/property-for-sale/1-bed-br3/2389/photos/`)).toBe(false);
    expect(matchesLinkPattern(re, `${BB}/property-to-rent/1-bed-br3/2389/`)).toBe(false);
    const q = new RegExp(shapeRegex("/property-details.aspx?*"));
    expect(matchesLinkPattern(q, "https://a.example/property-details.aspx?id=12")).toBe(true);
    expect(matchesLinkPattern(q, "https://a.example/property-detailsXaspx?id=12")).toBe(false);
  });
});

describe("listings read from page data", () => {
  it("fetches the JSON data URL and extracts fields from it", async () => {
    vi.stubGlobal("fetch", fakeFetch({ [GATSBY_ORIGIN]: GATSBY_SITE }).fn);
    const spec: Spec = {
      version: 1,
      index: { sitemap: "/sitemap-pages.xml", linkPattern: "/property-for-sale/" },
      dataUrl: GATSBY_PAGE_DATA,
      fields: {
        price: { selector: "#data", attr: "json", jsonPath: "result.data.strapiProperty.price" },
        address: { selector: "#data", attr: "json", jsonPath: "result.data.strapiProperty.display_address" },
        description: { selector: "#data", attr: "json", jsonPath: "result.data.strapiProperty.description.data.description" },
        features: { selector: "#data", attr: "json", jsonPath: "result.data.strapiProperty.accommodation_summary.strapi_json_value", all: true },
        floorplan: { selector: "#data", attr: "json", jsonPath: "result.data.strapiProperty.floorplan.strapi_json_value[0].srcUrl" },
      },
    };
    const url = `${GATSBY_ORIGIN}/property-for-sale/1-bedroom-apartment-for-sale-in-albemarle-road-beckenham-br3/101/`;
    const page = await fetchListing(url, spec);
    expect(page.url).toBe(url); // links stay pointed at the agent's page, not the data file
    const x = extractListing(page.doc, page.url, spec);
    expect(x.price).toBe(265000);
    expect(x.postcode).toBe("BR3");
    expect(x.features).toEqual(["One Bedroom Top Floor Flat", "Balcony", "Garage"]);
    expect(x.description).toMatch(/^A well-proportioned one bedroom top floor apartment/); // <p> stripped
    expect(x.floorplan).toBe("https://cdn.example/fp/101_FLP.jpg");
    expect(scoreSpec([x])).toBe(1);
  });
});

describe("index pages", () => {
  it("collects same-host links without fragments", () => {
    const html = `<a href="/p/1#photos">a</a><a href="https://a.example/p/1">b</a><a href="https://other.example/x">c</a><a href="mailto:x@a.example">d</a>`;
    expect(pageLinks(html, "https://a.example/sales/")).toEqual(["https://a.example/p/1"]);
  });

  it("recognises pagination of the same results", () => {
    const s = "https://a.example/properties/for-sale/in-beckenham";
    expect(isPaginationOf(s, "https://a.example/properties/for-sale/in-beckenham/page/2")).toBe(true);
    expect(isPaginationOf("https://a.example/search/?instruction_type=Sale&address_keyword=Beckenham", "https://a.example/search/2.html?instruction_type=Sale&address_keyword=Beckenham")).toBe(true);
    expect(isPaginationOf("https://a.example/search.aspx?listingtype=5&area=Beckenham", "https://a.example/search.aspx?listingtype=5&area=Beckenham&page=2")).toBe(true);
    expect(isPaginationOf("https://a.example/search.aspx?listingtype=5&area=Beckenham", "https://a.example/search.aspx?listingtype=6&area=Beckenham")).toBe(false); // lettings, not page 2
    expect(isPaginationOf(s, "https://a.example/properties/for-sale/in-bromley")).toBe(false);
    expect(isPaginationOf(s, s)).toBe(false);
  });

  it("builds a listing pattern that matches the listings and nothing else on the page", () => {
    const listings = [
      "https://p.example/Property/Residential/for-sale/Kent/Beckenham/95-Rectory-Road/Montague-Lodge/28689082.aspx",
      "https://p.example/Property/Residential/for-sale/Kent/Bromley/Hayes/Forge-Close/27672678.aspx",
    ];
    const others = ["https://p.example/search.aspx?listingtype=5&area=Beckenham", "https://p.example/Property/Residential/to-let/Kent/Bromley/x/1.aspx", "https://p.example/valuation"];
    // The model's general prefix wins over the common one, which would wrongly fix the county ("Kent").
    expect(commonPrefix(listings)).toBe("/Property/Residential/for-sale/Kent/");
    const p = listingPattern(listings, others, "/Property/Residential/for-sale/", []);
    expect(p).toBe("^/Property/Residential/for-sale/[^?#]+");
    // A prefix that would also catch other links on the page is refused, falling back to the common prefix.
    expect(listingPattern(listings, others, "/Property/", [])).toBe("^/Property/Residential/for-sale/Kent/[^?#]+");
    // A suggestion that doesn't cover every listing is refused too.
    expect(listingPattern(listings, others, "/Property/Residential/for-sale/Kent/Beckenham/", [])).toBe("^/Property/Residential/for-sale/Kent/[^?#]+");
    expect(listingPattern(listings, others, "/", [])).toBe("^/Property/Residential/for-sale/Kent/[^?#]+");
  });

  it("follows pagination as far as robots.txt allows", async () => {
    vi.stubGlobal("fetch", fakeFetch({ [PLAIN_ORIGIN]: PLAIN_SITE }).fn);
    const spec: Spec = { version: 1, index: { linkSelector: "a[href]", linkPattern: "^/property/[^?#]+", paginate: true, maxPages: 10 }, fields: {} };
    const links = await collectLinks(spec, `${PLAIN_ORIGIN}/sales/`);
    // Page 3 is disallowed by robots.txt; the lettings link on page 1 is dropped.
    expect(links.sort()).toEqual([`${PLAIN_ORIGIN}/property/1/manor-road`, `${PLAIN_ORIGIN}/property/2/foxgrove-road`, `${PLAIN_ORIGIN}/property/3/hayne-road`]);
  });
});

describe("town fallback for listings without a postcode", () => {
  const towns = "Beckenham,Penge,Elmers End,Park Langley";
  it("matches whole town names only", () => {
    expect(townInArea("Beckenham, 2 bedroom, Maisonette", towns)).toBe(true);
    expect(townInArea("Elmers  End Road", towns)).toBe(true);
    expect(townInArea("Bromley, 3 bedroom, House", towns)).toBe(false);
    expect(townInArea("Pengeworth Road", towns)).toBe(false);
    expect(townInArea("Beckenham", "")).toBe(false);
  });
});
