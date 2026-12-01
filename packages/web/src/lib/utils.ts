/**
 * The one class-merging helper (spec FR3): the vendored shadcn-svelte components compose their class
 * strings through `cn()`, and `tailwind-merge` is what lets a caller's class win over a variant's
 * conflicting utility instead of both landing in the attribute.
 *
 * `#lib/utils` is the spec's import spelling; the registry emits `$UTILS$.js`, which is normalized
 * to this path when a component is vendored (spec FR2).
 */

import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

export type WithoutChild<T> = T extends { child?: unknown } ? Omit<T, "child"> : T;
export type WithoutChildren<T> = T extends { children?: unknown } ? Omit<T, "children"> : T;
export type WithoutChildrenOrChild<T> = WithoutChildren<WithoutChild<T>>;
export type WithElementRef<T, U extends HTMLElement = HTMLElement> = T & { ref?: U | null };
