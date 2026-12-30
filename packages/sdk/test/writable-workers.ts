/**
 * Compile-time checks for the optional per-call writable-worker intent. This file is typechecked
 * through `tsconfig.test.json` and deliberately has no runtime test suffix.
 */

import {
  workflow,
  z,
  type AgentOptions,
  type AgentWriteMode,
  type ExecOptions,
  type WorkflowContext,
} from "@thaodangspace/argos-sdk";

const readOnly: AgentWriteMode = "read-only";
const shared: AgentWriteMode = "shared-checkout";
const isolated: AgentWriteMode = "isolated-worktree";
void readOnly;
void shared;
void isolated;

const explicitReadOnly: AgentOptions<{ ok: boolean }> = {
  role: "reviewer",
  prompt: "Review only",
  output: z.object({ ok: z.boolean() }),
  write: "read-only",
};
const explicitShared: AgentOptions<{ ok: boolean }> = {
  role: "implementer",
  prompt: "Implement",
  output: z.object({ ok: z.boolean() }),
  write: "shared-checkout",
};
const explicitIsolated: AgentOptions<{ ok: boolean }> = {
  role: "implementer",
  prompt: "Implement",
  output: z.object({ ok: z.boolean() }),
  write: "isolated-worktree",
};
const withCwd: AgentOptions<{ ok: boolean }> = {
  role: "implementer",
  prompt: "Implement",
  output: z.object({ ok: z.boolean() }),
  cwd: "/abs/project-b",
};
const badCwd: AgentOptions<{ ok: boolean }> = {
  role: "implementer",
  prompt: "Implement",
  output: z.object({ ok: z.boolean() }),
  // @ts-expect-error cwd must be a string path
  cwd: 1,
};
const execWithCwd: ExecOptions = { command: "test", args: ["--run"], cwd: "/abs/project-b" };
const badExecCwd: ExecOptions = {
  command: "test",
  // @ts-expect-error exec cwd must be a string path
  cwd: false,
};
const withTimeout: AgentOptions<{ ok: boolean }> = {
  role: "implementer",
  prompt: "Implement",
  output: z.object({ ok: z.boolean() }),
  timeoutMs: 2_700_000,
};
const badTimeout: AgentOptions<{ ok: boolean }> = {
  role: "implementer",
  prompt: "Implement",
  output: z.object({ ok: z.boolean() }),
  // @ts-expect-error timeoutMs is a number in milliseconds
  timeoutMs: "45m",
};
const execWithTimeout: ExecOptions = { command: "test", timeoutMs: 2_700_000 };
const badExecTimeout: ExecOptions = {
  command: "test",
  // @ts-expect-error exec timeoutMs is a number in milliseconds
  timeoutMs: null,
};
void explicitReadOnly;
void explicitShared;
void explicitIsolated;
void withCwd;
void badCwd;
void execWithCwd;
void badExecCwd;
void withTimeout;
void badTimeout;
void execWithTimeout;
void badExecTimeout;

const unknownMode: AgentOptions<{ ok: boolean }> = {
  role: "implementer",
  prompt: "Implement",
  output: z.object({ ok: z.boolean() }),
  // @ts-expect-error unknown write modes are refused by the public SDK type
  write: "shared",
};
const malformedMode: AgentOptions<{ ok: boolean }> = {
  role: "implementer",
  prompt: "Implement",
  output: z.object({ ok: z.boolean() }),
  // @ts-expect-error write intent cannot be a number
  write: 1,
};
void unknownMode;
void malformedMode;

async function branchIntent(ctx: WorkflowContext): Promise<{ readonly ok: boolean }> {
  const rows = await ctx.parallel(
    ["a"],
    async (item) =>
      ctx.agent({
        role: "implementer",
        prompt: `Implement ${item}`,
        output: z.object({ ok: z.boolean() }),
        write: "shared-checkout",
      }),
    { concurrency: 1 },
  );
  return rows[0] as { readonly ok: boolean };
}

const definition = workflow({
  input: z.object({ goal: z.string() }),
  async run(ctx, { goal }) {
    const plan = await ctx.agent({
      role: "planner",
      prompt: goal,
      output: z.object({ areas: z.array(z.string()) }),
    });
    return { plan, branch: await branchIntent(ctx) };
  },
});
void definition;
