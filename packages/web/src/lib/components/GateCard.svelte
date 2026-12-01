<script lang="ts">
  import type { GateChoiceView, GateView, StatusTone } from "@thaodangspace/argos-core/view";

  import { Badge } from "#lib/components/ui/badge";
  import { Button, type ButtonVariant } from "#lib/components/ui/button";
  import { TONE_BG_SOFT, TONE_BORDER, TONE_TEXT, toneClass } from "#lib/ui/tone";

  let {
    gate,
    onDecide,
    busy = false,
  }: {
    gate: GateView;
    onDecide: (decision: string, comment?: string) => Promise<void>;
    busy?: boolean;
  } = $props();

  let comment = $state("");
  let error = $state<string | null>(null);
  let submitting = $state(false);

  const disabled = $derived(busy || submitting || gate.deciding);
  // One page can hold the same `gateId` of two runs (`fix:1`), so both ids carry the run too
  // (inbox FR7). The run page passes the same view and needs no change.
  const questionId = $derived(`gate-${gate.runId}-${gate.gateId}`);
  const needsComment = $derived(gate.choices.some((choice) => choice.comment === "required"));

  // A waiting gate is the page's one warning surface; a decided one is a plain card (spec FR13).
  const CARD = "mb-3 rounded-lg border p-3";
  const SURFACE = $derived(
    gate.status === "pending"
      ? `${CARD} ${toneClass(TONE_BORDER, "warning")} ${toneClass(TONE_BG_SOFT, "warning")}`
      : `${CARD} border-border bg-card`,
  );

  // One literal per tone: approve reads filled, danger reads red, the rest are quiet outlines.
  const CHOICE_VARIANT: Readonly<Record<StatusTone, ButtonVariant>> = {
    neutral: "outline",
    accent: "default",
    success: "default",
    warning: "outline",
    danger: "outline",
  };
  const CHOICE_CLASS: Readonly<Record<StatusTone, string>> = {
    neutral: "",
    accent: "",
    success: "bg-success text-success-foreground hover:bg-success/90",
    warning: "border-warning/40 text-warning",
    danger: "border-destructive/40 text-destructive",
  };

  async function choose(choice: GateChoiceView): Promise<void> {
    if (disabled) return;
    const text = comment.trim();
    if (choice.comment === "required" && text === "") {
      error = "This decision needs a comment.";
      return;
    }
    error = null;
    submitting = true;
    try {
      await onDecide(choice.id, text === "" ? undefined : text);
    } finally {
      submitting = false;
    }
  }
</script>

<!-- The `<article>` and the question's `gate-<runId>-<gateId>` id are the card's accessible name
     (spec FR9, inbox FR7): the id is what `aria-labelledby` points at, so the element stays an
     `<article>` rather than the `<div>` a `<Card>` renders. -->
<article class={SURFACE} aria-labelledby={questionId}>
  <header
    class="flex flex-wrap items-center gap-2 text-[11px] tracking-[0.04em] text-muted-foreground uppercase"
  >
    <Badge
      variant="outline"
      class={toneClass(TONE_TEXT, "warning")}
      data-tone="warning"
    >{gate.kind === "loop_limit" ? "Loop limit" : gate.kind === "ask" ? "Question" : "Gate"}</Badge>
    <code class="font-mono tracking-normal normal-case">{gate.gateId}</code>
    <span class="font-mono normal-case">step {gate.stepId}</span>
  </header>

  <p id={questionId} class="mt-1.5 mb-2.5 text-sm text-foreground">{gate.question}</p>

  {#if gate.status === "pending"}
    <div class="flex flex-wrap gap-2" role="group" aria-label="Gate choices">
      {#each gate.choices as choice (choice.id)}
        <Button
          variant={CHOICE_VARIANT[choice.tone]}
          size="sm"
          class={CHOICE_CLASS[choice.tone]}
          data-tone={choice.tone}
          disabled={disabled}
          title={choice.comment === "required" ? "A comment is required" : undefined}
          onclick={() => choose(choice)}
        >
          {choice.label}
          {#if choice.comment === "required"}<span aria-hidden="true">*</span>{/if}
        </Button>
      {/each}
    </div>
    <label class="mt-2.5 block">
      <span class="sr-only">Comment</span>
      <textarea
        class="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground disabled:opacity-50"
        bind:value={comment}
        rows="2"
        placeholder={needsComment
          ? "Comment (required for at least one choice)"
          : "Add a comment (optional)"}
        disabled={disabled}
      ></textarea>
    </label>
    {#if error !== null}<p
        class={["mt-1.5 text-[12px]", toneClass(TONE_TEXT, "danger")]}
        data-tone="danger"
        role="alert">{error}</p
      >{/if}
  {:else}
    <p class="m-0 text-[13px]">
      Decided <strong>{gate.decision}</strong>
      {#if gate.key !== ""}<span class="text-muted-foreground">· {gate.gateId}</span>{/if}
    </p>
  {/if}
</article>
