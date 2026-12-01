<script lang="ts">
  /**
   * The scope rail (GitHub Actions-shaped): "All workflows" then one entry per workflow and one per
   * project. A workflow is a lens, not a group — the list stays chronological, so this replaces the
   * collapsible group headers that used to hide the "which ran before which" answer.
   *
   * The inventory is split in two: **in use** (a live run or an enabled schedule) and **idle** (old
   * one-off runs). Idle entries stay collapsed unless nothing is in use, and any workflow can be
   * hidden from the rail (`onHide`, remembered in `localStorage` by the page) — hiding is a view
   * preference, so a hidden schedule keeps firing and nothing is deleted.
   *
   * The idle toggle is a plain `<button aria-expanded aria-controls>` (styled `<Button>`) with a
   * conditional render, not a disclosure/`Collapsible` primitive: this surface carries no behaviour
   * that a native disclosure button does not already have.
   */
  import type { FacetOption, RunFacets, RunListQuery } from "@thaodangspace/argos-core/view";

  import { Button } from "#lib/components/ui/button";
  import { TONE_TEXT, toneClass } from "#lib/ui/tone";

  let {
    facets,
    query,
    total,
    hidden = [],
    onSelect,
    onHide,
    onShowHidden,
  }: {
    facets: RunFacets;
    query: RunListQuery;
    total: number;
    hidden?: readonly string[];
    onSelect: (scope: { workflow?: string | undefined; project?: string | undefined }) => void;
    onHide: (workflowId: string) => void;
    /** Unhide every workflow the browser remembers hiding. */
    onShowHidden: () => void;
  } = $props();

  const unscoped = $derived(query.workflow === undefined && query.project === undefined);

  const visible = $derived(facets.workflows.filter((entry) => !hidden.includes(entry.id)));
  const live = $derived(visible.filter((entry) => entry.live));
  const idle = $derived(visible.filter((entry) => !entry.live));
  const hiddenCount = $derived(facets.workflows.filter((entry) => hidden.includes(entry.id)).length);

  let idleOpen = $state(false);
  // A server whose workflows are all idle (no schedules yet) must not show an empty rail.
  const idleShown = $derived(idleOpen || live.length === 0);

  // Literal class strings (never built by concatenation): Tailwind's scanner reads this file's text.
  const HEADING = "mt-2 mb-0.5 px-1.5 text-[11px] font-semibold uppercase tracking-[0.04em] text-muted-foreground";
  const ROW =
    "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-muted-foreground hover:bg-accent hover:text-accent-foreground aria-[current=true]:bg-primary/15 aria-[current=true]:font-semibold aria-[current=true]:text-foreground";
  const WORKFLOW_ROW =
    "flex w-full min-w-0 flex-1 items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-muted-foreground hover:bg-accent hover:text-accent-foreground aria-[current=true]:bg-primary/15 aria-[current=true]:font-semibold aria-[current=true]:text-foreground";
  const COUNT = "inline-flex items-center gap-1 text-[12px] tabular-nums text-muted-foreground";
  const IDLE_TRIGGER =
    "h-auto w-full justify-between rounded-md px-2 py-1 text-[11px] font-semibold tracking-[0.04em] text-muted-foreground uppercase";

  /**
   * The rail shows one count per entry: a glyph next to a number read as a count of that glyph
   * (`✕ 48` looked like forty-eight failures). The breakdown is the tooltip instead.
   */
  function breakdown(entry: FacetOption): string {
    const parts = [`${entry.count} runs`];
    if (entry.active > 0) parts.push(`${entry.active} in progress`);
    if (entry.failed > 0) parts.push(`${entry.failed} failed`);
    if (!entry.live) parts.push("idle");
    return parts.join(" · ");
  }
</script>

<nav
  class="sticky top-3 flex flex-col gap-1 rounded-lg border border-border bg-card p-2 text-[13px]"
  aria-label="Run scope"
>
  <button
    type="button"
    class={ROW}
    aria-current={unscoped ? "true" : undefined}
    onclick={() => onSelect({ workflow: undefined, project: undefined })}
  >
    <span class="truncate">All workflows</span>
    <span class={COUNT}>{total}</span>
  </button>

  {#if live.length > 0}
    <section class="flex flex-col gap-1" aria-labelledby="rail-workflows">
      <h2 id="rail-workflows" class={HEADING}>Workflows</h2>
      {#each live as entry (entry.id)}
        {@render workflowRow(entry)}
      {/each}
    </section>
  {/if}

  {#if idle.length > 0}
    <section class="flex flex-col gap-1" aria-label="Idle workflows">
      {#if live.length > 0}
        <Button
          variant="ghost"
          size="sm"
          class={IDLE_TRIGGER}
          aria-expanded={idleShown}
          aria-controls="rail-idle-list"
          onclick={() => (idleOpen = !idleOpen)}
        >
          <span>Idle</span>
          <span class={COUNT}>{idle.length}</span>
        </Button>
      {:else}
        <h2 class={HEADING}>Workflows</h2>
      {/if}

      {#if idleShown}
        <div id="rail-idle-list" class="flex flex-col gap-1">
          {#each idle as entry (entry.id)}
            {@render workflowRow(entry)}
          {/each}
        </div>
      {/if}
    </section>
  {/if}

  {#if facets.projects.length > 1}
    <section class="flex flex-col gap-1" aria-labelledby="rail-projects">
      <h2 id="rail-projects" class={HEADING}>Projects</h2>
      {#each facets.projects as entry (entry.id)}
        <button
          type="button"
          class={ROW}
          aria-current={query.project === entry.id ? "true" : undefined}
          title={entry.id}
          onclick={() => onSelect({ project: entry.id })}
        >
          <span class="truncate">{entry.id}</span>
          <span class={COUNT} title={breakdown(entry)}>
            {#if entry.active > 0}<span
                class="text-[9px] {toneClass(TONE_TEXT, 'accent')}"
                data-tone="accent"
                aria-hidden="true">●</span
              >{/if}
            {entry.count}
          </span>
        </button>
      {/each}
    </section>
  {/if}

  {#if hiddenCount > 0}
    <Button
      variant="outline"
      size="sm"
      class="mt-1 h-auto w-full justify-start px-2 py-1 text-[11px] font-normal text-muted-foreground"
      onclick={onShowHidden}
    >
      {hiddenCount} hidden · Show
    </Button>
  {/if}
</nav>

{#snippet workflowRow(entry: FacetOption)}
  <div class="group flex items-center rounded-md">
    <button
      type="button"
      class={WORKFLOW_ROW}
      aria-current={query.workflow === entry.id ? "true" : undefined}
      title={entry.id}
      onclick={() => onSelect({ workflow: entry.id })}
    >
      <span class="truncate {entry.live ? '' : 'text-muted-foreground'}">{entry.id}</span>
      <span class={COUNT} title={breakdown(entry)}>
        {#if entry.active > 0}<span
            class="text-[9px] {toneClass(TONE_TEXT, 'accent')}"
            data-tone="accent"
            aria-hidden="true">●</span
          >{/if}
        {entry.count}
      </span>
    </button>
    {#if query.workflow !== entry.id}
      <Button
        variant="ghost"
        size="icon-sm"
        class="shrink-0 text-xs opacity-40 group-hover:opacity-100 hover:opacity-100 focus-visible:opacity-100"
        aria-label={`Hide ${entry.id}`}
        title={`Hide ${entry.id} from this rail (nothing is deleted)`}
        onclick={() => onHide(entry.id)}
      >
        ✕
      </Button>
    {/if}
  </div>
{/snippet}
