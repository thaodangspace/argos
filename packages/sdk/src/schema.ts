/**
 * The restricted, serializable schema subset of the Argos v2 author SDK.
 *
 * Only `string`, `number`, `boolean`, `array` (optionally `.max(n)`) and `object` are representable.
 * There are no callbacks, refinements, transforms, coercions, unions or options: every schema is a
 * finite JSON descriptor that the compiler, evaluator and daemon can independently validate and
 * digest. Values crossing the workflow boundary must be finite JSON.
 */

declare const SchemaType: unique symbol;

export type StringSchemaDescriptor = { readonly kind: "string" };
export type NumberSchemaDescriptor = { readonly kind: "number" };
export type BooleanSchemaDescriptor = { readonly kind: "boolean" };
export type ArraySchemaDescriptor = {
  readonly kind: "array";
  readonly item: SchemaDescriptor;
  readonly max: number | null;
};
export type ObjectSchemaDescriptor = {
  readonly kind: "object";
  readonly shape: Readonly<Record<string, SchemaDescriptor>>;
};
export type SchemaDescriptor =
  | StringSchemaDescriptor
  | NumberSchemaDescriptor
  | BooleanSchemaDescriptor
  | ArraySchemaDescriptor
  | ObjectSchemaDescriptor;

/** A typed schema. The optional branded property is type-only; runtime objects hold `descriptor`. */
export interface Schema<T> {
  readonly descriptor: SchemaDescriptor;
  readonly [SchemaType]?: T;
}

export interface ArraySchema<T> extends Schema<T[]> {
  max(n: number): ArraySchema<T>;
}

export interface ObjectSchema<T> extends Schema<T> {}

export type Infer<S> = S extends Schema<infer T> ? T : never;

export interface SchemaFactory {
  string(): Schema<string>;
  number(): Schema<number>;
  boolean(): Schema<boolean>;
  array<T>(item: Schema<T>): ArraySchema<T>;
  object<S extends Record<string, Schema<unknown>>>(
    shape: S,
  ): ObjectSchema<{ [K in keyof S]: Infer<S[K]> }>;
}

function fail(code: string): never {
  throw new Error(code);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function ownKeys(value: object): string[] {
  if (Object.getOwnPropertySymbols(value).length > 0) fail("unsupported_schema_feature");
  return Object.getOwnPropertyNames(value).sort();
}

function ownData(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined || !("value" in descriptor)) fail("unsupported_schema_feature");
  return descriptor.value;
}

function assertExactKeys(record: Record<string, unknown>, expected: readonly string[]): void {
  const keys = ownKeys(record);
  const wanted = [...expected].sort();
  if (keys.length === wanted.length && keys.every((key, index) => key === wanted[index])) return;
  for (const key of keys) {
    if (!wanted.includes(key)) fail("unsupported_schema_feature");
  }
  fail("invalid_schema");
}

function normalizeArrayMax(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    fail("invalid_schema_max");
  }
  return value;
}

function freezeDescriptor(descriptor: SchemaDescriptor): SchemaDescriptor {
  if (descriptor.kind === "array") {
    return Object.freeze({
      kind: "array",
      item: descriptor.item,
      max: descriptor.max,
    });
  }
  if (descriptor.kind === "object") {
    const shape: Record<string, SchemaDescriptor> = Object.create(null) as Record<
      string,
      SchemaDescriptor
    >;
    for (const key of Object.keys(descriptor.shape).sort()) {
      const child = descriptor.shape[key];
      if (child === undefined) fail("invalid_schema");
      Object.defineProperty(shape, key, {
        value: child,
        enumerable: true,
        writable: false,
        configurable: false,
      });
    }
    return Object.freeze({ kind: "object", shape: Object.freeze(shape) });
  }
  return Object.freeze({ kind: descriptor.kind });
}

/**
 * Validate and normalize an untrusted schema descriptor. Rejects extra keys (hooks, transforms,
 * refinements), getters, unknown kinds, cycles and non-integer array bounds.
 */
export function validateSchemaDescriptor(value: unknown): SchemaDescriptor {
  const active = new WeakSet<object>();

  const walk = (node: unknown): SchemaDescriptor => {
    if (!isPlainRecord(node)) fail("invalid_schema");
    if (active.has(node)) fail("invalid_schema");
    active.add(node);
    try {
      const kind = ownData(node, "kind");
      if (kind === "string" || kind === "number" || kind === "boolean") {
        assertExactKeys(node, ["kind"]);
        return freezeDescriptor({ kind });
      }
      if (kind === "array") {
        assertExactKeys(node, ["kind", "item", "max"]);
        const rawMax = ownData(node, "max");
        const max = rawMax === null ? null : normalizeArrayMax(rawMax);
        const item = walk(ownData(node, "item"));
        return freezeDescriptor({ kind: "array", item, max });
      }
      if (kind === "object") {
        assertExactKeys(node, ["kind", "shape"]);
        const shapeValue = ownData(node, "shape");
        if (!isPlainRecord(shapeValue)) fail("invalid_schema");
        if (active.has(shapeValue)) fail("invalid_schema");
        active.add(shapeValue);
        try {
          const shape: Record<string, SchemaDescriptor> = Object.create(null) as Record<
            string,
            SchemaDescriptor
          >;
          for (const key of ownKeys(shapeValue)) {
            if (key.length === 0 || key.includes("\0")) fail("invalid_schema");
            const child = walk(ownData(shapeValue, key));
            Object.defineProperty(shape, key, {
              value: child,
              enumerable: true,
              writable: false,
              configurable: false,
            });
          }
          return freezeDescriptor({ kind: "object", shape });
        } finally {
          active.delete(shapeValue);
        }
      }
      return fail("unsupported_schema_feature");
    } finally {
      active.delete(node);
    }
  };

  return walk(value);
}

/** Read and validate the descriptor carried by a schema object. */
export function schemaDescriptorOf(schema: unknown): SchemaDescriptor {
  if (!isPlainRecord(schema)) fail("invalid_schema");
  const descriptor = ownData(schema, "descriptor");
  return validateSchemaDescriptor(descriptor);
}

function createSchema<T>(descriptor: SchemaDescriptor): Schema<T> {
  return Object.freeze({ descriptor }) as unknown as Schema<T>;
}

function arraySchema<T>(item: Schema<T>, max: number | null): ArraySchema<T> {
  const itemDescriptor = schemaDescriptorOf(item);
  const descriptor = freezeDescriptor({ kind: "array", item: itemDescriptor, max });
  const schema = {
    descriptor,
    max(next: number, ...extra: unknown[]): ArraySchema<T> {
      if (extra.length > 0) fail("unsupported_schema_feature");
      return arraySchema(item, normalizeArrayMax(next));
    },
  };
  return Object.freeze(schema) as unknown as ArraySchema<T>;
}

function defineConstructors(): SchemaFactory {
  return {
    string(...extra: unknown[]) {
      if (extra.length > 0) fail("unsupported_schema_feature");
      return createSchema<string>({ kind: "string" });
    },
    number(...extra: unknown[]) {
      if (extra.length > 0) fail("unsupported_schema_feature");
      return createSchema<number>({ kind: "number" });
    },
    boolean(...extra: unknown[]) {
      if (extra.length > 0) fail("unsupported_schema_feature");
      return createSchema<boolean>({ kind: "boolean" });
    },
    array<T>(item: Schema<T>, ...extra: unknown[]) {
      if (extra.length > 0) fail("unsupported_schema_feature");
      return arraySchema(item, null);
    },
    object<S extends Record<string, Schema<unknown>>>(
      shape: S,
      ...extra: unknown[]
    ): ObjectSchema<{ [K in keyof S]: Infer<S[K]> }> {
      if (extra.length > 0) fail("unsupported_schema_feature");
      if (!isPlainRecord(shape)) fail("invalid_schema");
      const shapeDescriptors: Record<string, SchemaDescriptor> = Object.create(null) as Record<
        string,
        SchemaDescriptor
      >;
      for (const key of ownKeys(shape)) {
        if (key.length === 0 || key.includes("\0")) fail("invalid_schema");
        const child = schemaDescriptorOf(ownData(shape, key));
        Object.defineProperty(shapeDescriptors, key, {
          value: child,
          enumerable: true,
          writable: false,
          configurable: false,
        });
      }
      const descriptor = freezeDescriptor({ kind: "object", shape: shapeDescriptors });
      return createSchema<{ [K in keyof S]: Infer<S[K]> }>(descriptor) as unknown as ObjectSchema<{
        [K in keyof S]: Infer<S[K]>;
      }>;
    },
  };
}

/** The restricted schema constructors. Frozen: no hooks or transforms can be attached. */
export const z: Readonly<SchemaFactory> = Object.freeze(defineConstructors());
