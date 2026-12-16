# topfloorflats.com

Finds top-floor flats for sale by reading estate agents' own listings and floorplans. Every result links back to the agent.

## How it works

```
cron (daily) ─▶ queue: agent ─▶ find sales page ─▶ fingerprint platform ─▶ reuse or learn spec
                                                                              │
                         queue: listing ◀── index links (spec.index) ◀────────┘
                               │
                fetch ─▶ extract (spec.fields + JSON-LD fallbacks) ─▶ unchanged? stop
                               │
                 Clef: is_flat / floor / stated_top / top_floor (text + floorplan image)
                               │
                 EPC register: building's highest floor (optional) ─▶ combined top_prob ─▶ D1
```

- **`worker/`** is the crawler and API (Cloudflare Worker + D1 + Queues + Workers AI).
  - `spec.ts` has the **extraction spec** format and the fixed interpreter. The LLM writes specs (CSS selectors, attributes, JSON paths, regexes), never code, so nothing generated is executed.
  - `learn.ts`: an LLM (`SPEC_MODEL`) picks the sales page and writes a spec from real pages, which is then validated on sample listings (core fields present on ≥ 2/3) before it's stored.
  - `fingerprint.ts` groups agents by website platform (Reapit, Alto, Street…) so one spec covers many agents. If a platform spec doesn't fit a particular agent, it learns a per-domain one.
  - `classify.ts` runs Cloudflare **Clef** (`CLEF_MODEL`: `clef-flash` or `clef`) with the description, key features and floorplan image.
  - `epc.ts`: optional EPC register lookup. Agents rarely give the flat number, so it finds the building's highest floor from all its certificates and compares it with the listing's floor.
  - Politeness: identifies as `TopFloorFlatsBot`, obeys robots.txt, staggers requests through the queue, links back, doesn't host photos, and has an opt-out (`/admin/opt-out`) plus a `/bot` page.
- **`site/`** is a SvelteKit site that reads the same D1 database.

## Setup

Already done: D1 database `topfloorflats` (id in both `wrangler.jsonc` files) with migrations applied and Black & Blanc seeded, and the `topfloorflats-crawl` queue.

Deploy (needs `npx wrangler login` once):

```sh
cd worker && npm i
npx wrangler secret put ADMIN_TOKEN            # any long random string
npx wrangler secret put EPC_AUTH               # optional: "email:apikey" from the EPC open data site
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
| `CLEF_MODEL` | `clef-flash` | `clef-flash` or `clef` (calls `@cf/cloudflare/<model>`); switch to `clef` if accuracy needs it |
| `SPEC_MODEL` | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | model that writes specs |

## Known limits / next steps

- JavaScript-only agent sites need Browser Rendering (not wired in yet); they'll show as `broken` with "no listings".
- EPC building matching is by street + postcode, so two blocks on one street with the same postcode can mix up.
- Ask friendly agents for a direct CRM feed (BLM/RTDF) and prefer it over crawling.
