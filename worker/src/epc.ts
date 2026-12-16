// Optional EPC register lookup. Domestic EPC records give each flat's floor
// level and whether it is on the building's top storey. Agents rarely publish
// the flat number, so we look at every certificate in the building and work
// out its highest floor: if the listing's floor equals that, it's the top.
//
// Needs a free API key (EPC_AUTH = "email:apikey") and a full postcode.

import type { Env } from "./env";

export interface EpcBuilding {
  /** Highest floor number seen in the building's certificates (0 = ground). */
  maxFloor?: number;
  /** Number of certificates matched to the building. */
  certificates: number;
}

interface EpcRow {
  address?: string;
  "floor-level"?: string;
  "flat-top-storey"?: string;
}

const STOP = new Set(["flat", "apartment", "the", "london", "kent", "beckenham", "bromley"]);
const tokens = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, " ")
      .split(/\s+/)
      .filter((t) => t.length > 2 && !STOP.has(t) && !/^\d+$/.test(t)),
  );

export function floorNumber(level?: string): number | undefined {
  if (!level) return undefined;
  const l = level.toLowerCase().trim();
  if (/basement|lower ground|^-1$/.test(l)) return -1;
  if (/ground|^0+$/.test(l)) return 0;
  const m = /(\d+)/.exec(l);
  return m ? Number(m[1]) : undefined;
}

export const FLOOR_INDEX: Record<string, number> = {
  lower_ground: -1,
  ground: 0,
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth_plus: 5,
};

export async function lookupBuilding(env: Env, address: string, postcode?: string): Promise<EpcBuilding | undefined> {
  if (!env.EPC_AUTH || !postcode || !/\d[A-Z]{2}$/.test(postcode)) return undefined;
  const url = `${env.EPC_API_BASE}/domestic/search?postcode=${encodeURIComponent(postcode)}&size=500`;
  const res = await fetch(url, {
    headers: { accept: "application/json", authorization: `Basic ${btoa(env.EPC_AUTH)}` },
  });
  if (!res.ok) return undefined;
  const rows = ((await res.json()) as { rows?: EpcRow[] }).rows ?? [];
  return summariseBuilding(address, rows);
}

export function summariseBuilding(address: string, rows: EpcRow[]): EpcBuilding | undefined {
  const want = tokens(address);
  if (!want.size) return undefined;
  const matches = rows.filter((r) => {
    if (!r.address) return false;
    const have = tokens(r.address);
    const hit = [...want].filter((t) => have.has(t)).length;
    return hit / want.size >= 0.6;
  });
  if (!matches.length) return undefined;
  const floors = matches.map((r) => floorNumber(r["floor-level"])).filter((n): n is number => n != null);
  return { maxFloor: floors.length ? Math.max(...floors) : undefined, certificates: matches.length };
}

/** true/false when the EPC data settles it, null otherwise. */
export function epcSaysTop(building: EpcBuilding | undefined, floorLabel: string): boolean | null {
  if (!building || building.maxFloor == null || building.certificates < 2) return null;
  const f = FLOOR_INDEX[floorLabel];
  if (f == null) return null;
  return f >= building.maxFloor;
}
