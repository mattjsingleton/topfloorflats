# topfloorflats.com

Finds top-floor flats for sale by reading estate agents' own listings and floorplans. Every result links back to the agent.

## How it works

```
cron (daily) ─▶ queue: agent ─▶ find sales page ─▶ fingerprint platform ─▶ reuse or learn spec
                                                                              │
     queue: listing ◀── listing links: index page │ sitemap │ rendered page ◀─┘
          │             (in-area URLs first, never-seen first, sold ones weekly)
          │
          fetch HTML or JSON data ─▶ extract (spec.fields + JSON-LD fallbacks) ─▶ unchanged? stop
                               │
                 Clef: is_flat / floor / stated_top / top_floor (text + floorplan image)
                               │
                 EPC register: building's highest floor (optional) ─▶ combined top_prob ─▶ D1
```

- **`worker/`** is the crawler and API (Cloudflare Worker + D1 + Queues + Workers AI).
  - `spec.ts` has the **extraction spec** format and the fixed interpreter. The LLM writes specs (CSS selectors, attributes, JSON paths, regexes), never code, so nothing generated is executed.
  - `learn.ts`: learns a spec from real pages, then validates it on sample listings (core fields present on ≥ 2/3) before storing it. The LLM (`SPEC_MODEL`) is asked to classify and to write rules for what it's shown, and code checks everything:
    - **Listing links:** code groups every link on the sales page by URL shape; the model picks the groups that are listings for sale and their shared path prefix; code builds a `linkPattern` that matches those links and no other link on the page. Pagination is spotted in code and followed as far as robots.txt allows.
    - **JavaScript-only index pages** (Starberry/Gatsby, e.g. Black & Blanc, KFH): the same grouping over the site's **sitemap** (`index.sitemap`). Lettings URLs are always dropped.
    - **Fields:** the model writes CSS/JSON rules from the page's main content (`slimHtml`). Fields it misses, floorplans included, get one correction round with hints showing where the values seem to be (`fieldHints`). Gatsby sites can read each listing's page-data JSON instead (`dataUrl`).
    - **Last resort:** `render.ts` renders the page in Browser Rendering (`env.BROWSER`) when plain fetches find no listing links (`index.render`, `renderListings`). It also obeys robots.txt for the page's own requests.
  - `discover.ts`: listing links from an index page, sitemap or rendered page, URL area filtering, pagination, URL shapes.
  - `fingerprint.ts` groups agents by website platform (Reapit, Alto, Street…) so one spec covers many agents. If a platform spec doesn't fit a particular agent, it learns a per-domain one.
  - `classify.ts` runs Cloudflare **Clef** (`CLEF_MODEL`: `clef-flash` or `clef`) with the description, key features and floorplan image.
  - `epc.ts`: optional EPC register lookup. Agents rarely give the flat number, so it finds the building's highest floor from all its certificates and compares it with the listing's floor.
  - Politeness: identifies as `TopFloorFlatsBot`, obeys robots.txt, staggers requests through the queue, links back, doesn't host photos, and has an opt-out (`/admin/opt-out`) plus a `/bot` page.
- **`site/`** is a SvelteKit site that reads the same D1 database.
- Listings record their status (`for_sale`). Sold, under offer and STC listings are hidden and re-checked weekly, since sitemaps keep them for months.

## Setup

Already done: D1 database `topfloorflats` (id in both `wrangler.jsonc` files) with migrations applied and Black & Blanc seeded, and the `topfloorflats-crawl` queue.

Deploy. Wrangler auth for this repo is a named profile bound to the repo folder, so it doesn't touch the default login used elsewhere (`npx wrangler auth create topfloorflats` once, then `npx wrangler auth activate topfloorflats <repo dir>`). Both `wrangler.jsonc` files pin `account_id`.

```sh
cd worker && npm i
npx wrangler secret put ADMIN_TOKEN            # any long random string (a copy lives in the gitignored worker/.dev.vars)
npm run deploy                                 # Worker + queue consumer + daily cron

cd ../site && npm i && npm run deploy
```

Future schema changes: add a file to `worker/migrations/` and run `npm run db:migrate`.

## Admin

```sh
TOKEN=...; API=https://topfloorflats-crawler.matthew-298.workers.dev

# add an agent (search_url optional: it'll find the sales page itself)
curl -X POST $API/admin/agents -H "authorization: Bearer $TOKEN" \
  -d '{"name":"Charles Eden","base_url":"https://www.example.co.uk"}'

# crawl one agent now, or all
curl -X POST $API/admin/crawl -H "authorization: Bearer $TOKEN" -d '{"agentId":1}'

# what the crawler sees at a URL (fetched, or "render": true for Browser Rendering), links grouped by shape
curl -X POST $API/admin/probe -H "authorization: Bearer $TOKEN" -d '{"url":"https://www.example.co.uk/sales/","render":false}'

# learner diagnostics (which links/fields it picked and why) appear in the logs
npx wrangler tail topfloorflats-crawler

# measure Clef on listings with a known answer (tuning set, then the holdout set it wasn't tuned on).
# Add "model":"clef" to the JSON body to try the bigger model without redeploying.
curl -X POST $API/admin/evaluate -H "authorization: Bearer $TOKEN" -d @worker/test/known-listings.json
curl -X POST $API/admin/evaluate -H "authorization: Bearer $TOKEN" -d @worker/test/holdout-listings.json

# agent status / found flats
curl $API/api/agents
curl "$API/api/listings?min=0.7&maxPrice=325000"
```

## Config (`worker/wrangler.jsonc` vars)

| var | default | |
|---|---|---|
| `AREA_OUTCODES` | `BR3,BR2,SE20,SE26` | postcode districts to keep |
| `AREA_TOWNS` | `Beckenham,Penge,…` | for listings with no postcode (jdm shows only the town); "Bromley" is left out as it spans BR1 |
| `CLEF_MODEL` | `clef-flash` | `clef-flash` or `clef` (calls `@cf/cloudflare/<model>`); switch to `clef` if accuracy needs it |
| `SPEC_MODEL` | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | model that writes specs |

## Known limits / next steps

- The EPC lookup (`epc.ts`) targets the retired opendatacommunities API, which now redirects to GOV.UK's "Get energy performance of buildings data". It needs porting (Bearer token from a GOV.UK One Login account; floor level comes from per-certificate fetches) and a decision on the address-data licence before it's switched on.
- EPC building matching is by street + postcode, so two blocks on one street with the same postcode can mix up.
- Alan de Maid answers 403 to TopFloorFlatsBot, so it's `blocked`; we don't work around that.
- jdm publishes no postcodes (town only), so its listings can't get an EPC check and rely on `AREA_TOWNS`.
- Browser Rendering is billed by browser time beyond the plan's allowance; it's only used when plain fetches find nothing (no agent needs it today) and rendered listings are capped at 40 a crawl.
- Ask friendly agents for a direct CRM feed (BLM/RTDF) and prefer it over crawling.
