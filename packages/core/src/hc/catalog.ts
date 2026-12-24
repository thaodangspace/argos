/**
 * Argos v2 `hc` (herdr-core) template catalog.
 *
 * `templates.list` is the only source of usable `hc/<template>` targets; a template whose entry
 * carries an `error` is not offered. The catalog also accepts the documented `herdr` /
 * `herdr-core` provider aliases for target lookup while keeping canonical `hc/<template>` keys.
 */

import type { HcPort, HcTemplate } from "./port.js";

/** The canonical provider id. `herdr`/`herdr-core` are accepted as aliases. */
export const HC_PROVIDER = "hc";

/** Providers that mean herdr-core when they appear in a resolved agent target. */
const HC_PROVIDERS: ReadonlySet<string> = new Set<string>([HC_PROVIDER, "herdr", "herdr-core"]);

/**
 * The canonical `hc/<template>` target for one resolved `provider/model`, or `undefined` when the
 * target belongs to another executor.
 */
export function hcTargetOf(target: string): string | undefined {
  const slash = target.indexOf("/");
  if (slash < 0) return undefined;
  const provider = target.slice(0, slash).trim().toLowerCase();
  const template = target.slice(slash + 1).trim();
  if (!HC_PROVIDERS.has(provider) || template.length === 0) return undefined;
  return `${HC_PROVIDER}/${template}`;
}

/**
 * The `hc/<template>` targets a core offers, built from one `templates.list`. A template whose
 * entry carries an `error` is not usable and is therefore absent.
 */
export class HcCatalog {
  readonly #targets: ReadonlySet<string>;
  readonly #canonical: readonly string[];

  private constructor(targets: ReadonlySet<string>, canonical: readonly string[]) {
    this.#targets = targets;
    this.#canonical = canonical;
  }

  /** Build the catalog from a `templates.list` response. */
  static fromTemplates(templates: readonly HcTemplate[]): HcCatalog {
    const targets = new Set<string>();
    for (const template of templates) {
      if (template.error !== null) continue;
      const name = template.name.trim();
      if (name.length === 0) continue;
      targets.add(`${HC_PROVIDER}/${name}`);
    }
    return new HcCatalog(targets, [...targets].sort());
  }

  /** Load the catalog from a port (`templates.list`). */
  static async load(port: HcPort): Promise<HcCatalog> {
    return HcCatalog.fromTemplates(await port.templatesList());
  }

  /** Is this `hc/<template>` target (or an alias provider spelling) in the catalog? */
  has(target: string): boolean {
    const canonical = hcTargetOf(target);
    return canonical !== undefined && this.#targets.has(canonical);
  }

  /** Every canonical `hc/<template>`, sorted, for diagnostics. */
  get targets(): readonly string[] {
    return this.#canonical;
  }
}
