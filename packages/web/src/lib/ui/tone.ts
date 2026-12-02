/**
 * The only tone → class map (spec FR7). A tone must become a class through a literal record like
 * these, never through interpolation: Tailwind's scanner cannot see `bg-{tone}`, so the class would
 * be missing in the production build and in no test.
 *
 * Every value is a **semantic token** from `src/app.css` (`--success`, `--warning`,
 * `--destructive`, `--info`, `--muted`, `--muted-foreground`, `--border`) aliased into `@theme inline`,
 * so one class serves both modes: `.dark` swaps the variables, never the class name. Nothing here
 * names a palette step, which is what lets a status read the same in light and dark. The `accent`
 * tone (a running run/step) is `--info` and not `--primary`: stone's primary is the page ink, so a
 * "Running" badge would read as another neutral.
 */

import type { StatusTone } from "@thaodangspace/argos-core/view";

const TONES = [
  "neutral",
  "accent",
  "success",
  "warning",
  "danger",
] as const satisfies readonly StatusTone[];

/** Label/glyph colour: the tone's text on `--background`, `--card`, or its own quiet background. */
export const TONE_TEXT: Readonly<Record<StatusTone, string>> = {
  neutral: "text-muted-foreground",
  accent: "text-info",
  success: "text-success",
  warning: "text-warning",
  danger: "text-destructive",
};

/**
 * Solid background: dots, bars, and other small filled marks. The neutral tone is a half-strength
 * ink so a pending/skipped mark stays visible while reading quieter than any coloured one.
 */
export const TONE_BG: Readonly<Record<StatusTone, string>> = {
  neutral: "bg-muted-foreground/50",
  accent: "bg-info",
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-destructive",
};

/** Quiet background: badges, chips, and callouts. Pairs with `TONE_TEXT`, which is AA on every tint. */
export const TONE_BG_SOFT: Readonly<Record<StatusTone, string>> = {
  neutral: "bg-muted",
  accent: "bg-info/15",
  success: "bg-success/15",
  warning: "bg-warning/15",
  danger: "bg-destructive/15",
};

/** Border: a card or callout that has to read as its tone without shouting. */
export const TONE_BORDER: Readonly<Record<StatusTone, string>> = {
  neutral: "border-border",
  accent: "border-info/40",
  success: "border-success/40",
  warning: "border-warning/40",
  danger: "border-destructive/40",
};

/** SVG fill: the graph's nodes and markers (a `<marker>` path does not inherit `fill`). */
export const TONE_FILL: Readonly<Record<StatusTone, string>> = {
  neutral: "fill-muted-foreground",
  accent: "fill-info",
  success: "fill-success",
  warning: "fill-warning",
  danger: "fill-destructive",
};

/** One tone → one class; an unknown tone falls back to `neutral` (the raw value stays on `data-tone`). */
export function toneClass(
  map: Readonly<Record<StatusTone, string>>,
  tone: StatusTone | string | undefined,
): string {
  return map[(tone ?? "neutral") as StatusTone] ?? map.neutral;
}

/** The tone ids, for a caller that needs to enumerate them. */
export const TONE_VALUES: readonly StatusTone[] = TONES;
