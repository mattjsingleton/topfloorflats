import { describe, expect, it } from "vitest";
import { extractIndexLinks, extractListing, parseBedrooms, parsePostcode, parsePrice, scoreSpec, slimHtml, type Spec } from "../src/spec";
import { parseRobots } from "../src/fetcher";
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

describe("robots.txt", () => {
  it("uses our group, else *", () => {
    const txt = "User-agent: *\nDisallow: /admin\n\nUser-agent: TopFloorFlatsBot\nDisallow: /search";
    expect(parseRobots(txt)).toEqual(["/search"]);
    expect(parseRobots("User-agent: *\nDisallow: /private")).toEqual(["/private"]);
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
