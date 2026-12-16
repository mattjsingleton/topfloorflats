// A fake Gatsby/Starberry-style agent site, modelled on real ones: the sales index
// and listing pages are drawn by JavaScript, so their HTML has no listing links or
// descriptions. Listing URLs are in the sitemap and listing data in page-data JSON.
// The listings themselves are made up.

export const GATSBY_ORIGIN = "https://gatsby-agent.example";

const listing = (id: number, slug: string, price: number, summary: string[], description: string) => ({
  componentChunkName: "component---src-templates-property-details-js",
  path: `/property-for-sale/${slug}/${id}/`,
  result: {
    data: {
      strapiProperty: {
        title: "1 bedroom apartment for sale",
        display_address: slug.includes("br3") ? "Albemarle Road, Beckenham, BR3" : "Drummond Road, Croydon, CR0",
        price,
        price_qualifier: "Offers in excess of",
        bedroom: 1,
        status: "For Sale",
        search_type: "sales",
        building: { strapi_json_value: ["Apartment"] },
        accommodation_summary: { strapi_json_value: summary },
        description: { data: { description: `<p>${description}</p>` } },
        floorplan: { strapi_json_value: [{ srcUrl: `https://cdn.example/fp/${id}_FLP.jpg` }] },
        images: { strapi_json_value: [1, 2, 3, 4, 5, 6].map((n) => ({ srcUrl: `https://cdn.example/img/${id}_${n}.jpg` })) },
        latitude: null,
        video_tour: [],
      },
    },
  },
});

const L1 = listing(101, "1-bedroom-apartment-for-sale-in-albemarle-road-beckenham-br3", 265000, ["One Bedroom Top Floor Flat", "Balcony", "Garage"],
  "A well-proportioned one bedroom top floor apartment of around 500 sq ft, with a private balcony, a garage and a separate kitchen, in a small block.");
const L2 = listing(102, "2-bedroom-apartment-for-sale-in-albemarle-road-beckenham-br3", 340000, ["Second Floor", "Lift"],
  "A bright two bedroom second floor apartment in a purpose-built block with a lift, close to Beckenham Junction station and the High Street shops.");
const L3 = listing(103, "1-bedroom-apartment-for-sale-in-drummond-road-croydon-cr0", 210000, ["Ground Floor"],
  "A ground floor one bedroom apartment in central Croydon, close to East Croydon station, offered chain free with a long lease remaining.");

const gatsbyShell = (path: string) =>
  `<html><head><title>Agent</title></head><body><div id="___gatsby"><nav><a href="/">Home</a><a href="/about/">About</a></nav></div>
   <script id="gatsby-script-loader">window.pagePath="${path}";</script></body></html>`;

export const GATSBY_SITE: Record<string, string> = {
  "/robots.txt": `User-agent: *\nDisallow: /email/\nSitemap: ${GATSBY_ORIGIN}/sitemap.xml\n`,
  "/sitemap.xml": `<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <sitemap><loc>${GATSBY_ORIGIN}/sitemap-pages.xml</loc></sitemap><sitemap><loc>${GATSBY_ORIGIN}/search.xml</loc></sitemap></sitemapindex>`,
  "/sitemap-pages.xml": `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    ${[L1, L2, L3].map((l) => `<url><loc>${GATSBY_ORIGIN}${l.path}</loc></url>`).join("")}
    <url><loc>${GATSBY_ORIGIN}/about/our-team/</loc></url>
    <url><loc>${GATSBY_ORIGIN}/property-to-rent/2-bedroom-flat-to-rent-in-x-road-beckenham-br3/900/</loc></url></urlset>`,
  "/search.xml": `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <url><loc>${GATSBY_ORIGIN}/property/for-sale/in-beckenham/</loc></url><url><loc>${GATSBY_ORIGIN}/property/to-rent/in-beckenham/</loc></url></urlset>`,
  "/property/for-sale/in-london/": gatsbyShell("/property/for-sale/in-london/"),
  ...Object.fromEntries([L1, L2, L3].flatMap((l) => [
    [l.path, gatsbyShell(l.path)],
    [`/page-data${l.path}page-data.json`, JSON.stringify(l)],
  ])),
};

export const PLAIN_ORIGIN = "https://plain-agent.example";

const plainListing = (title: string, price: string, address: string, desc: string) => `<html><body>
  <h1 class="prop-title">${title}</h1><div class="prop-price">${price}</div><div class="prop-address">${address}</div>
  <ul class="prop-features"><li>Share of freehold</li><li>Garage</li></ul><div class="prop-desc">${desc}</div>
  <img class="prop-floorplan" src="/fp/x.jpg"></body></html>`;

export const PLAIN_SITE: Record<string, string> = {
  "/robots.txt": "User-agent: *\nDisallow: /admin\nDisallow: /*?page=3\n",
  "/sales/": `<html><body><nav><a href="/">Home</a><a href="/sales/">Buy</a><a href="/lettings/">Rent</a><a href="/valuation">Valuation</a><a href="/about">About</a></nav>
    <div class="results"><a class="result" href="/property/1/manor-road">Manor Road</a><a class="result" href="/property/2/foxgrove-road">Foxgrove Road</a>
    <a href="/property/to-let/9/x-road">Let</a></div><a class="next" href="/sales/?page=2">2</a></body></html>`,
  "/sales/?page=2": `<html><body><div class="results"><a class="result" href="/property/3/hayne-road">Hayne Road</a>
    <a href="/sales/?page=3">3</a></div></body></html>`,
  "/sales/?page=3": `<html><body><div class="results"><a class="result" href="/property/4/kelsey-road">Kelsey Road</a></div></body></html>`,
  "/property/1/manor-road": plainListing("1 bedroom flat", "£300,000", "Manor Road, Beckenham, BR3",
    "An exquisite one bedroom apartment occupying the top floor of a period conversion, with an open plan kitchen and a bedroom with en suite."),
  "/property/2/foxgrove-road": plainListing("2 bedroom flat", "£380,000", "Foxgrove Road, Beckenham, BR3",
    "A two bedroom first floor flat set in the heart of Beckenham, close to Kelsey Park and the station, with a share of the freehold."),
};

/** A fetch stub serving the fake sites above; anything else is a 404. */
export function fakeFetch(sites: Record<string, Record<string, string>>) {
  const requested: string[] = [];
  const fn = async (input: RequestInfo | URL): Promise<Response> => {
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    requested.push(u.href);
    const body = sites[u.origin]?.[u.pathname + u.search];
    if (body == null) return new Response("not found", { status: 404 });
    const type = u.pathname.endsWith(".json") ? "application/json" : u.pathname.endsWith(".xml") ? "application/xml" : "text/html";
    return new Response(body, { status: 200, headers: { "content-type": type } });
  };
  return { fn, requested };
}
