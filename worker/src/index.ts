import type { CrawlMessage, Env } from "./env";
import { extractListing, isForSale, type Extracted, type Spec } from "./spec";
import { Blocked, Gone, politeFetch, sha256 } from "./fetcher";
import { fingerprint } from "./fingerprint";
import { PASS_SCORE, findSearchUrl, learnSpec, specWorksFor } from "./learn";
import { areaOutcodes, collectLinks, fetchListing, filterUrlsByArea, pageLinks, townInArea, urlGroups } from "./discover";
import { renderPage } from "./render";
import { classify, combineTop, isConfident, reliableFloor, type ClefModel } from "./classify";
import { epcSaysTop, lookupBuilding } from "./epc";

interface AgentRow {
  id: number;
  name: string;
  base_url: string;
  search_url: string | null;
  platform: string | null;
  spec_id: number | null;
  status: string;
}

const HOUSE = /\b(house|bungalow|cottage|detached|terraced?|townhouse|plot|land)\b/i;
const FLAT = /\b(flat|apartment|maisonette|penthouse|studio)\b/i;

export default {
  async fetch(req, env): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (url.pathname === "/api/listings") return await listings(env, url);
      if (url.pathname === "/api/agents") return json((await env.DB.prepare("SELECT id, name, base_url, platform, status, last_crawled, last_error FROM agents ORDER BY name").all()).results);
      if (url.pathname.startsWith("/admin/")) {
        if (!env.ADMIN_TOKEN || req.headers.get("authorization") !== `Bearer ${env.ADMIN_TOKEN}`) return json({ error: "unauthorised" }, 401);
        return await admin(req, env, url);
      }
      if (url.pathname === "/bot") return new Response(BOT_PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
      return json({ ok: true, routes: ["/api/listings", "/api/agents", "/bot"] });
    } catch (e) {
      return json({ error: String(e) }, 500);
    }
  },

  async scheduled(_c, env): Promise<void> {
    await enqueueAllAgents(env);
  },

  async queue(batch, env): Promise<void> {
    for (const msg of batch.messages) {
      try {
        if (msg.body.type === "agent") await crawlAgent(env, msg.body.agentId);
        else await processListing(env, msg.body.agentId, msg.body.url);
        msg.ack();
      } catch (e) {
        console.error(msg.body, e);
        if (e instanceof Blocked || e instanceof Gone) msg.ack();
        else msg.retry({ delaySeconds: 300 });
      }
    }
  },
} satisfies ExportedHandler<Env, CrawlMessage>;

// ---------------------------------------------------------------- crawling

async function loadSpec(env: Env, id: number | null): Promise<Spec | undefined> {
  if (!id) return undefined;
  const row = await env.DB.prepare("SELECT json FROM specs WHERE id = ?").bind(id).first<{ json: string }>();
  return row ? (JSON.parse(row.json) as Spec) : undefined;
}

async function setAgent(env: Env, id: number, fields: Record<string, unknown>) {
  const keys = Object.keys(fields);
  await env.DB.prepare(`UPDATE agents SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`)
    .bind(...keys.map((k) => fields[k] ?? null), id)
    .run();
}

/** Make sure the agent has a working spec, learning or reusing one if needed. */
async function ensureSpec(env: Env, agent: AgentRow): Promise<{ spec: Spec; searchUrl: string }> {
  let searchUrl = agent.search_url;
  if (!searchUrl) {
    searchUrl = await findSearchUrl(env, agent.base_url);
    await setAgent(env, agent.id, { search_url: searchUrl });
  }
  const current = agent.status === "active" ? await loadSpec(env, agent.spec_id) : undefined;
  if (current) return { spec: current, searchUrl };

  await setAgent(env, agent.id, { status: "learning" });
  const { html, finalUrl } = await politeFetch(searchUrl);
  const platform = fingerprint(html, finalUrl);

  // Reuse the latest spec for this platform if it works here too.
  const existing = await env.DB.prepare("SELECT id, json FROM specs WHERE platform = ? AND validated_at IS NOT NULL ORDER BY version DESC LIMIT 1")
    .bind(platform)
    .first<{ id: number; json: string }>();
  if (existing && existing.id !== agent.spec_id) {
    const spec = JSON.parse(existing.json) as Spec;
    if (await specWorksFor(env, spec, searchUrl)) {
      await setAgent(env, agent.id, { platform, spec_id: existing.id, status: "active", last_error: null });
      return { spec, searchUrl };
    }
  }

  // Learn a new one. Shared platforms that didn't fit get a per-domain key.
  const key = existing ? `custom:${new URL(finalUrl).hostname.replace(/^www\./, "")}` : platform;
  const learned = await learnSpec(env, searchUrl);
  if (learned.score < PASS_SCORE) throw new Error(`learned spec scored ${learned.score.toFixed(2)} on ${learned.samples} samples`);
  const version = ((await env.DB.prepare("SELECT MAX(version) v FROM specs WHERE platform = ?").bind(key).first<{ v: number | null }>())?.v ?? 0) + 1;
  const ins = await env.DB.prepare("INSERT INTO specs (platform, version, json, validated_at) VALUES (?, ?, ?, datetime('now')) RETURNING id")
    .bind(key, version, JSON.stringify(learned.spec))
    .first<{ id: number }>();
  await setAgent(env, agent.id, { platform: key, spec_id: ins!.id, status: "active", last_error: null });
  return { spec: learned.spec, searchUrl };
}

async function crawlAgent(env: Env, agentId: number) {
  const agent = await env.DB.prepare("SELECT * FROM agents WHERE id = ?").bind(agentId).first<AgentRow>();
  if (!agent || ["opted_out", "blocked"].includes(agent.status)) return;

  let spec: Spec;
  let searchUrl: string;
  try {
    ({ spec, searchUrl } = await ensureSpec(env, agent));
  } catch (e) {
    await setAgent(env, agentId, { status: e instanceof Blocked ? "blocked" : "broken", last_error: String(e).slice(0, 500) });
    return;
  }

  const links = new Set(filterUrlsByArea(await collectLinks(spec, searchUrl, env.BROWSER), areaOutcodes(env.AREA_OUTCODES)));

  if (!links.size) {
    // Spec stopped matching, probably a redesign. Relearn on the next run.
    await env.DB.prepare("UPDATE specs SET failures = failures + 1 WHERE id = ?").bind(agent.spec_id).run();
    await setAgent(env, agentId, { status: "broken", last_error: "index spec found no listings (site changed?)" });
    return;
  }

  // Anything this agent no longer lists is gone (sold, withdrawn).
  const seen = [...links];
  const existingAll = await env.DB.prepare("SELECT url, last_seen, removed_at FROM listings WHERE agent_id = ?").bind(agentId).all<{ url: string; last_seen: string; removed_at: string | null }>();
  const gone = existingAll.results.filter((r) => r.removed_at == null && !links.has(r.url)).map((r) => r.url);
  for (const url of gone) await env.DB.prepare("UPDATE listings SET removed_at = datetime('now') WHERE url = ?").bind(url).run();

  // Sold listings linger in sitemaps for months: re-check those weekly, not daily.
  const resting = new Set(
    (
      await env.DB.prepare("SELECT url FROM listings WHERE agent_id = ? AND for_sale = 0 AND last_seen > datetime('now', '-7 days')")
        .bind(agentId)
        .all<{ url: string }>()
    ).results.map((r) => r.url),
  );

  // Never-seen listings first, then the longest unchecked, so the daily cap rotates through a
  // big sitemap (KFH's lists hundreds of sold homes) instead of always taking the same first 300.
  const lastSeen = new Map(existingAll.results.map((r) => [r.url, r.last_seen]));
  const order = (u: string) => lastSeen.get(u) ?? "";
  const candidates = seen.filter((u) => !resting.has(u)).sort((a, b) => order(a).localeCompare(order(b)));

  // Stagger listing fetches 3s apart; sendBatch takes at most 100 messages.
  const queued = candidates.slice(0, spec.renderListings ? MAX_RENDERED_LISTINGS_PER_AGENT : MAX_LISTINGS_PER_AGENT);
  for (let i = 0; i < queued.length; i += 100) {
    await env.CRAWL.sendBatch(queued.slice(i, i + 100).map((url, j) => ({ body: { type: "listing" as const, agentId, url }, delaySeconds: Math.min((i + j) * 3, 900) })));
  }
  await setAgent(env, agentId, { last_crawled: new Date().toISOString(), last_error: null });
}

const MAX_LISTINGS_PER_AGENT = 300;
/** Rendering a listing takes a few seconds of browser time, so fewer per crawl. */
const MAX_RENDERED_LISTINGS_PER_AGENT = 40;

function inArea(env: Env, x: Extracted): boolean {
  const areas = areaOutcodes(env.AREA_OUTCODES);
  if (!areas.length) return true;
  const outcode = x.postcode?.split(" ")[0];
  if (outcode) return areas.includes(outcode);
  // Some agents (jdm) publish only the town, not the postcode.
  return townInArea(`${x.address ?? ""} ${x.title ?? ""}`, env.AREA_TOWNS);
}

async function processListing(env: Env, agentId: number, url: string) {
  const agent = await env.DB.prepare("SELECT spec_id FROM agents WHERE id = ?").bind(agentId).first<{ spec_id: number | null }>();
  const spec = await loadSpec(env, agent?.spec_id ?? null);
  let page: { doc: string; url: string };
  try {
    page = await fetchListing(url, spec, env.BROWSER);
  } catch (e) {
    // Sold and withdrawn listings can linger in sitemaps; their pages 404.
    if (e instanceof Gone) await env.DB.prepare("UPDATE listings SET removed_at = datetime('now') WHERE url = ? AND removed_at IS NULL").bind(url).run();
    throw e;
  }
  const x = extractListing(page.doc, page.url, spec);
  const hash = await sha256(JSON.stringify(x));

  // Off the market (sold, under offer, ...): keep the row, hide it from the site.
  const forSale = isForSale(x.status);
  const prev = await env.DB.prepare("SELECT content_hash, classified_at FROM listings WHERE url = ?").bind(url).first<{ content_hash: string; classified_at: string | null }>();
  if (prev && prev.content_hash === hash && (prev.classified_at || !forSale)) {
    await env.DB.prepare(
      "UPDATE listings SET last_seen = datetime('now'), for_sale = ?2, removed_at = CASE WHEN ?2 THEN NULL ELSE COALESCE(removed_at, datetime('now')) END WHERE url = ?1",
    )
      .bind(url, forSale ? 1 : 0)
      .run();
    return;
  }

  const typeText = `${x.propertyType ?? ""} ${x.title ?? ""}`;
  const obviousHouse = HOUSE.test(typeText) && !FLAT.test(typeText);
  const relevant = forSale && inArea(env, x) && !obviousHouse;

  let c: Awaited<ReturnType<typeof classify>> | undefined;
  let epcTop: boolean | null = null;
  let epcFloor: string | null = null;
  if (relevant) {
    c = await classify(env, x);
    if (c.isFlat >= 0.5 && x.address) {
      const building = await lookupBuilding(env, x.address, x.postcode).catch(() => undefined);
      epcTop = epcSaysTop(building, reliableFloor(c));
      epcFloor = building?.maxFloor != null ? `max floor ${building.maxFloor} (${building.certificates} certs)` : null;
    }
  }

  await env.DB.prepare(
    `INSERT INTO listings (agent_id, url, content_hash, title, price, address, postcode, bedrooms, is_flat, description, floorplan_url, image_url,
       floor_label, top_prob, top_prob_clef, stated_top_prob, epc_top, epc_floor, classified_at, status, for_sale, removed_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, CASE WHEN ?21 THEN NULL ELSE datetime('now') END)
     ON CONFLICT(url) DO UPDATE SET content_hash=?3, title=?4, price=?5, address=?6, postcode=?7, bedrooms=?8, is_flat=?9, description=?10,
       floorplan_url=?11, image_url=?12, floor_label=?13, top_prob=?14, top_prob_clef=?15, stated_top_prob=?16, epc_top=?17, epc_floor=?18,
       classified_at=?19, status=?20, for_sale=?21, last_seen=datetime('now'),
       removed_at=CASE WHEN ?21 THEN NULL ELSE COALESCE(listings.removed_at, datetime('now')) END`,
  )
    .bind(
      agentId,
      url,
      hash,
      x.title ?? null,
      x.price ?? null,
      x.address ?? null,
      x.postcode ?? null,
      x.bedrooms ?? null,
      c ? (c.isFlat >= 0.5 ? 1 : 0) : obviousHouse ? 0 : null,
      x.description?.slice(0, 8000) ?? null,
      x.floorplan ?? null,
      x.image ?? null,
      c ? reliableFloor(c) : null,
      c && c.isFlat >= 0.5 ? combineTop(c, epcTop) : null,
      c?.topClef ?? null,
      c?.statedTop ?? null,
      epcTop == null ? null : epcTop ? 1 : 0,
      epcFloor,
      c ? new Date().toISOString() : null,
      x.status ?? null,
      forSale ? 1 : 0,
    )
    .run();
}

// ---------------------------------------------------------------- API

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json", "access-control-allow-origin": "*" },
  });
}

async function listings(env: Env, url: URL) {
  const min = Number(url.searchParams.get("min") ?? 0.7);
  const maxPrice = Number(url.searchParams.get("maxPrice") ?? 10_000_000);
  const beds = Number(url.searchParams.get("beds") ?? 0);
  const { results } = await env.DB.prepare(
    `SELECT l.id, l.url, l.title, l.price, l.address, l.postcode, l.bedrooms, l.floor_label, l.top_prob, l.epc_top, l.image_url,
            l.first_seen, a.name AS agent
       FROM listings l JOIN agents a ON a.id = l.agent_id
      WHERE l.removed_at IS NULL AND l.is_flat = 1 AND l.top_prob >= ?1 AND COALESCE(l.price, 0) <= ?2 AND COALESCE(l.bedrooms, 0) >= ?3
      ORDER BY l.first_seen DESC LIMIT 200`,
  )
    .bind(min, maxPrice, beds)
    .all();
  return json(results);
}

async function admin(req: Request, env: Env, url: URL): Promise<Response> {
  const body = req.method === "POST" ? ((await req.json().catch(() => ({}))) as Record<string, unknown>) : {};

  if (url.pathname === "/admin/agents" && req.method === "POST") {
    const r = await env.DB.prepare("INSERT INTO agents (name, base_url, search_url) VALUES (?, ?, ?) ON CONFLICT(base_url) DO UPDATE SET name = excluded.name, search_url = COALESCE(excluded.search_url, agents.search_url) RETURNING id")
      .bind(String(body.name), String(body.base_url), (body.search_url as string) ?? null)
      .first();
    return json(r);
  }
  if (url.pathname === "/admin/crawl" && req.method === "POST") {
    if (body.agentId) await env.CRAWL.send({ type: "agent", agentId: Number(body.agentId) });
    else await enqueueAllAgents(env);
    return json({ queued: true });
  }
  if (url.pathname === "/admin/opt-out" && req.method === "POST") {
    await env.DB.prepare("UPDATE agents SET status = 'opted_out' WHERE base_url = ?").bind(String(body.base_url)).run();
    await env.DB.prepare("UPDATE listings SET removed_at = datetime('now') WHERE agent_id IN (SELECT id FROM agents WHERE base_url = ?)").bind(String(body.base_url)).run();
    return json({ ok: true });
  }
  // What the crawler sees at a URL, fetched or rendered: for working out why an agent is broken.
  if (url.pathname === "/admin/probe" && req.method === "POST") {
    const target = String(body.url);
    const page = body.render ? await renderPage(env.BROWSER, target) : await politeFetch(target);
    const links = pageLinks(page.html, page.finalUrl);
    return json({
      finalUrl: page.finalUrl,
      bytes: page.html.length,
      title: /<title[^>]*>([^<]*)/i.exec(page.html)?.[1]?.trim(),
      links: links.length,
      groups: urlGroups(links, 1, 25).map((g) => `${g.count} × ${g.shape}  e.g. ${g.examples[0]}`),
    });
  }

  // Run the classifier on hand-supplied listings with a known answer, to measure accuracy.
  // body.model ("clef" | "clef-flash") overrides CLEF_MODEL for this run only.
  if (url.pathname === "/admin/evaluate" && req.method === "POST") {
    const items = (body.items ?? []) as Array<Extracted & { id: string; expectedTop: boolean; expectedFloor?: string }>;
    const model: ClefModel = body.model === "clef" || body.model === "clef-flash" ? body.model : env.CLEF_MODEL;
    const out = [];
    for (const it of items) {
      const c = await classify(env, it, model);
      const p = combineTop(c, null);
      out.push({
        id: it.id,
        expectedTop: it.expectedTop,
        top: p,
        topClef: c.topClef,
        statedTop: c.statedTop,
        floor: c.floorLabel,
        floorConfidence: c.floorConfidence,
        floorUsed: reliableFloor(c),
        floorCorrect: it.expectedFloor ? reliableFloor(c) === it.expectedFloor : undefined,
        isFlat: c.isFlat,
        confident: isConfident(p),
        correct: p >= 0.5 === it.expectedTop,
      });
    }
    const n = Math.max(out.length, 1);
    const sure = out.filter((o) => o.confident);
    const shown = out.filter((o) => o.top >= 0.7);
    return json({
      model,
      accuracy: out.filter((o) => o.correct).length / n,
      confidentAccuracy: sure.filter((o) => o.correct).length / Math.max(sure.length, 1),
      coverage: sure.length / n,
      // The floor the pipeline actually uses (for EPC and display), against hand labels.
      floorAccuracy: out.filter((o) => o.floorCorrect).length / Math.max(out.filter((o) => o.floorCorrect !== undefined).length, 1),
      // What the site would show (top ≥ 0.7): how many are really top floor, and how many top-floor flats it finds.
      sitePrecision: shown.filter((o) => o.expectedTop).length / Math.max(shown.length, 1),
      siteRecall: shown.filter((o) => o.expectedTop).length / Math.max(out.filter((o) => o.expectedTop).length, 1),
      results: out,
    });
  }
  return json({ error: "not found" }, 404);
}

async function enqueueAllAgents(env: Env) {
  const { results } = await env.DB.prepare("SELECT id FROM agents WHERE status NOT IN ('opted_out','blocked')").all<{ id: number }>();
  if (results.length) await env.CRAWL.sendBatch(results.map((r, i) => ({ body: { type: "agent" as const, agentId: r.id }, delaySeconds: i * 30 })));
}

const BOT_PAGE = `<!doctype html><meta charset="utf-8"><title>TopFloorFlatsBot</title>
<body style="font-family:system-ui;max-width:40rem;margin:3rem auto;line-height:1.5">
<h1>TopFloorFlatsBot</h1>
<p>We help buyers find top-floor flats. Our crawler reads public sales listings on estate agent websites, works out which flats are on the top floor, and links every result straight back to the agent's own page. We don't host agents' photos.</p>
<p>We respect robots.txt, crawl slowly and identify ourselves as <code>TopFloorFlatsBot</code>.</p>
<p>Agents who'd rather not be included, or who'd like to send us a direct feed, can email <a href="mailto:hello@topfloorflats.com">hello@topfloorflats.com</a>.</p>
</body>`;
