/**
 * Compile-time inference checks for the approved §2 author API. This file is typechecked through
 * `tsconfig.test.json` (it deliberately has no runtime `.test.ts` suffix). Positive assignments
 * prove the inferred types; `@ts-expect-error` lines fail the typecheck if the negative case ever
 * becomes accepted.
 */

import {
  SLEEP_UNIT,
  WorkflowAggregateError,
  WorkflowOperationError,
  workflow,
  z,
  type AgentOptions,
  type GateCommentResult,
  type GateOptions,
  type JsonValue,
  type Schema,
  type TerminalJson,
  type WorkflowContext,
  type WorkflowDefinition,
} from "@thaodangspace/argos-sdk";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

const review = workflow({
  input: z.object({ goal: z.string() }),
  async run(ctx, { goal }) {
    const goalValue: string = goal;
    // @ts-expect-error input string must not be assigned to number
    const badGoal: number = goal;

    const plan = await ctx.agent({
      role: "planner",
      prompt: goalValue,
      output: z.object({ areas: z.array(z.string()).max(12) }),
    });
    const areas: string[] = plan.areas;
    // @ts-expect-error plan.areas is string[], not number[]
    const badAreas: number[] = plan.areas;

    const reviews = await ctx.parallel(
      areas,
      async (area, index) => {
        const areaValue: string = area;
        const indexValue: number = index;
        // @ts-expect-error parallel item is string, not number
        const badArea: number = area;
        void areaValue;
        void indexValue;
        return ctx.agent({
          role: "reviewer",
          prompt: `Review ${area} for: ${goal}`,
          output: z.object({ blocked: z.boolean(), summary: z.string() }),
        });
      },
      { concurrency: 3 },
    );

    const blocked: boolean = reviews[0]!.blocked;
    const summary: string = reviews[0]!.summary;
    // @ts-expect-error reviewer blocked is boolean, not string
    const badBlocked: string = reviews[0]!.blocked;
    // @ts-expect-error concurrency is a number
    await ctx.parallel(areas, async (area) => area, { concurrency: "3" });

    const decision = await ctx.gate({
      question: "Accept the reported risks?",
      choices: ["accept", "reject"],
    });
    const choice: "accept" | "reject" = decision;
    // @ts-expect-error gate choice is the literal union accept | reject
    const badChoice: "maybe" = decision;
    const answer = await ctx.gate({
      question: "Is this plan correct?",
      choices: ["accept", "revise"],
      withComment: true,
    });
    const answerChoice: "accept" | "revise" = answer.choice;
    const answerComment: string | null = answer.comment;
    // @ts-expect-error gate choice is the literal union accept | revise
    const badAnswerChoice: "maybe" = answer.choice;
    // @ts-expect-error gate comment is nullable, not always a string
    const badAnswerComment: string = answer.comment;
    const explicitChoice = await ctx.gate({
      question: "Proceed?",
      choices: ["yes", "no"],
      withComment: false,
    });
    const shortChoice: "yes" | "no" = explicitChoice;
    void answerChoice;
    void answerComment;
    void badAnswerChoice;
    void badAnswerComment;
    void shortChoice;
    // @ts-expect-error sleep takes integer milliseconds, not a duration string
    await ctx.sleep("5m");
    await ctx.sleep(5);

    // @ts-expect-error gate requires a literal string choice union
    await ctx.gate({ question: "Pick?", choices: [1, 2] });

    if (!blocked && !summary && choice === "accept") {
      return { result: "clear", reviews };
    }
    return { result: choice, reviews };
  },
});

type ReviewDefinition = typeof review;
type ReviewInput = ReviewDefinition extends WorkflowDefinition<infer I, infer _R> ? I : never;
type ReviewResult = Awaited<ReturnType<ReviewDefinition["run"]>>;
type _InputIsObject = Expect<Equal<ReviewInput, { goal: string }>>;
type _ResultIsJSON = Expect<ReviewResult extends TerminalJson ? true : false>;

// A schema's inferred output type is covariant and exact.
const schemaShape = z.object({ areas: z.array(z.string()).max(12) });
type Shape = ReturnType<typeof inferShape>;
function inferShape() {
  return schemaShape;
}
type InferredShape = Shape extends Schema<infer T> ? T : never;
type _Shape = Expect<Equal<InferredShape, { areas: string[] }>>;

// Constants and option types remain usable from consumer type positions.
const options: AgentOptions<{ ok: boolean }> = {
  role: "worker",
  prompt: "p",
  output: z.object({ ok: z.boolean() }),
};
const gateOptions: GateOptions<"yes" | "no"> = { question: "q", choices: ["yes", "no"] };
const gateCommentOptions: GateOptions<"yes" | "no", true> = {
  question: "q",
  choices: ["yes", "no"],
  withComment: true,
};
const widenedGateOptions: GateOptions<"yes" | "no", boolean> = {
  question: "q",
  choices: ["yes", "no"],
  withComment: true,
};
const gateCommentResult: GateCommentResult<"yes" | "no"> = {
  choice: "yes",
  comment: null,
};
const sleepUnit: typeof SLEEP_UNIT = "ms";
const jsonValue: JsonValue = { nested: [1, true, null, "x"] };
void options;
void gateOptions;
void gateCommentOptions;
void widenedGateOptions;
void gateCommentResult;
void sleepUnit;
void jsonValue;

// Failure handling types: operation failure is catchable and exposes the stable code; parallel
// failures are one ordered aggregate of typed operation failures.
async function failureTypes(ctx: WorkflowContext) {
  try {
    await ctx.agent({ role: "risky", prompt: "run", output: z.object({ value: z.number() }) });
  } catch (error) {
    if (error instanceof WorkflowOperationError) {
      const code: string = error.code;
      const message: string = error.message;
      void code;
      void message;
    }
    if (error instanceof WorkflowAggregateError) {
      const firstCode: string | undefined = error.errors[0]?.code;
      const firstFailureCode: string | undefined = error.failures[0]?.code;
      void firstCode;
      void firstFailureCode;
      // @ts-expect-error failures entries carry stable string codes, not numbers
      const badCode: number | undefined = error.failures[0]?.code;
      void badCode;
    }
  }
}
void failureTypes;

// Gate overloads: omitted/false and annotated legacy GateOptions stay choice-only; explicit
// true returns {choice, comment}; widened boolean returns the union of both results.
async function gateResultTypes(ctx: WorkflowContext, withComment: boolean) {
  const legacyDecision = await ctx.gate(gateOptions);
  const legacyChoice: "yes" | "no" = legacyDecision;
  const commentDecision = await ctx.gate(gateCommentOptions);
  const commentChoice: "yes" | "no" = commentDecision.choice;
  const commentText: string | null = commentDecision.comment;
  const widenedDecision = await ctx.gate({
    question: "q",
    choices: ["yes", "no"],
    withComment,
  });
  type _WidenedUnion = Expect<
    Equal<typeof widenedDecision, "yes" | "no" | GateCommentResult<"yes" | "no">>
  >;
  // @ts-expect-error widened boolean may return {choice, comment}, not only the choice string
  const badWidenedChoice: "yes" | "no" = widenedDecision;
  const annotatedWidened = await ctx.gate(widenedGateOptions);
  type _AnnotatedWidenedUnion = Expect<
    Equal<typeof annotatedWidened, "yes" | "no" | GateCommentResult<"yes" | "no">>
  >;
  // @ts-expect-error annotated widened boolean may return {choice, comment}
  const badAnnotatedWidened: "yes" | "no" = annotatedWidened;
  const explicitFalseDecision = await ctx.gate({
    question: "q",
    choices: ["yes", "no"],
    withComment: false,
  });
  const explicitFalseChoice: "yes" | "no" = explicitFalseDecision;
  void legacyChoice;
  void commentChoice;
  void commentText;
  void badWidenedChoice;
  void badAnnotatedWidened;
  void explicitFalseChoice;
}
void gateResultTypes;

async function sessionTypes(ctx: WorkflowContext) {
  const dev = ctx.session({
    role: "implementer",
    write: "shared-checkout",
    cwd: "/abs/project-b",
    timeoutMs: 2_700_000,
  });
  const first = await dev.send({
    prompt: "Implement phase 1",
    output: z.object({ ok: z.boolean() }),
  });
  const ok: boolean = first.ok;
  // @ts-expect-error session output is inferred from the send output schema
  const badOk: string = first.ok;
  await dev.send({
    prompt: "Fix it",
    output: z.object({ ok: z.boolean() }),
    timeoutMs: 1_000,
  });
  // @ts-expect-error session send timeoutMs is a number in milliseconds
  await dev.send({ prompt: "bad", output: z.object({ ok: z.boolean() }), timeoutMs: "1s" });
  void ok;
  void badOk;
}
void sessionTypes;

export { review };
