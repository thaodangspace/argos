<script lang="ts">
	import { Toaster as Sonner, type ToasterProps as SonnerProps } from "svelte-sonner";

	let {
		theme = "system",
		...restProps
	}: { theme?: "light" | "dark" | "system" } & SonnerProps = $props();
</script>

<Sonner {theme} class="toaster group" {...restProps} />
