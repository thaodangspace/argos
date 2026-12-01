<script lang="ts">
  /**
   * "Run details" (GitHub Actions' run-page rail): the facts that are not a step — when it started,
   * what triggered it, which project and substrate it used, and what it cost.
   *
   * The run header already shows the live status and the actions; this is the reference block that
   * stays readable while the step log scrolls.
   */
  import type { RunView } from "@thaodangspace/argos-core/view";

  import CopyButton from "./CopyButton.svelte";
  import { workflowHref } from "../paths.js";

  let { run }: { run: RunView } = $props();

  const LABEL = "text-muted-foreground";
  /** The card surface as a class string, because this block is a `<section>` landmark, not a div. */
  const PANEL = "flex flex-col rounded-xl border border-border bg-card text-card-foreground shadow-sm gap-0 rounded-lg px-3 py-2.5 text-[12px] shadow-none";
</script>

<section class={PANEL} aria-labelledby="run-details">
  <h2
    id="run-details"
    class="mt-0 mb-2 text-[11px] font-semibold tracking-[0.04em] text-muted-foreground uppercase"
  >
    Run details
  </h2>
  <dl class="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2.5 gap-y-1">
    <dt class={LABEL}>Workflow</dt>
    <dd class="m-0 truncate">
      <a class="hover:text-primary" href={workflowHref(run.playbookId)}>{run.playbookId}</a>
    </dd>

    <dt class={LABEL}>Started</dt>
    <dd class="m-0 truncate">
      {run.createdLabel}<span class="text-muted-foreground"> · {run.startedRelative}</span>
    </dd>

    <dt class={LABEL}>Duration</dt>
    <dd class="m-0 truncate tabular-nums">{run.durationLabel}</dd>

    <dt class={LABEL}>Trigger</dt>
    <dd class="m-0 truncate capitalize">{run.triggerLabel}</dd>

    <dt class={LABEL}>Project</dt>
    <dd class="m-0 truncate" title={run.cwd}>{run.project}</dd>

    <dt class={LABEL}>Executor</dt>
    <dd class="m-0 truncate">{run.executor ?? "paseo"}</dd>

    {#if run.worktree}
      <dt class={LABEL}>Worktree</dt>
      <dd class="m-0 truncate font-mono" title={run.worktree}>{run.worktree}</dd>
    {/if}

    {#if run.usageLabel}
      <dt class={LABEL}>Usage</dt>
      <dd class="m-0 truncate tabular-nums">{run.usageLabel}</dd>
    {/if}

    <dt class={LABEL}>Run id</dt>
    <dd class="m-0 flex items-center gap-2 truncate font-mono">
      <span class="truncate" title={run.id}>{run.runIdShort}</span>
      <CopyButton text={run.id} label="Copy the full run id" />
    </dd>
  </dl>
</section>
