<script lang="ts">
  import type { RunView } from "@thaodangspace/argos-core/view";

  import { Badge } from "#lib/components/ui/badge";
  import { TONE_TEXT, toneClass } from "#lib/ui/tone";
  import ProgressDots from "./ProgressDots.svelte";
  import StatusGlyph from "./StatusGlyph.svelte";
  import { runHref } from "../paths.js";

  let {
    run,
    showPlaybook = false,
    showProject = false,
    relative = "start",
  }: {
    run: RunView;
    showPlaybook?: boolean;
    showProject?: boolean;
    /** Which timestamp the row reads: the timeline's start, or the last activity. */
    relative?: "start" | "activity";
  } = $props();

  const relativeLabel = $derived(
    relative === "activity" ? run.updatedRelative : run.startedRelative,
  );
  const relativeTitle = $derived(
    relative === "activity" ? `updated ${run.updatedLabel}` : `started ${run.createdLabel}`,
  );

  // The row is one link, so it is an `<a>` laid out as a grid — never a `<Card>`, which would be a
  // `<div>` and break "click anywhere on the row".
  const ROW =
    "grid grid-cols-[20px_minmax(0,1fr)_auto_auto] items-center gap-3 border-t border-border px-3.5 py-2.5 text-foreground hover:bg-accent hover:text-accent-foreground max-sm:grid-cols-[20px_minmax(0,1fr)]";
  const TIMES =
    "flex min-w-[88px] flex-col items-end text-[12px] tabular-nums text-muted-foreground max-sm:col-start-2 max-sm:min-w-0 max-sm:flex-row max-sm:justify-start max-sm:gap-2";
</script>

<a class={ROW} href={runHref(run.id)} aria-label={`Run ${run.runIdShort} of ${run.playbookId}: ${run.statusLabel}`}>
  <span class="flex justify-center">
    <StatusGlyph glyph={run.glyph} tone={run.tone} label={run.statusLabel} pulse={run.status === "running"} />
  </span>

  <span class="flex min-w-0 flex-col gap-0.5">
    <span class="flex min-w-0 items-baseline gap-2">
      {#if showProject && run.project !== ""}<Badge variant="outline" class="font-normal">{run.project}</Badge>{/if}
      {#if showPlaybook}<span class="whitespace-nowrap font-semibold">{run.playbookId}</span>{/if}
      <span class="truncate text-muted-foreground">{run.detail}</span>
      <span class="whitespace-nowrap font-mono text-[12px] text-muted-foreground">#{run.runIdShort}</span>
    </span>
    <span class="flex flex-wrap items-center gap-2 text-[12px] text-muted-foreground">
      <Badge variant="outline" class={toneClass(TONE_TEXT, run.tone)} data-tone={run.tone}
        >{run.statusLabel}</Badge
      >
      <span class="capitalize">{run.triggerLabel}</span>
      {#if run.executor}<Badge variant="outline" class="font-mono">{run.executor}</Badge>{/if}
      {#if run.costLabel}<span>{run.costLabel}</span>{/if}
    </span>
  </span>

  <span class="flex items-center max-sm:col-start-2 max-sm:flex-row max-sm:justify-start"
    ><ProgressDots steps={run.progress} /></span
  >

  <span class={TIMES}>
    <span class="text-foreground">{run.durationLabel}</span>
    <span title={relativeTitle}>{relativeLabel}</span>
  </span>
</a>
