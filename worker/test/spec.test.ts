import { describe, expect, it } from "vitest";
import {
  GATSBY_PAGE_DATA,
  extractIndexLinks,
  extractListing,
  formatAddress,
  getPath,
  isForSale,
  isGatsby,
  isSpec,
  jsonToHtml,
  matchesLinkPattern,
  missingCore,
  normaliseDataFields,
  parseBedrooms,
  parsePostcode,
  parsePrice,
  scoreSpec,
  slimHtml,
  slimJson,
  toDataUrl,
  type Spec,
} from "../src/spec";
import { fingerprint } from "../src/fingerprint";
import { epcSaysTop, floorNumber, summariseBuilding } from "../src/epc";
import { combineTop } from "../src/classify";

const INDEX = `<html><body>
  <div class="results">
    <a class="card" href="/property/101/copers-cope-road">Copers Cope Road</a>
    <a class="card" href="/property/102/manor-road">Manor Road</a>
    <a class="card" href="/valuation">Free valuation</a>
  </div>
  <a class="next" href="/search?page=2">Next</a>
</body></html>`;

const LISTING = `<html><head>
  <meta property="og:image" content="/img/front.jpg">
  <script type="application/ld+json">{"@type":"Residence","offers":{"price":"260000"}}</script>
</head><body>
  <h1 class="title">1 bedroom flat for sale</h1>
  <p class="price">Offers in excess of £260,000</p>
  <p class="address">Copers Cope Road, Beckenham, BR3 1NF</p>
  <ul class="features"><li>Top floor</li><li>Garage</li><li>Share of freehold</li></ul>
  <div class="desc">A recently refurbished one bedroom flat on the third and top floor of this small block, with a garage, close to Beckenham Junction station and the High Street.</div>
  <img class="floorplan" src="/fp/101.jpg">
</body></html>`;

const SPEC: Spec = {
  version: 1,
  index: { linkSelector: "a.card", linkPattern: "/property/\\d+", nextSelector: "a.next" },
  fields: {
    title: { selector: "h1.title" },
    price: { selector: "p.price" },
    address: { selector: "p.address" },
    description: { selector: ".desc" },
    features: { selector: "ul.features li", all: true },
    floorplan: { selector: "img.floorplan", attr: "src" },
  },
};

describe("spec interpreter", () => {
  it("finds property links and the next page", () => {
    const r = extractIndexLinks(INDEX, "https://agent.example/search", SPEC);
    expect(r.links).toEqual(["https://agent.example/property/101/copers-cope-road", "https://agent.example/property/102/manor-road"]);
    expect(r.next).toBe("https://agent.example/search?page=2");
  });

  it("extracts listing fields", () => {
    const x = extractListing(LISTING, "https://agent.example/property/101", SPEC);
    expect(x.price).toBe(260000);
    expect(x.postcode).toBe("BR3 1NF");
    expect(x.bedrooms).toBe(1);
    expect(x.features).toEqual(["Top floor", "Garage", "Share of freehold"]);
    expect(x.floorplan).toBe("https://agent.example/fp/101.jpg");
    expect(x.image).toBe("https://agent.example/img/front.jpg");
    expect(scoreSpec([x])).toBe(1);
  });

  it("falls back to JSON-LD and meta tags with no spec", () => {
    const x = extractListing(LISTING, "https://agent.example/p", undefined);
    expect(x.price).toBe(260000);
    expect(x.image).toBe("https://agent.example/img/front.jpg");
  });

  it("supports JSON script rules", () => {
    const html = `<script id="__NEXT_DATA__" type="application/json">{"props":{"p":{"price":"£300,000","addr":"Albemarle Road, Beckenham, BR3"}}}</script>`;
    const spec: Spec = { ...SPEC, fields: { price: { selector: "#__NEXT_DATA__", attr: "json", jsonPath: "props.p.price" }, address: { selector: "#__NEXT_DATA__", attr: "json", jsonPath: "props.p.addr" } } };
    const x = extractListing(html, "https://a.example/", spec);
    expect(x.price).toBe(300000);
    expect(x.postcode).toBe("BR3");
  });

  it("survives bad selectors and regexes", () => {
    const spec: Spec = { ...SPEC, fields: { price: { selector: "p[[", regex: "(" } } };
    expect(() => extractListing(LISTING, "https://a.example/", spec)).not.toThrow();
  });

  it("slims pages but keeps data scripts", () => {
    const s = slimHtml(`<style>x{}</style><script>track()</script><script type="application/ld+json">{"a":1}</script><p>hi</p>`);
    expect(s).not.toContain("track()");
    expect(s).toContain('{"a":1}');
  });
});

describe("parsers", () => {
  it("parses prices, beds and postcodes", () => {
    expect(parsePrice("Guide price £1,250,000")).toBe(1250000);
    expect(parsePrice("POA")).toBeUndefined();
    expect(parseBedrooms("2 bedroom flat")).toBe(2);
    expect(parseBedrooms("Studio")).toBe(0);
    expect(parsePostcode("Manor Road, Beckenham, Kent, BR3")).toBe("BR3");
    expect(parsePostcode("Haverley Street, London, SE26 5FT")).toBe("SE26 5FT");
  });
});

describe("fingerprint", () => {
  it("spots known platforms", () => {
    expect(fingerprint('<script src="https://cdn.reapit.net/x.js">', "https://a.co.uk")).toBe("reapit");
    expect(fingerprint("<p>hi</p>", "https://www.blackandblanc.co.uk/x")).toBe("custom:blackandblanc.co.uk");
  });
});

describe("EPC building logic", () => {
  const rows = [
    { address: "Flat 1, 12 Copers Cope Road", "floor-level": "Ground" },
    { address: "Flat 5, 12 Copers Cope Road", "floor-level": "2nd" },
    { address: "Flat 9, 12 Copers Cope Road", "floor-level": "3rd" },
    { address: "4 Other Street", "floor-level": "5th" },
  ];
  it("finds the building's top floor", () => {
    const b = summariseBuilding("Copers Cope Road, Beckenham, BR3", rows);
    expect(b).toEqual({ maxFloor: 3, certificates: 3 });
    expect(epcSaysTop(b, "third")).toBe(true);
    expect(epcSaysTop(b, "first")).toBe(false);
    expect(epcSaysTop(b, "not_stated")).toBeNull();
  });
  it("reads floor levels", () => {
    expect(floorNumber("Ground")).toBe(0);
    expect(floorNumber("3rd")).toBe(3);
    expect(floorNumber("Basement")).toBe(-1);
  });
});

describe("combineTop", () => {
  it("lets EPC settle it, else trusts Clef or an explicit statement", () => {
    expect(combineTop({ topClef: 0.4, statedTop: 0.1 }, true)).toBe(0.95);
    expect(combineTop({ topClef: 0.9, statedTop: 0.9 }, false)).toBe(0.1);
    expect(combineTop({ topClef: 0.3, statedTop: 0.98 }, null)).toBeCloseTo(0.931);
  });
});

describe("spec format: sitemap and data-URL specs", () => {
  it("accepts an index from a sitemap instead of a link selector", () => {
    expect(isSpec({ version: 1, index: { sitemap: "/sitemap.xml", linkPattern: "/p/" }, fields: {} })).toBe(true);
    expect(isSpec({ version: 1, index: {}, fields: {} })).toBe(false);
    expect(extractIndexLinks("<a href='/p/1'>x</a>", "https://a.example/", { version: 1, index: { sitemap: "/s.xml" }, fields: {} })).toEqual({ links: [] });
  });

  it("maps a Gatsby page to its page-data URL", () => {
    const spec: Spec = { ...SPEC, dataUrl: GATSBY_PAGE_DATA };
    expect(toDataUrl("https://a.example/property-for-sale/flat-br3/2389/", spec)).toBe("https://a.example/page-data/property-for-sale/flat-br3/2389/page-data.json");
    expect(toDataUrl("https://a.example/property-for-sale/flat-br3/2389", spec)).toBe("https://a.example/page-data/property-for-sale/flat-br3/2389/page-data.json");
    expect(toDataUrl("https://a.example/p/1", SPEC)).toBeUndefined();
    expect(isGatsby('<script>window.pagePath="/x/";</script>')).toBe(true);
    expect(isGatsby("<p>hi</p>")).toBe(false);
  });

  it("wraps JSON safely and fills in data-mode rules", () => {
    const html = jsonToHtml(JSON.stringify({ d: "</script><b>x</b>", n: [{ u: "a" }, { u: "b" }] }));
    const spec: Spec = { ...SPEC, fields: normaliseDataFields({ title: { jsonPath: "d" } as never, image: { jsonPath: "n[1].u" } as never }) };
    const x = extractListing(html, "https://a.example/", spec);
    expect(x.title).toBe("x"); // the "</script>" in the data neither broke the wrapper nor survived as markup
    expect(x.image).toBe("b");
    expect(getPath({ a: [{ b: 1 }] }, "a.0.b")).toBe(1);
    expect(getPath({ a: [{ b: 1 }] }, "a[0].b")).toBe(1);
  });

  it("shrinks JSON for prompts", () => {
    const s = slimJson({ keep: 1, empty: "", none: null, list: [1, 2, 3, 4, 5, 6], long: "x".repeat(400) }) as Record<string, unknown>;
    expect(s).toEqual({ keep: 1, list: [1, 2, 3, "…3 more"], long: "x".repeat(300) + "…" });
  });
});

describe("linkPattern", () => {
  it("matches the whole URL or just the path", () => {
    expect(matchesLinkPattern(/^\/property-for-sale\//, "https://a.example/property-for-sale/x/1/")).toBe(true);
    expect(matchesLinkPattern(/^https:\/\/a\.example\/p\//, "https://a.example/p/1")).toBe(true);
    expect(matchesLinkPattern(/^\/property-to-rent\//, "https://a.example/property-for-sale/x/1/")).toBe(false);
    const spec: Spec = { version: 1, index: { linkSelector: "a", linkPattern: "^/property/\\d+" }, fields: {} };
    expect(extractIndexLinks("<a href='/property/1'>a</a><a href='/about'>b</a>", "https://a.example/", spec).links).toEqual(["https://a.example/property/1"]);
  });
});

describe("listing status", () => {
  it("knows which statuses are still for sale", () => {
    for (const st of [undefined, "", "For Sale", "Available", "New Instruction", "Price Reduced", "Offers in excess of"]) expect(isForSale(st)).toBe(true);
    for (const st of ["Sold", "Sold STC", "SSTC", "Sale Agreed", "Under Offer", "Reserved", "Withdrawn", "To Let", "Let Agreed"]) expect(isForSale(st)).toBe(false);
    expect(isForSale("https://schema.org/InStock")).toBe(true);
    for (const st of ["https://schema.org/LimitedAvailability", "https://schema.org/SoldOut", "OutOfStock"]) expect(isForSale(st)).toBe(false);
  });
});

describe("fallbacks", () => {
  it("reads a price from an Offer item in a JSON-LD @graph", () => {
    const html = `<script type="application/ld+json">{"@context":"http://schema.org","@graph":[{"@type":"Place","address":{"streetAddress":"Brunswick Terrace","addressLocality":"Beckenham","postalCode":"BR3"}},{"@type":"Offer","price":"1,650,000","priceCurrency":"Pound"}]}</script>`;
    const x = extractListing(html, "https://a.example/p/1", undefined);
    expect(x.price).toBe(1650000);
    expect(x.postcode).toBe("BR3");
  });
  it("prefers a full description over a rule that hits a heading", () => {
    const long = "A five bedroom townhouse on Brunswick Terrace with over 3,300 sq ft of living space, two roof terraces and underground parking.";
    const html = `<meta property="og:description" content="${long}"><h2 class="d">Description</h2>`;
    const spec: Spec = { ...SPEC, fields: { description: { selector: "h2.d" } } };
    expect(extractListing(html, "https://a.example/", spec).description).toBe(long);
    expect(missingCore(extractListing(html, "https://a.example/", spec))).toEqual(["price", "address"]);
  });
});

describe("pages with several JSON-LD blocks", () => {
  const desc = "Exceptional six-bedroom double-fronted semi-detached period home on a tree-lined street moments from New Beckenham Station.";
  const html = `<script type="application/ld+json">{"@type":"Place","description":"Local area surrounding the property","containsPlace":[{"@type":"School","description":"Primary school, 0.31 miles away"}]}</script>
    <script type="application/ld+json">{"@type":"RealEstateListing","description":"${desc}","mainEntity":{"@type":"House","address":{"streetAddress":"Copers Cope Road","addressLocality":"Beckenham","postalCode":"BR3 1NR"},"numberOfBedrooms":5,
      "subjectOf":[{"@type":"MediaObject","name":"Floorplan","contentUrl":"/fp/1.jpg"},{"@type":"MediaObject","name":"Energy Performance Certificate","contentUrl":"/epc/1.jpg"}]},"offers":{"@type":"Offer","price":1800000}}</script>`;

  it("lets a json rule find its path in whichever block has it", () => {
    const spec: Spec = { ...SPEC, fields: { title: { selector: "script[type='application/ld+json']", attr: "json", jsonPath: "mainEntity.address.streetAddress" } } };
    expect(extractListing(html, "https://a.example/p/1", spec).title).toBe("Copers Cope Road");
  });

  it("falls back to the listing's block: nested address, longest description, floorplan", () => {
    const x = extractListing(html, "https://a.example/p/1", undefined);
    expect(x).toMatchObject({ price: 1800000, address: "Copers Cope Road, Beckenham, BR3 1NR", postcode: "BR3 1NR", bedrooms: 5, description: desc, floorplan: "https://a.example/fp/1.jpg" });
  });
});

describe("JSON-LD from the agent, not the listing", () => {
  it("ignores the agent's office address and finds the listing's under offers.itemOffered", () => {
    const html = `<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"RealEstateAgent","name":"Charles Eden","address":{"@type":"PostalAddress","streetAddress":"1 Kelsey Park Road","addressLocality":"Beckenham","postalCode":"BR3 6LH"}},{"@type":"WebSite","name":"Charles Eden"}]}</script>
      <script type="application/ld+json">{"@type":"RealEstateListing","name":"1 bed flat","offers":{"@type":"Offer","price":"310000","itemOffered":{"@type":"House","address":{"@type":"PostalAddress","streetAddress":"Manor Road, Beckenham, BR3","postalCode":"BR3 5LE"}}}}</script>`;
    const x = extractListing(html, "https://charleseden.co.uk/property-for-sale/manor-road-beckenham-br3-6", undefined);
    expect(x.address).toBe("Manor Road, Beckenham, BR3 5LE");
    expect(x.postcode).toBe("BR3 5LE");
    expect(x.price).toBe(310000);
  });
  it("formats postal addresses without repeating parts", () => {
    expect(formatAddress({ streetAddress: "Copers Cope Road", addressLocality: "Beckenham", postalCode: "BR3 1NR" })).toBe("Copers Cope Road, Beckenham, BR3 1NR");
    expect(formatAddress({ streetAddress: "Manor Road, Beckenham, BR3", postalCode: "BR3 5LE" })).toBe("Manor Road, Beckenham, BR3 5LE");
    expect(formatAddress({ streetAddress: "Manor Road, Beckenham, BR3", postalCode: "BR3" })).toBe("Manor Road, Beckenham, BR3");
    expect(formatAddress({})).toBeUndefined();
  });
});

describe("postcodes from wherever the page gives them", () => {
  it("uses the JSON-LD address when the rule's has no postcode, else the title", () => {
    const ld = `<title>1 bedroom property for sale in Albemarle Road, Beckenham, BR3 (Ref bek260650)</title>
      <script type="application/ld+json">{"@type":"RealEstateListing","mainEntity":{"@type":"House","address":{"streetAddress":"Albemarle Road","addressLocality":"Beckenham","postalCode":"BR3 5JZ"}}}</script>`;
    const spec: Spec = { ...SPEC, fields: { address: { selector: "script[type='application/ld+json']", attr: "json", jsonPath: "mainEntity.address.streetAddress" } } };
    const x = extractListing(ld, "https://a.example/p/1", spec);
    expect(x.address).toBe("Albemarle Road, Beckenham, BR3 5JZ");
    expect(x.postcode).toBe("BR3 5JZ");
    const noLd = extractListing(`<title>1 bedroom property for sale in Albemarle Road, Beckenham, BR3 (Ref bek260650)</title><p class="a">Albemarle Road</p>`, "https://a.example/p/1", { ...SPEC, fields: { address: { selector: "p.a" } } });
    expect(noLd.address).toBe("Albemarle Road");
    expect(noLd.postcode).toBe("BR3");
  });
});

describe("repeated JSON-LD", () => {
  it("prefers the address with a full postcode", () => {
    const block = (pc: string) => `<script type="application/ld+json">{"@type":"RealEstateListing","mainEntity":{"@type":"House","address":{"streetAddress":"Albemarle Road","addressLocality":"Beckenham","postalCode":"${pc}"}}}</script>`;
    const x = extractListing(block("BR3") + block("BR3 5JZ"), "https://a.example/p/1", undefined);
    expect(x.address).toBe("Albemarle Road, Beckenham, BR3 5JZ");
    expect(x.postcode).toBe("BR3 5JZ");
  });
});
