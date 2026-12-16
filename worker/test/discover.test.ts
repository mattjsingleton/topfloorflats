import { afterEach, describe, expect, it, vi } from "vitest";
import { collectLinks, fetchListing, filterUrlsByArea, shapeRegex, sitemapEntries, specificShape, urlGroups, urlShape, urlShapes, LETTINGS_URL } from "../src/discover";
import { matchesLinkPattern } from "../src/spec";
import { GATSBY_PAGE_DATA, extractListing, scoreSpec, type Spec } from "../src/spec";
import { GATSBY_ORIGIN, GATSBY_SITE, fakeFetch } from "./fixtures";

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
