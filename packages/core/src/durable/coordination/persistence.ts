/**
 * Durable coordination persistence helpers (spec 03 Phase 2).
 *
 * These helpers read and write only through `tx.doc()` / `harness.snapshot()` and the index roster;
 * nothing here scans task records or runs SQL against pi-durable's tables. The index is always the
 * existence check, so a read can never seed a document for an id the index does not list.
 */

import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Harness, JsonObject, SessionDocFamilyToken, Tx } from "@earendil-works/pi-durable";

import { ArgosError } from "../../errors.js";
import {
  AUDIT_PAGE_LIMIT,
  AUDIT_PAGE_SIZE,
  AUDIT_READ_LIMIT,
  AuditPageDocFamily,
  AuditPageSchema,
  CoordinationIndexDoc,
  CoordinationIndexSchema,
  ItemDocFamily,
  auditPageKey,
  copyJsonValue,
  emptyIndex,
  hydrateAuditPageDoc,
  hydrateCoordinationIndex,
  hydrateItemDoc,
  plainDraft,
  plainSnapshot,
  toJsonValue,
  writeDraft,
  type AuditEntry,
  type AuditInput,
  type AuditPage,
  type CoordinationIndex,
  type ItemDoc,
} from "./documents.js";

export type FamilyToken = SessionDocFamilyToken<JsonObject, JsonValue>;
export type Hydrator<T> = (value: unknown) => T;

function schemaMessage(error: { issues: readonly { path: PropertyKey[]; message: string }[] }): string {
  return error.issues
    .slice(0, 20)
    .map((issue) => `${issue.path.length === 0 ? "<root>" : issue.path.map(String).join(".")}: ${issue.message}`)
    .join("; ");
}

export async function readIndexSnapshot(
  harness: Harness,
  context: Context,
): Promise<CoordinationIndex> {
  const value = await harness.snapshot(CoordinationIndexDoc, context);
  if (value === undefined) return emptyIndex();
  return hydrateCoordinationIndex(plainSnapshot(value));
}

export async function readIndexInTx(tx: Tx): Promise<CoordinationIndex> {
  const draft = await tx.doc(CoordinationIndexDoc);
  return hydrateCoordinationIndex(plainDraft(draft));
}

export async function writeIndexInTx(tx: Tx, index: CoordinationIndex): Promise<void> {
  const parsed = CoordinationIndexSchema.safeParse(index);
  if (!parsed.success) {
    throw new ArgosError(
      "invalid_request",
      `coordination index cannot be stored (${schemaMessage(parsed.error)})`,
    );
  }
  const draft = await tx.doc(CoordinationIndexDoc);
  writeDraft(draft, parsed.data);
}

export async function readFamilySnapshot<T>(
  harness: Harness,
  context: Context,
  token: FamilyToken,
  key: string,
  hydrate: Hydrator<T>,
): Promise<T | undefined> {
  const value = await harness.snapshot(token, key, context);
  if (value === undefined) return undefined;
  return hydrate(plainSnapshot(value));
}

/**
 * Read a family document the caller's index already lists. The seed is an empty object: a missing
 * row then fails hydration instead of being resurrected from a valid seed (fail closed).
 */
export async function readFamilyInTx<T>(
  tx: Tx,
  token: FamilyToken,
  key: string,
  hydrate: Hydrator<T>,
): Promise<T> {
  const draft = await tx.doc(token, key, {});
  return hydrate(plainDraft(draft));
}

export async function writeFamilyInTx(
  tx: Tx,
  token: FamilyToken,
  key: string,
  value: unknown,
): Promise<void> {
  const json = toJsonValue(value);
  const draft = await tx.doc(token, key, json);
  writeDraft(draft, json);
}

export async function retireFamilyInTx(tx: Tx, token: FamilyToken, key: string): Promise<void> {
  await tx.retireDoc(token, key);
}

export async function readItemDocInTx(
  tx: Tx,
  index: CoordinationIndex,
  itemId: string,
): Promise<ItemDoc | undefined> {
  if (!index.items.includes(itemId)) return undefined;
  return readFamilyInTx(tx, ItemDocFamily, itemId, hydrateItemDoc);
}

export async function readItemDocSnapshot(
  harness: Harness,
  context: Context,
  index: CoordinationIndex,
  itemId: string,
): Promise<ItemDoc | undefined> {
  if (!index.items.includes(itemId)) return undefined;
  const doc = await readFamilySnapshot(harness, context, ItemDocFamily, itemId, hydrateItemDoc);
  if (doc === undefined) {
    throw new ArgosError(
      "invalid_request",
      `stored coordination item ${JSON.stringify(itemId)} is indexed but its document is missing`,
    );
  }
  return doc;
}

export async function readEntitySnapshot<T>(
  harness: Harness,
  context: Context,
  token: FamilyToken,
  key: string,
  hydrate: Hydrator<T>,
  what: string,
): Promise<T | undefined> {
  const doc = await readFamilySnapshot(harness, context, token, key, hydrate);
  if (doc === undefined) {
    throw new ArgosError(
      "invalid_request",
      `stored coordination ${what} ${JSON.stringify(key)} is indexed but its document is missing`,
    );
  }
  return doc;
}

// ------------------------------------------------------------------ paged bounded audit

async function writeAuditPage(tx: Tx, page: AuditPage): Promise<void> {
  const parsed = AuditPageSchema.safeParse(page);
  if (!parsed.success) {
    throw new ArgosError(
      "invalid_request",
      `coordination audit page cannot be stored (${schemaMessage(parsed.error)})`,
    );
  }
  await writeFamilyInTx(tx, AuditPageDocFamily, auditPageKey(page.page), parsed.data);
}

/**
 * Append audit entries (sequential `seq`) to the last page or a new page, then retire the oldest
 * page(s) past {@link AUDIT_PAGE_LIMIT}. Essential state (blockers, claims, unknown operations,
 * evidence provenance) lives outside audit and is never trimmed here.
 */
export async function appendAudit(
  tx: Tx,
  index: CoordinationIndex,
  inputs: readonly AuditInput[],
): Promise<void> {
  if (inputs.length === 0) return;
  let lastPage: AuditPage | undefined;
  let lastPageNumber: number | undefined;

  const loadLast = async (): Promise<AuditPage | undefined> => {
    const pages = index.audit.pages;
    if (pages.length === 0) return undefined;
    const number = pages[pages.length - 1];
    if (number === undefined) return undefined;
    if (lastPage !== undefined && lastPageNumber === number) return lastPage;
    const page = await readFamilyInTx(tx, AuditPageDocFamily, auditPageKey(number), hydrateAuditPageDoc);
    if (page.page !== number) {
      throw new ArgosError("invalid_request", "coordination audit page number does not match its index entry");
    }
    lastPage = page;
    lastPageNumber = number;
    return page;
  };

  for (const input of inputs) {
    const seq = index.audit.nextSeq;
    index.audit.nextSeq = seq + 1;
    const entry: AuditEntry = { ...input, seq };
    let page = await loadLast();
    if (page === undefined || page.entries.length >= AUDIT_PAGE_SIZE) {
      const number = index.audit.nextPage;
      index.audit.nextPage = number + 1;
      page = { page: number, entries: [] };
      index.audit.pages.push(number);
    }
    page.entries.push(entry);
    await writeAuditPage(tx, page);
    lastPage = page;
    lastPageNumber = page.page;

    while (index.audit.pages.length > AUDIT_PAGE_LIMIT) {
      const oldest = index.audit.pages.shift();
      if (oldest === undefined) break;
      await retireFamilyInTx(tx, AuditPageDocFamily, auditPageKey(oldest));
      index.audit.droppedPages += 1;
      if (oldest === lastPageNumber) {
        lastPage = undefined;
        lastPageNumber = undefined;
      }
    }
  }
  // Keep the copied page object detached from any earlier snapshot; index stores numbers only.
  void copyJsonValue(index.audit.pages);
}

export interface AuditReadOptions {
  readonly limit?: number;
  /** Return only entries with `seq < beforeSeq` (newest-first pagination). */
  readonly beforeSeq?: number;
}

export interface AuditReadResult {
  readonly entries: readonly AuditEntry[];
  readonly truncated: boolean;
  readonly pagesRetained: number;
  readonly droppedPages: number;
}

export async function readAuditEntries(
  harness: Harness,
  context: Context,
  index: CoordinationIndex,
  options: AuditReadOptions = {},
): Promise<AuditReadResult> {
  const requested = options.limit ?? AUDIT_READ_LIMIT;
  const limit = Math.max(1, Math.min(Math.trunc(requested), AUDIT_READ_LIMIT));
  const beforeSeq = options.beforeSeq;
  const entries: AuditEntry[] = [];
  let truncated = false;

  const pages = [...index.audit.pages].reverse();
  outer: for (const pageNumber of pages) {
    const page = await readEntitySnapshot(
      harness,
      context,
      AuditPageDocFamily,
      auditPageKey(pageNumber),
      hydrateAuditPageDoc,
      "audit page",
    );
    if (page === undefined) continue;
    if (page.page !== pageNumber) {
      throw new ArgosError(
        "invalid_request",
        `stored coordination audit page ${JSON.stringify(auditPageKey(pageNumber))} has a mismatched page number`,
      );
    }
    const newestFirst = [...page.entries].reverse();
    for (const entry of newestFirst) {
      if (beforeSeq !== undefined && entry.seq >= beforeSeq) continue;
      if (entries.length >= limit) {
        truncated = true;
        break outer;
      }
      entries.push(entry);
    }
  }

  return {
    entries,
    truncated,
    pagesRetained: index.audit.pages.length,
    droppedPages: index.audit.droppedPages,
  };
}
