<script lang="ts">
  let {
    title,
    hint,
  }: { title: string; hint: string } = $props();
</script>

<div
  class="rounded-lg border border-dashed border-border px-6 py-14 text-center text-muted-foreground"
>
  <div class="mb-2 text-[28px]" aria-hidden="true">◎</div>
  <h2 class="mb-1.5 text-[15px] text-foreground">{title}</h2>
  <p class="mx-auto max-w-[52ch] text-[13px]">{hint}</p>
</div>
