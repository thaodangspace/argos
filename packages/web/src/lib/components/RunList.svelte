<script lang="ts">
  /**
   * The chronological run list (GitHub Actions' "Workflow runs"): one flat list, newest start first,
   * split by the reader's day, with one global "Load more" instead of per-workflow pagination.
   *
   * Flat is the point: grouping by workflow hides the interleaving of two schedules, which is exactly
   * the question an operator asks ("which workflow ran before this one?").
   */
  import type { DaySectionView, RunView } from "@thaodangspace/argos-core/view";

  import { Button } from "#lib/components/ui/button";
  import { Card } from "#lib/components/ui/card";
  import RunRow from "./RunRow.svelte";

  let {
    days,
    pageSize = 25,
    relative = "start",
    showPlaybook = false,
    showProject = false,
  }: {
    days: readonly DaySectionView[];
    pageSize?: number;
    relative?: "start" | "activity";
    showPlaybook?: boolean;
    showProject?: boolean;
  } = $props();

  let pages = $state(1);

  const rows = $derived(days.flatMap((day) => day.runs.map((run) => ({ day, run }))));
  const visible = $derived(rows.slice(0, pages * pageSize));
  const remaining = $derived(rows.length - visible.length);

  /** Re-fold the visible prefix into day sections, keeping each section's label. */
  const sections = $derived.by(() => {
    const out: { day: string; label: string; runs: RunView[] }[] = [];
    for (const entry of visible) {
      const last = out.at(-1);
      if (last === undefined || last.day !== entry.day.day) {
        out.push({ day: entry.day.day, label: entry.day.label, runs: [entry.run] });
      } else {
        last.runs.push(entry.run);
      }
    }
    return out;
  });

  // The card is the list's frame, not a card per run: no gap, no padding, one border.
  const FRAME = "gap-0 overflow-hidden rounded-lg py-0 shadow-none";
  const DAY_HEADING =
    "sticky top-0 z-[1] m-0 border-b border-border bg-muted px-3.5 py-1 text-[11px] font-semibold uppercase tracking-[0.04em] text-muted-foreground";
  const LOAD_MORE =
    "h-auto w-full justify-center rounded-none border-t border-border py-2.5 text-[12px] font-normal text-primary";
</script>

<Card class={FRAME}>
  {#each sections as section (section.day)}
    <section
      class="border-b border-border last:border-b-0"
      aria-labelledby={section.label === "" ? undefined : `day-${section.day}`}
    >
      {#if section.label !== ""}
        <h2 id={`day-${section.day}`} class={DAY_HEADING}>
          {section.label}
        </h2>
      {/if}
      {#each section.runs as run (run.id)}
        <RunRow {run} {relative} {showPlaybook} {showProject} />
      {/each}
    </section>
  {/each}

  {#if remaining > 0}
    <Button variant="ghost" class={LOAD_MORE} onclick={() => (pages += 1)}>
      Load {Math.min(pageSize, remaining)} more
      <span class="text-muted-foreground">· {remaining} hidden</span>
    </Button>
  {/if}
</Card>
