#!/usr/bin/env node
/**
 * The Argos logo generator — one deterministic SVG, no dependencies, no network.
 *
 * `npm run logo` writes the project mark to the one place the project displays it,
 * `packages/web/static/argos-logo.svg` (SvelteKit's `static/` root, so the built UI serves it at
 * `/ui/argos-logo.svg`; `src/app.html` links it as the favicon and the layout header draws it as the
 * brand). The output is byte-stable: running it twice produces the same file, so a commit that
 * changes the mark is a real diff and one that does not is no diff.
 *
 * The colours are the stylesheet's own tokens converted to sRGB (`oklch` is not safe in every
 * consumer of a standalone SVG — a README, a favicon cache, an image viewer):
 *
 *   background  `--background` dark (`oklch(0.147 0.004 49.25)` → `#0c0a09`, stone 950)
 *   strokes     `--foreground` dark (`oklch(0.985 0.001 106.423)` → `#fafaf9`, stone 50)
 *   eye         `--info`          (`oklch(0.515 0.18 258)` → `#1062cc`, the running/in-use blue)
 *
 * Usage (from the repository root):
 *
 *   npm run logo                       # npm script: writes the project logo
 *   node --experimental-strip-types generate-argos-logo.ts [--out <file>] [--stdout]
 *
 * `--out -` or `--stdout` prints the SVG instead of writing it. The mark is drawn as an "A" whose
 * counter holds a watching eye: Argos is the engine that watches a workflow, and the eye is the one
 * accent — the same blue the UI paints a live run with.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const BG = "#0c0a09";
const INK = "#fafaf9";
const EYE = "#1062cc";

const SIZE = 128;
const STROKE = 12;

/** The generated mark, as one newline-terminated SVG document. */
export function argosLogoSvg(): string {
  // The "A": apex, two legs, one crossbar. The apex is inset from the top edge by the same optical
  // margin the feet leave at the bottom, so the glyph sits centred in the tile.
  const apex = { x: 64, y: 28 };
  const left = { x: 30, y: 100 };
  const right = { x: 98, y: 100 };
  // The crossbar meets the legs where they actually are at `y` (no guessed endpoints), so the join is
  // exact at any stroke width.
  const barY = 80;
  const at = (leg: { x: number; y: number }, y: number) =>
    apex.x + ((leg.x - apex.x) * (y - apex.y)) / (leg.y - apex.y);
  const barLeft = at(left, barY);
  const barRight = at(right, barY);
  // The one accent: the watching eye, resting in the counter just above the crossbar. The counter is
  // a triangle, so the eye is sized against its narrowest point (the circle's own top edge) and
  // placed so it clears the bar — it never overlaps a stroke at any size.
  const eye = { r: 7.5, gap: 1 };
  const eyeY = barY - STROKE / 2 - eye.gap - eye.r;

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}" role="img" aria-labelledby="argos-logo-title">`,
    `  <title id="argos-logo-title">Argos</title>`,
    `  <rect width="${SIZE}" height="${SIZE}" rx="28" fill="${BG}"/>`,
    `  <g fill="none" stroke="${INK}" stroke-width="${STROKE}" stroke-linecap="round" stroke-linejoin="round">`,
    `    <path d="M${apex.x} ${apex.y} L${left.x} ${left.y}"/>`,
    `    <path d="M${apex.x} ${apex.y} L${right.x} ${right.y}"/>`,
    `    <path d="M${barLeft.toFixed(2)} ${barY} L${barRight.toFixed(2)} ${barY}" stroke-linecap="butt"/>`,
    `  </g>`,
    `  <circle cx="${apex.x}" cy="${eyeY}" r="${eye.r}" fill="${EYE}"/>`,
    `</svg>`,
    ``,
  ].join("\n");
}

/** Where the project logo lives: the UI's static root, served by `argos serve` under `/ui`. */
export const DEFAULT_LOGO_PATH = "packages/web/static/argos-logo.svg";

export interface LogoOptions {
  out?: string;
  stdout?: boolean;
}

/** The repository root: this file's own directory (the generator lives at the root on purpose). */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)));

/** Write (or print) the logo. Returns the absolute path written, or `null` for `--stdout`. */
export function generateArgosLogo(options: LogoOptions = {}): string | null {
  const svg = argosLogoSvg();
  if (options.stdout || options.out === "-") {
    process.stdout.write(svg);
    return null;
  }
  const target = resolve(REPO_ROOT, options.out ?? DEFAULT_LOGO_PATH);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, svg);
  return target;
}

/** A one-line, reader-friendly path: repository-relative inside the repo, absolute outside it. */
function displayPath(target: string): string {
  const rel = relative(REPO_ROOT, target);
  return rel.startsWith("..") ? target : rel;
}

function main(argv: readonly string[]): number {
  let out: string | undefined;
  let stdout = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--out") {
      const value = argv[i + 1];
      if (value === undefined) {
        process.stderr.write("generate-argos-logo: --out needs a path\n");
        return 1;
      }
      out = value;
      i += 1;
    } else if (arg.startsWith("--out=")) {
      out = arg.slice("--out=".length);
    } else if (arg === "--stdout") {
      stdout = true;
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        "usage: generate-argos-logo [--out <file>] [--stdout]\n" +
          `  default out: ${DEFAULT_LOGO_PATH}\n`,
      );
      return 0;
    } else {
      process.stderr.write(`generate-argos-logo: unknown argument ${arg}\n`);
      return 1;
    }
  }

  const written = generateArgosLogo({ out, stdout });
  if (written !== null) {
    process.stdout.write(`wrote ${displayPath(written)}\n`);
  }
  return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
