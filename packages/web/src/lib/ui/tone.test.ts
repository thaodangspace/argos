/**
 * The tone → class map (spec FR14). Every map must cover exactly the `StatusTone` union, and every
 * value must be a semantic-token utility from `src/app.css`: one of the eight semantic colour
 * families, optionally at a Tailwind opacity step (`bg-success/15`). A palette step such as
 * `text-surface-700-300` compiles to nothing now, so it must not come back.
 */

import { describe, expect, it } from "vitest";

import type { StatusTone } from "@thaodangspace/argos-core/view";

import {
  TONE_BG,
  TONE_BG_SOFT,
  TONE_BORDER,
  TONE_FILL,
  TONE_TEXT,
  TONE_VALUES,
  toneClass,
} from "./tone.js";

/** `@thaodangspace/argos-core/view` exports the union but no runtime list, so it is spelled here. */
const TONES = ["neutral", "accent", "success", "warning", "danger"] as const satisfies
  readonly StatusTone[];

const CLASS_SHAPE =
  /^(text|bg|border|fill)-(muted-foreground|muted|primary|success|warning|destructive|info|border)(\/\d+)?$/;

describe("tone maps", () => {
  const maps = {
    TONE_TEXT,
    TONE_BG,
    TONE_BG_SOFT,
    TONE_BORDER,
    TONE_FILL,
  } satisfies Record<string, Readonly<Record<StatusTone, string>>>;

  for (const [name, map] of Object.entries(maps)) {
    it(`${name} covers exactly the StatusTone union`, () => {
      expect(Object.keys(map).sort()).toEqual([...TONES].sort());
    });

    it(`${name} holds only semantic-token class names`, () => {
      for (const value of Object.values(map)) {
        expect(value).toMatch(CLASS_SHAPE);
      }
    });
  }

  it("exports the same tone ids in the same order", () => {
    expect([...TONE_VALUES]).toEqual([...TONES]);
  });

  it("falls back to neutral for an unknown or missing tone", () => {
    expect(toneClass(TONE_TEXT, "mystery" as never)).toBe(TONE_TEXT.neutral);
    expect(toneClass(TONE_TEXT, undefined)).toBe(TONE_TEXT.neutral);
    expect(toneClass(TONE_TEXT, "danger")).toBe(TONE_TEXT.danger);
  });
});
