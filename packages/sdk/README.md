# @thaodangspace/argos-sdk

The author-facing TypeScript SDK for [Argos v2](https://github.com/thaodangspace/argos). A workflow
is one TypeScript module that imports only this package, exports one default `workflow(...)`
definition, and declares a restricted serializable input schema plus an async `run(ctx, input)`.
The SDK has no Node, filesystem, network, adapter or database imports.

## Example

```ts
import { workflow, z } from '@thaodangspace/argos-sdk';

export default workflow({
  input: z.object({ goal: z.string() }),
  async run(ctx, { goal }) {
    const plan = await ctx.agent({
      role: 'planner',
      prompt: goal,
      output: z.object({ areas: z.array(z.string()).max(12) }),
    });
    const reviews = await ctx.parallel(plan.areas, async area => {
      return ctx.agent({
        role: 'reviewer',
        prompt: `Review ${area} for: ${goal}`,
        output: z.object({ blocked: z.boolean(), summary: z.string() }),
      });
    }, { concurrency: 3 });
    const blockers = reviews.filter(r => r.blocked);
    if (!blockers.length) return { result: 'clear', reviews };
    const decision = await ctx.gate({
      question: 'Accept the reported risks?', choices: ['accept', 'reject'],
    });
    return { result: decision, reviews };
  },
});
```

## Surface

- `workflow({ input, run })` — strict workflow definition helper.
- `z` — the frozen serializable schema subset: `string`, `number`, `boolean`, `array(...).max(n)`,
  `object({...})`. No hooks, transforms, coercions, unions or callbacks.
- `ctx.agent`, `ctx.parallel`, `ctx.gate`, `ctx.sleep` — durable SDK effects.
- `WorkflowOperationError` and `WorkflowAggregateError` — typed catchable failures; parallel
  aggregates preserve input index order.
- `SLEEP_UNIT` (`"ms"`), `AGGREGATE_FAILURE_CODE` (`"parallel_failed"`), `FAILURE_MESSAGE_LIMIT`.

Submit a workflow with `argos run <file|->`, validate it offline with `argos validate <file|->`,
and inspect it with `argos ls`, `argos status`, `argos wait`, and `argos watch`.

Requires Node `>=22.19.0`. MIT licensed.
