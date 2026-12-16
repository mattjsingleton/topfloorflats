import { describe, expect, it } from "vitest";
import { isAllowed, parseRobots, parseSitemapLines, robotsMatch } from "../src/fetcher";

describe("robots.txt", () => {
  it("uses our group, else *", () => {
    const txt = "User-agent: *\nDisallow: /admin\n\nUser-agent: TopFloorFlatsBot\nDisallow: /search";
    expect(parseRobots(txt)).toEqual([{ allow: false, path: "/search" }]);
    expect(parseRobots("User-agent: *\nDisallow: /private\nDisallow:")).toEqual([{ allow: false, path: "/private" }]);
  });

  it("treats * as a wildcard, not a cut-off", () => {
    // A real image CDN's robots.txt: this must not block the whole host.
    const rules = parseRobots("User-agent: *\nDisallow: /*.pdf$\n\nUser-agent: BLEXBot\nDisallow: /");
    expect(isAllowed(rules, "/properties/121/FLP_6Kcc_hd.jpg")).toBe(true);
    expect(isAllowed(rules, "/brochures/flat.pdf")).toBe(false);
    expect(isAllowed(rules, "/brochures/flat.pdf?x=1")).toBe(true);
    expect(isAllowed(parseRobots("User-agent: *\nDisallow: /*?sort="), "/property-for-sale/flat-1/")).toBe(true);
    expect(isAllowed(parseRobots("User-agent: *\nDisallow: /*?sort="), "/search?sort=price")).toBe(false);
  });

  it("lets the longest rule win, Allow on a tie", () => {
    const rules = parseRobots("User-agent: *\nAllow: /\nDisallow: /api/\nAllow: /api/public\nDisallow: /json/");
    expect(isAllowed(rules, "/property-for-sale/x/")).toBe(true);
    expect(isAllowed(rules, "/api/private")).toBe(false);
    expect(isAllowed(rules, "/api/public/listings")).toBe(true);
    expect(isAllowed(parseRobots("User-agent: *\nDisallow: /x\nAllow: /x"), "/x")).toBe(true);
    expect(isAllowed([], "/anything")).toBe(true);
  });

  it("matches patterns literally apart from * and $", () => {
    expect(robotsMatch("/a.b", "/a.b/c")).toBe(true);
    expect(robotsMatch("/a.b", "/axb")).toBe(false);
    expect(robotsMatch("/p$", "/p")).toBe(true);
    expect(robotsMatch("/p$", "/p/1")).toBe(false);
  });
});

describe("robots.txt sitemaps", () => {
  it("reads Sitemap lines", () => {
    expect(parseSitemapLines("User-agent: *\nDisallow: /email/\nSitemap: https://a.example/sitemap.xml\nsitemap:https://a.example/properties.xml")).toEqual([
      "https://a.example/sitemap.xml",
      "https://a.example/properties.xml",
    ]);
  });
});
