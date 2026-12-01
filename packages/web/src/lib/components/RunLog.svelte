<script lang="ts">
  import type { StepLogEntry } from "@thaodangspace/argos-core/view";

  import { TONE_TEXT, toneClass } from "#lib/ui/tone";

  let { entries }: { entries: readonly StepLogEntry[] } = $props();

  const LINE = "grid grid-cols-[72px_minmax(0,1fr)] gap-2.5 px-3 py-px";
  /** The card surface as a class string, because this block is a `<section>` landmark, not a div. */
  const PANEL = "flex flex-col rounded-xl border border-border bg-card text-card-foreground shadow-sm mt-4 gap-0 overflow-hidden rounded-lg py-0 shadow-none";
</script>

{#if entries.length > 0}
  <section class={PANEL} aria-labelledby="run-log-title">
    <h2
      id="run-log-title"
      class="m-0 border-b border-border px-3 py-2 text-[12px] tracking-[0.05em] text-muted-foreground uppercase"
    >
      Run log
    </h2>
    <ol class="m-0 list-none py-1.5 font-mono text-xs">
      {#each entries as line, index (index)}
        <li class={[LINE, toneClass(TONE_TEXT, line.tone)]} data-tone={line.tone}>
          <span class="tabular-nums text-muted-foreground">{line.timeLabel}</span>
          <span class="break-words whitespace-pre-wrap">{line.text}</span>
        </li>
      {/each}
    </ol>
  </section>
{/if}
