import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { collectLinks } from "../src/discover";
import type { Spec } from "../src/spec";
import { fakeFetch } from "./fixtures";

// The real renderer needs a Browser Rendering binding; here it returns what a browser would
// see after the page's JavaScript has run.
const JS_ORIGIN = "https://js-agent.example";
const RENDERED: Record<string, string> = {
  [`${JS_ORIGIN}/buy/`]: `<html><body><div id="app"><a href="/homes/1/manor-road-br3">Manor Road</a><a href="/homes/2/hayne-road-br3">Hayne Road</a><a href="/about">About</a></div></body></html>`,
};
const renderPage = vi.fn(async (browser: unknown, url: string) => {
  if (!browser) throw new Error("Browser Rendering is not set up (no BROWSER binding)");
  return { html: RENDERED[url] ?? "<html></html>", finalUrl: url };
});
vi.mock("../src/render", () => ({ renderPage: (b: unknown, u: string) => renderPage(b, u) }));

const { learnSpec } = await import("../src/learn");

const SITE = {
  [JS_ORIGIN]: {
    "/robots.txt": "User-agent: *\nDisallow: /admin\n",
    // Before JavaScript: an empty shell, and no sitemap.
    "/buy/": `<html><body><div id="app"></div><script src="/app.js"></script></body></html>`,
    "/homes/1/manor-road-br3": `<html><head><script type="application/ld+json">{"@type":"Residence","address":{"streetAddress":"Manor Road","addressLocality":"Beckenham","postalCode":"BR3"},"offers":{"price":"300000"},"description":"An exquisite one bedroom apartment occupying the top floor of a period conversion, with an open plan kitchen."}</script></head><body></body></html>`,
    "/homes/2/hayne-road-br3": `<html><head><script type="application/ld+json">{"@type":"Residence","address":{"streetAddress":"Hayne Road","addressLocality":"Beckenham","postalCode":"BR3"},"offers":{"price":"350000"},"description":"A two bedroom first floor flat in a converted Edwardian house, with sole use of the loft and a share of the freehold."}</script></head><body></body></html>`,
  },
};

function env(browser: unknown): Env {
  return {
    SPEC_MODEL: "@cf/test/model",
    AREA_OUTCODES: "BR3",
    BROWSER: browser,
    AI: {
      run: async (_m: string, input: { messages: Array<{ content: string }> }) => {
        const p = input.messages.at(-1)!.content;
        if (/links on the property sales results page/.test(p)) {
          const groups = [...p.matchAll(/\[(\d+)\] [^\n]*\/homes\//g)].map((m) => Number(m[1]));
          return { response: JSON.stringify({ groups, prefix: "/homes/" }) };
        }
        if (/Two property pages/.test(p)) return { response: JSON.stringify({ fields: {} }) }; // JSON-LD fallbacks cover it
        return { response: "{}" };
      },
    },
  } as unknown as Env;
}

afterEach(() => {
  vi.unstubAllGlobals();
  renderPage.mockClear();
});

describe("Browser Rendering fallback", () => {
  it("renders the index only when the page and sitemap have no listing links", async () => {
    vi.stubGlobal("fetch", fakeFetch(SITE).fn);
    const r = await learnSpec(env({ fetch: () => {} }), `${JS_ORIGIN}/buy/`);
    expect(r.spec.index).toMatchObject({ render: true, linkPattern: "^/homes/[^?#]+" });
    expect(r.spec.renderListings).toBeUndefined(); // listing pages read fine without a browser
    expect(r.score).toBe(1);
    expect(renderPage.mock.calls.map((c) => c[1])).toEqual([`${JS_ORIGIN}/buy/`]);
  });

  it("isn't used for sites a plain fetch can read", async () => {
    vi.stubGlobal("fetch", fakeFetch(SITE).fn);
    const spec: Spec = { version: 1, index: { linkSelector: "a[href]", linkPattern: "^/homes/" }, fields: {} };
    await collectLinks(spec, `${JS_ORIGIN}/buy/`, {} as never);
    expect(renderPage).not.toHaveBeenCalled();
  });

  it("collects rendered links for a render spec", async () => {
    vi.stubGlobal("fetch", fakeFetch(SITE).fn);
    const spec: Spec = { version: 1, index: { linkSelector: "a[href]", linkPattern: "^/homes/", render: true }, fields: {} };
    expect(await collectLinks(spec, `${JS_ORIGIN}/buy/`, {} as never)).toEqual([`${JS_ORIGIN}/homes/1/manor-road-br3`, `${JS_ORIGIN}/homes/2/hayne-road-br3`]);
  });

  it("says so clearly when there is no browser to fall back to", async () => {
    vi.stubGlobal("fetch", fakeFetch(SITE).fn);
    await expect(learnSpec(env(undefined), `${JS_ORIGIN}/buy/`)).rejects.toThrow("found only 0 property links (index page, sitemap)");
    expect(renderPage).not.toHaveBeenCalled();
  });
});
