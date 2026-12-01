<script lang="ts">
  import type { RunViewMode } from "#lib/view-query";

  import { Button } from "#lib/components/ui/button";

  /**
   * The segmented `Rail | Graph` control (D2): always visible in the run header, and the graph half
   * is disabled with a `graph unavailable` tooltip when the detail carries no graph (FR22), i.e.
   * against an older server. The choice itself is the page's URL state, never stored here.
   *
   * Two `<Button aria-pressed>` and nothing else: spec FR9 keeps this control out of the Bits UI
   * `SegmentedControl`, because the pressed-state contract is what the tests and the reader rely on.
   */
  let {
    view,
    graphAvailable,
    onView,
  }: {
    view: RunViewMode;
    graphAvailable: boolean;
    onView: (view: RunViewMode) => void;
  } = $props();

  const GROUP = "inline-flex items-center gap-0.5 rounded-md border border-border bg-card p-0.5";
  const BUTTON = "h-7 px-2.5 text-[12px] font-normal";
</script>

<div class={GROUP} role="group" aria-label="View">
  <Button
    variant={view === "rail" ? "secondary" : "ghost"}
    class={BUTTON}
    aria-pressed={view === "rail"}
    onclick={() => onView("rail")}
  >
    Rail
  </Button>
  <Button
    variant={view === "graph" ? "secondary" : "ghost"}
    class={BUTTON}
    aria-pressed={view === "graph"}
    disabled={!graphAvailable}
    title={graphAvailable ? "Graph view" : "graph unavailable"}
    onclick={() => onView("graph")}
  >
    Graph
  </Button>
</div>
