// Floor classification with Cloudflare's Clef decision model.
// Clef answers typed questions with probabilities, and reads the floorplan image.

import type { Env } from "./env";
import type { Extracted } from "./spec";
import { fetchImageBase64 } from "./fetcher";

export const FLOOR_OPTIONS = {
  lower_ground: "Lower ground or basement floor",
  ground: "Ground floor or raised ground floor",
  first: "First floor",
  second: "Second floor",
  third: "Third floor",
  fourth: "Fourth floor",
  fifth_plus: "Fifth floor or higher",
  not_stated: "No floor is named in the text or labelled on the floorplan ('top floor' on its own does not name a floor)",
} as const;

/** The questions Clef answers for every listing. Measured with /admin/evaluate on
 *  test/known-listings.json (tuning set) and test/holdout-listings.json (holdout). */
export const QUESTIONS = {
  is_flat: {
    type: "noul",
    instructions: "Is this property a flat, apartment, maisonette or penthouse (rather than a house or bungalow)?",
  },
  floor: {
    type: "choice",
    instructions:
      "Which floor of the building is the flat on? Answer only from a floor that is named in the text (e.g. 'second floor flat', 'third and top floor') or labelled on the floorplan image (e.g. 'Third Floor'). Words like 'top floor', 'upper floor', 'uppermost' or 'penthouse' do not name a floor, so on their own they mean not_stated. For a maisonette over several floors, choose its highest floor.",
    criteria: FLOOR_OPTIONS,
  },
  stated_top: {
    type: "noul",
    instructions:
      "Does the listing explicitly say that this flat is on the top floor (e.g. 'top floor flat', 'third and top floor', 'uppermost floor', 'penthouse')? It must describe this flat: a different flat, a communal roof terrace or a room in a house being on the top floor does not count.",
  },
  top_floor: {
    type: "noul",
    instructions:
      "Is this flat on the top floor of its building, with no other flat or storey above it, only roof or loft? Evidence for yes: the listing says this flat is on the top or uppermost floor; loft access or sole use of the loft; vaulted or sloping ceilings, skylights, Velux windows or eaves storage; or storey arithmetic, such as a second floor flat in a three-storey building. Evidence for no: a lower floor in a taller building, or another flat above it. A floor number on its own (such as 'Third Floor' on a floorplan) does not show whether it is the top floor. If the property is a house or bungalow, answer no.",
    criteria: {
      true: "Top floor: nothing but roof or loft above it.",
      false: "Another flat or floor is above it, or it is a house.",
    },
  },
} as const;

export interface Classification {
  isFlat: number;
  floorLabel: keyof typeof FLOOR_OPTIONS;
  floorConfidence: number;
  statedTop: number;
  topClef: number;
}

type ClefAnswer =
  | { type: "noul"; noul: number }
  | { type: "choice"; choice: string; probabilities: Record<string, number>; confidence: number };

export type ClefModel = "clef" | "clef-flash";

/** Each Clef variant is its own Workers AI model, and its `model` field must match the ID. */
export function clefModelId(model: string): `@cf/cloudflare/${ClefModel}` {
  if (model !== "clef" && model !== "clef-flash") throw new Error(`unknown CLEF_MODEL "${model}" (use clef or clef-flash)`);
  return `@cf/cloudflare/${model}`;
}

export async function classify(env: Env, listing: Extracted, model: ClefModel = env.CLEF_MODEL): Promise<Classification> {
  const images = [];
  if (listing.floorplan) {
    const img = await fetchImageBase64(listing.floorplan).catch(() => undefined);
    if (img) images.push(img);
  }

  const state = {
    title: listing.title,
    address: listing.address,
    property_type: listing.propertyType,
    bedrooms: listing.bedrooms,
    key_features: listing.features?.slice(0, 20),
    description: listing.description?.slice(0, 6000),
    floorplan_attached: images.length > 0,
  };

  const res = (await env.AI.run(clefModelId(model) as never, {
    model,
    state,
    ...(images.length ? { images } : {}),
    questions: QUESTIONS,
  } as never)) as unknown as { answers: Record<string, ClefAnswer> };

  const a = res.answers;
  const noul = (k: string) => (a[k]?.type === "noul" ? (a[k] as { noul: number }).noul : 0);
  const floor = a.floor?.type === "choice" ? a.floor : undefined;
  return {
    isFlat: noul("is_flat"),
    floorLabel: (floor?.choice as keyof typeof FLOOR_OPTIONS) ?? "not_stated",
    floorConfidence: floor?.confidence ?? 0,
    statedTop: noul("stated_top"),
    topClef: noul("top_floor"),
  };
}

/** The floor, if Clef is sure enough of it to compare with EPC data or show on the site.
 *  Unnamed floors come back as a low-confidence spread over options, often "fifth_plus". */
export function reliableFloor(c: Pick<Classification, "floorLabel" | "floorConfidence">): keyof typeof FLOOR_OPTIONS {
  return c.floorConfidence >= 0.5 ? c.floorLabel : "not_stated";
}

const HOUSE = /\b(house|bungalow|cottage|detached|terraced?|townhouse|plot|land)\b/i;
const FLAT = /\b(flat|apartment|maisonette|penthouse|studio)\b/i;

/** Clearly a house, so not worth asking Clef. Cautious: the title or type must say house and
 *  nothing (title, type, features, description) may say flat. Schema types are often generic:
 *  Winkworth marks every listing "House", "1 bedroom flat/apartment" included. */
export function obviousHouse(x: Pick<Extracted, "title" | "propertyType" | "features" | "description">): boolean {
  const says = `${x.propertyType ?? ""} ${x.title ?? ""}`;
  const all = `${says} ${(x.features ?? []).join(" ")} ${x.description ?? ""}`;
  return HOUSE.test(says) && !FLAT.test(all);
}

/** A top-floor probability far enough from 0.5 to act on. The site shows ≥ 0.7. */
export const isConfident = (p: number) => p >= 0.7 || p <= 0.3;

/** Combine Clef's view, an explicit "top floor" statement and the EPC register. */
export function combineTop(c: Pick<Classification, "statedTop" | "topClef">, epcTop: boolean | null): number {
  if (epcTop === true) return Math.max(0.95, c.topClef);
  if (epcTop === false) return Math.min(0.1, c.topClef);
  return Math.max(c.topClef, c.statedTop * 0.95);
}
