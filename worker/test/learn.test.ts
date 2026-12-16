import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { fieldHints, learnSpec, specWorksFor } from "../src/learn";
import { GATSBY_PAGE_DATA } from "../src/spec";
import { GATSBY_ORIGIN, GATSBY_SITE, PLAIN_ORIGIN, PLAIN_SITE, fakeFetch } from "./fixtures";

afterEach(() => vi.unstubAllGlobals());

/** An env whose SPEC_MODEL answers from a script keyed on what each prompt asks for. */
function fakeEnv(answers: Array<[RegExp, unknown | ((prompt: string) => unknown)]>) {
  const prompts: string[] = [];
  const env = {
    SPEC_MODEL: "@cf/test/model",
    AREA_OUTCODES: "BR3,BR2,SE20,SE26",
    AI: {
      run: async (_model: string, input: { messages: Array<{ role: string; content: string }> }) => {
        const prompt = input.messages.at(-1)!.content;
        prompts.push(prompt);
        const hit = answers.find(([re]) => re.test(prompt));
        const answer = typeof hit?.[1] === "function" ? (hit[1] as (p: string) => unknown)(prompt) : hit?.[1];
        return { response: hit ? JSON.stringify(answer) : "no idea" };
      },
    },
  } as unknown as Env;
  return { env, prompts };
}

describe("learnSpec on a JavaScript-only (Gatsby) site", () => {
  it("falls back to the sitemap for links and page data for fields", async () => {
    const f = fakeFetch({ [GATSBY_ORIGIN]: GATSBY_SITE });
    vi.stubGlobal("fetch", f.fn);
    const { env, prompts } = fakeEnv([
      [/links on the property sales results page/, { groups: [] }], // the page has no listing links in its HTML
      // Like the real model once did, it also picks the lettings group; that must be dropped.
      [/sitemaps of/, (p: string) => ({ groups: [/\/property-for-sale\//, /\/property-to-rent\//].map((re) => Number(new RegExp(`\\[(\\d+)\\] [^\\n]*${re.source}`).exec(p)![1])) })],
      [/Two property pages/, { fields: { price: { selector: ".price" }, description: { selector: ".desc" } } }], // HTML has neither
      [/JSON data file/, {
        fields: {
          title: { jsonPath: "result.data.strapiProperty.title" },
          price: { jsonPath: "result.data.strapiProperty.price" },
          address: { jsonPath: "result.data.strapiProperty.display_address" },
          description: { jsonPath: "result.data.strapiProperty.description.data.description" },
          features: { jsonPath: "result.data.strapiProperty.accommodation_summary.strapi_json_value", all: true },
          floorplan: { jsonPath: "result.data.strapiProperty.floorplan.strapi_json_value.0.srcUrl" },
        },
      }],
    ]);

    const r = await learnSpec(env, `${GATSBY_ORIGIN}/property/for-sale/in-london/`);

    expect(r.score).toBe(1);
    expect(r.spec.index).toEqual({ sitemap: "/sitemap-pages.xml", linkPattern: "^/property-for-sale/[^/]+/[^/]+/?$" });
    expect(r.spec.dataUrl).toEqual(GATSBY_PAGE_DATA);
    expect(r.spec.fields.price).toEqual({ jsonPath: "result.data.strapiProperty.price", selector: "#data", attr: "json" });
    // The sitemap prompt shows sale, rental and other kinds of URL, so the model can tell them apart.
    const sitemapPrompt = prompts.find((p) => /sitemaps of/.test(p))!;
    expect(sitemapPrompt).toContain("/property-to-rent/");
    expect(sitemapPrompt).toContain("/about/our-team/");
    // Samples come from our area (BR3), not the Croydon listing.
    expect(f.requested.some((u) => u.includes("croydon-cr0"))).toBe(false);
    // The learned spec is portable: it checks out on the same site through the normal path.
    expect(await specWorksFor(env, r.spec, `${GATSBY_ORIGIN}/property/for-sale/in-london/`)).toBe(true);
  });

  it("fails clearly when neither the page nor a sitemap has listings", async () => {
    vi.stubGlobal("fetch", fakeFetch({ [GATSBY_ORIGIN]: { "/property/for-sale/in-london/": GATSBY_SITE["/property/for-sale/in-london/"] } }).fn);
    const { env } = fakeEnv([[/links on the property sales results page/, { groups: [] }]]);
    await expect(learnSpec(env, `${GATSBY_ORIGIN}/property/for-sale/in-london/`)).rejects.toThrow("found only 0 property links (index page, sitemap)");
  });
});

describe("reusing a platform spec on another agent", () => {
  it("says no, rather than failing, when the spec's sitemap isn't on this domain", async () => {
    vi.stubGlobal("fetch", fakeFetch({ [PLAIN_ORIGIN]: PLAIN_SITE }).fn);
    const { env } = fakeEnv([]);
    const spec = { version: 1 as const, index: { sitemap: "/sitemap-pages.xml", linkPattern: "/property-for-sale/" }, dataUrl: GATSBY_PAGE_DATA, fields: {} };
    expect(await specWorksFor(env, spec, `${PLAIN_ORIGIN}/sales/`)).toBe(false);
  });
});

describe("learnSpec on a plain HTML site", () => {
  it("learns from the index page and listing HTML without touching sitemaps", async () => {
    const f = fakeFetch({ [PLAIN_ORIGIN]: PLAIN_SITE });
    vi.stubGlobal("fetch", f.fn);
    const { env } = fakeEnv([
      // Picks the listing groups and suggests a prefix; the pattern is built and checked in code.
      [/links on the property sales results page/, (p: string) => ({
        groups: [...p.matchAll(/\[(\d+)\] [^\n]*\/property\/\d/g)].map((m) => Number(m[1])),
        prefix: "/property/",
      })],
      [/Two property pages/, {
        fields: {
          title: { selector: "h1.prop-title" },
          price: { selector: ".prop-price" },
          address: { selector: ".prop-address" },
          description: { selector: ".prop-desc" },
          features: { selector: ".prop-features li", all: true },
          floorplan: { selector: "img.prop-floorplan", attr: "src" },
        },
      }],
    ]);
    const r = await learnSpec(env, `${PLAIN_ORIGIN}/sales/`);
    expect(r.score).toBe(1);
    expect(r.spec.index).toEqual({ linkSelector: "a[href]", linkPattern: "^/property/[^?#]+", paginate: true, maxPages: 10 });
    expect(r.spec.dataUrl).toBeUndefined();
    expect(f.requested.some((u) => u.includes("sitemap"))).toBe(false);
  });
});

describe("correcting missed fields", () => {
  it("points at where the missing values are", () => {
    const html = `<html><body><main><div class="details"><h1>Copers Cope Road, Beckenham, BR3</h1><div class="h3 price">£260,000 Asking Price</div></div>
      <div class="summary">${"A recently refurbished one bedroom flat with a garage, close to the High Street and two stations. ".repeat(4)}</div></main>
      <script type="application/ld+json">{"@type":"Residence","address":{"streetAddress":"Copers Cope Road","postalCode":"BR3 1PA"}}</script></body></html>`;
    const h = fieldHints(html, ["price", "address", "description"]);
    expect(h).toContain('price: main > div.details > div.h3.price → "£260,000 Asking Price"');
    expect(h).toContain('address: main > div.details > h1 → "Copers Cope Road, Beckenham, BR3"');
    expect(h.some((x) => x.startsWith("description: main > div.summary"))).toBe(true);
    expect(h).toContain('address: JSON-LD block 1, jsonPath "address.postalCode" → "BR3 1PA"');
  });

  it("finds floorplan images to point at", () => {
    const html = `<main><div class="gallery"><img src="/img/front.jpg" alt="Front"><img class="plan" src="https://cdn.example/p/1/FLP_6Kcc_hd.jpg"></div>
      <a class="btn" href="/files/floorplan-1.pdf">Floorplan</a></main>`;
    expect(fieldHints(html, ["floorplan"])).toEqual([
      'floorplan: main > div.gallery > img.plan [src="https://cdn.example/p/1/FLP_6Kcc_hd.jpg"]',
      'floorplan: main > a.btn [href="/files/floorplan-1.pdf"]',
    ]);
  });

  it("asks once more for just the missing fields, with hints, and keeps the better spec", async () => {
    vi.stubGlobal("fetch", fakeFetch({ [PLAIN_ORIGIN]: PLAIN_SITE }).fn);
    const { env, prompts } = fakeEnv([
      [/links on the property sales results page/, (p: string) => ({ groups: [...p.matchAll(/\[(\d+)\] [^\n]*\/property\/\d/g)].map((m) => Number(m[1])), prefix: "/property/" })],
      // First attempt gets the price wrong.
      [/Two property pages/, { fields: { price: { selector: ".nope" }, address: { selector: ".prop-address" }, description: { selector: ".prop-desc" } } }],
      [/got nothing for price/, { fields: { price: { selector: ".prop-price" } } }],
    ]);
    const r = await learnSpec(env, `${PLAIN_ORIGIN}/sales/`);
    expect(r.score).toBe(1);
    expect(r.spec.fields.price).toEqual({ selector: ".prop-price" });
    const correction = prompts.find((p) => /got nothing for price/.test(p))!;
    expect(correction).toContain("div.prop-price");
    expect(correction).toContain("£300,000");
  });
});
