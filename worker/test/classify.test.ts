import { describe, expect, it } from "vitest";
import { QUESTIONS, clefModelId, isConfident, reliableFloor } from "../src/classify";

describe("Clef model", () => {
  it("calls the Workers AI model that matches CLEF_MODEL", () => {
    expect(clefModelId("clef-flash")).toBe("@cf/cloudflare/clef-flash");
    expect(clefModelId("clef")).toBe("@cf/cloudflare/clef");
    expect(() => clefModelId("clef-2")).toThrow(/unknown CLEF_MODEL/);
  });
  it("treats 0.3–0.7 as unsure", () => {
    expect([0.05, 0.3, 0.5, 0.69, 0.7, 0.99].map(isConfident)).toEqual([true, true, false, false, true, true]);
  });
});

describe("floor answer", () => {
  it("is only used when Clef is reasonably sure of it", () => {
    expect(reliableFloor({ floorLabel: "third", floorConfidence: 0.73 })).toBe("third");
    // Seen in evaluation: unnamed top floors come back as a low-confidence "fifth_plus",
    // which would make the EPC check call any building's top floor a match.
    expect(reliableFloor({ floorLabel: "fifth_plus", floorConfidence: 0.09 })).toBe("not_stated");
  });
  it("keeps Clef question schema valid", () => {
    // Clef allows 2–255 choice options and requires instructions on every question.
    expect(Object.keys(QUESTIONS.floor.criteria).length).toBeGreaterThanOrEqual(2);
    for (const q of Object.values(QUESTIONS)) expect(q.instructions.length).toBeGreaterThan(20);
  });
});
