<script lang="ts">
  import { Button } from "#lib/components/ui/button";

  let { text, label = "Copy" }: { text: string; label?: string } = $props();
  let copied = $state(false);

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
      setTimeout(() => {
        copied = false;
      }, 1_500);
    } catch {
      copied = false;
    }
  }

  // Compact by design: it sits on a step-log header line, not in an action bar.
  const SIZE = "h-6 px-2 text-[11px] font-normal";
</script>

<Button variant="outline" size="sm" class={SIZE} onclick={copy} aria-label={label} title={label}>
  {copied ? "Copied" : "Copy"}
</Button>
