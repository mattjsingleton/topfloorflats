import type { PageServerLoad } from "./$types";

export interface Listing {
  id: number;
  url: string;
  title: string | null;
  price: number | null;
  address: string | null;
  bedrooms: number | null;
  floor_label: string | null;
  top_prob: number;
  epc_top: number | null;
  agent: string;
  first_seen: string;
}

export const load: PageServerLoad = async ({ platform, url, setHeaders }) => {
  const maxPrice = Number(url.searchParams.get("max") ?? 0) || 10_000_000;
  const beds = Number(url.searchParams.get("beds") ?? 0) || 0;
  const sure = url.searchParams.get("sure") === "1";
  const area = (url.searchParams.get("area") ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const db = platform?.env.DB;
  if (!db) return { listings: [] as Listing[], filters: { maxPrice, beds, sure, area }, areas: [] as string[] };

  const { results } = await db
    .prepare(
      `SELECT l.id, l.url, l.title, l.price, l.address, l.bedrooms, l.floor_label, l.top_prob, l.epc_top, l.first_seen, a.name AS agent
         FROM listings l JOIN agents a ON a.id = l.agent_id
        WHERE l.removed_at IS NULL AND l.is_flat = 1 AND l.top_prob >= ?1
          AND COALESCE(l.price, 0) <= ?2 AND COALESCE(l.bedrooms, 0) >= ?3
          AND (?4 = '' OR l.postcode LIKE ?4 || '%')
        ORDER BY l.top_prob >= 0.9 DESC, l.first_seen DESC
        LIMIT 200`,
    )
    .bind(sure ? 0.9 : 0.7, maxPrice, beds, area)
    .all<Listing>();
  const areas = await db
    .prepare("SELECT DISTINCT substr(postcode, 1, instr(postcode || ' ', ' ') - 1) AS a FROM listings WHERE removed_at IS NULL AND is_flat = 1 AND postcode IS NOT NULL ORDER BY a")
    .all<{ a: string }>();

  setHeaders({ "cache-control": "public, max-age=300" });
  return { listings: results, filters: { maxPrice, beds, sure, area }, areas: areas.results.map((r) => r.a) };
};
