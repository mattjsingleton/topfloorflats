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
  not_stated: "The floor is not stated in the text or on the floorplan",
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

export async function classify(env: Env, listing: Extracted): Promise<Classification> {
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

  const res = (await env.AI.run("@cf/cloudflare/clef" as never, {
    model: env.CLEF_MODEL,
    state,
    ...(images.length ? { images } : {}),
    questions: {
      is_flat: {
        type: "noul",
        instructions: "Is this property a flat, apartment, maisonette or penthouse (rather than a house or bungalow)?",
      },
      floor: {
        type: "choice",
        instructions:
          "Which floor of the building is the flat's main living floor on? Use floor names in the text and labels on the floorplan image (e.g. 'Third Floor').",
        criteria: FLOOR_OPTIONS,
      },
      stated_top: {
        type: "noul",
        instructions:
          "Does the listing explicitly say the flat is on the top floor (e.g. 'top floor', 'penthouse', 'top-floor apartment', 'occupies the upper floors', 'no one above')?",
      },
      top_floor: {
        type: "noul",
        instructions:
          "Taking all evidence together (text, floorplan, mentions of loft access, skylights, sloping ceilings, roof terrace, being the uppermost storey), is this flat on the top floor of its building, with no other flat above it?",
        criteria: {
          true: "Top floor: nothing but roof or loft above it.",
          false: "Another flat or floor is above it, or it is a house.",
        },
      },
    },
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

/** Combine Clef's view, an explicit "top floor" statement and the EPC register. */
export function combineTop(c: Pick<Classification, "statedTop" | "topClef">, epcTop: boolean | null): number {
  if (epcTop === true) return Math.max(0.95, c.topClef);
  if (epcTop === false) return Math.min(0.1, c.topClef);
  return Math.max(c.topClef, c.statedTop * 0.95);
}
