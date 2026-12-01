/**
 * Transient action feedback (spec FR14): every failure is shown with its stable code, never prose.
 * A toast never replaces the page state — the page always re-reads after an action.
 *
 * The rendering is one document-wide `Toaster` (the vendored `ui/sonner`) in `routes/+layout.svelte`,
 * and the forwarding target is `svelte-sonner`'s module-level `toast` (spec FR10). This module stays
 * the **only** thing a page or a run action touches: `push(msg, {tone, code})` appends to `items`
 * (the page's own record) **and** forwards to sonner under the same id, so `items` and the rendered
 * toasts cannot disagree about which toasts exist. The stable `code` is the toast's description —
 * never prose.
 */

import { toast } from "svelte-sonner";

export type ToastTone = "info" | "success" | "error";

export interface Toast {
  readonly id: number;
  readonly tone: ToastTone;
  readonly message: string;
  readonly code?: string;
}

export const TOAST_TTL_MS = 6_000;

/**
 * Sonner keys a rendered toast by the id it is handed, so the counter is module-level: two stores
 * alive in the same document (a route's and a page's) must not both hand out `"1"`, or the second
 * toast would replace the first instead of stacking beside it.
 */
let nextToastId = 1;

export class ToastStore {
  items = $state<Toast[]>([]);
  #timers = new Map<number, ReturnType<typeof setTimeout>>();

  push(message: string, options: { readonly tone?: ToastTone; readonly code?: string } = {}): number {
    const id = nextToastId++;
    const tone = options.tone ?? "info";
    this.items = [
      ...this.items,
      {
        id,
        tone,
        message,
        ...(options.code === undefined ? {} : { code: options.code }),
      },
    ];
    // Sonner keys a toast by the id it is handed, so `dismiss` needs no second bookkeeping map.
    // `duration` keeps sonner's auto-dismiss on the same TTL as this store's own timer; without it a
    // success toast would vanish before `items` dropped it.
    toast[tone](message, {
      id: String(id),
      description: options.code ?? "",
      duration: TOAST_TTL_MS,
    });
    const timer = setTimeout(() => {
      this.dismiss(id);
    }, TOAST_TTL_MS);
    this.#timers.set(id, timer);
    return id;
  }

  dismiss(id: number): void {
    const timer = this.#timers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#timers.delete(id);
    }
    toast.dismiss(String(id));
    this.items = this.items.filter((entry) => entry.id !== id);
  }

  clear(): void {
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    // No argument is sonner's "dismiss them all": `clear()` means the stack is empty now.
    toast.dismiss();
    this.items = [];
  }
}
