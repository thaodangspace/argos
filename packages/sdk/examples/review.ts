import { workflow, z } from '@thaodangspace/argos-sdk';

export default workflow({
  input: z.object({ goal: z.string() }),
  async run(ctx, { goal }) {
    const plan = await ctx.agent({
      role: 'planner', prompt: goal,
      output: z.object({ areas: z.array(z.string()).max(12) }),
    });
    const reviews = await ctx.parallel(plan.areas, async area => {
      return ctx.agent({
        role: 'reviewer', prompt: `Review ${area} for: ${goal}`,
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
