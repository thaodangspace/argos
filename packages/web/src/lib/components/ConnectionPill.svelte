<script lang="ts">
  import type { StatusTone } from "@thaodangspace/argos-core/view";

  import { Badge } from "#lib/components/ui/badge";
  import { TONE_BG, TONE_TEXT, toneClass } from "#lib/ui/tone";
  import type { EventStatus } from "../events.js";

  let { status }: { status: EventStatus } = $props();

  const label = $derived(
    status === "open"
      ? "Live"
      : status === "connecting"
        ? "Connecting"
        : status === "reconnecting"
          ? "Reconnecting"
          : "Disconnected",
  );

  const tone: StatusTone = $derived(
    status === "open" ? "success" : status === "closed" ? "danger" : "warning",
  );

  /** The dot only breathes while a connection is being (re)established. */
  const blinks = $derived(status === "connecting" || status === "reconnecting");
</script>

<Badge
  variant="outline"
  class={toneClass(TONE_TEXT, tone)}
  data-tone={tone}
  role="status"
  aria-live="polite"
>
  <span
    class={["size-1.5 flex-none rounded-full", toneClass(TONE_BG, tone), blinks && "animate-pulse"]}
    aria-hidden="true"
  ></span>
  {label}
</Badge>
