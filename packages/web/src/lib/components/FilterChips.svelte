<script lang="ts">
  /**
   * The status chips (spec FR9): one `<Button aria-pressed>` per filter, so the chips are still
   * buttons with a pressed state — a badge is a `<span>` and could only pretend to be one. The active
   * chip is the filled variant, the rest the quiet one; both are pill-shaped.
   */
  import type { RunFilter } from "@thaodangspace/argos-core/view";

  import { Button } from "#lib/components/ui/button";

  let {
    filters,
    active,
    onSelect,
  }: {
    filters: readonly { readonly id: RunFilter; readonly label: string; readonly count: number }[];
    active: RunFilter;
    onSelect: (filter: RunFilter) => void;
  } = $props();

  const CHIP = "h-7 rounded-full px-2.5 text-xs font-normal";
</script>

<nav class="flex flex-wrap gap-1.5" aria-label="Filter workflow runs">
  {#each filters as filter (filter.id)}
    <Button
      variant={filter.id === active ? "default" : "secondary"}
      class={CHIP}
      aria-pressed={filter.id === active}
      onclick={() => onSelect(filter.id)}
    >
      {filter.label}
      <span class="tabular-nums opacity-75">{filter.count}</span>
    </Button>
  {/each}
</nav>
