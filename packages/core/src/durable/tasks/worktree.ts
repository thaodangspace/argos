import { defineTask } from "@earendil-works/pi-durable";

import type { WorktreeRecord } from "../../engine/index.js";
import { isArgosError } from "../../errors.js";
import type { GitRunner } from "../../git/exec.js";
import { createRunWorktree } from "../../git/worktree.js";
import type { StepTaskResult } from "../context.js";

export interface WorktreeTaskInput {
  readonly runId: string;
  readonly stepId: string;
  readonly attempt: number;
  readonly requestId: string;
  readonly repo: string;
  readonly base?: string;
  readonly existing?: WorktreeRecord;
}

interface WorktreeTaskResult extends StepTaskResult {
  readonly worktree?: WorktreeRecord;
}

type WorktreeCheckpoint = { readonly phase: "create" };
export type WorktreeTaskDefinition = ReturnType<typeof createWorktreeTaskDefinition>;

/** The dispatch commits the intent first; Git reconciles the same run-id branch and path on re-entry. */
export function createWorktreeTaskDefinition(home: string | undefined, git?: GitRunner) {
  return defineTask<WorktreeTaskInput, WorktreeCheckpoint, WorktreeTaskResult>({
    name: "argos.worktree",
    version: 1,
    initial: (): WorktreeCheckpoint => ({ phase: "create" }),
    phases: {
      create: async (task, runtime, context) => {
        const { runId, stepId, attempt, requestId, repo, base, existing } = task.input;
        const receipt = { stepId, attempt, requestId };
        let result: WorktreeTaskResult;
        try {
          if (existing !== undefined) {
            result = { ...receipt, outcome: "success", worktree: existing };
          } else if (home === undefined) {
            result = { ...receipt, errorCode: "worktree_failed", detail: "a worktree step needs ARGOS_HOME" };
          } else {
            const worktree = await createRunWorktree({
              home, repo, runId,
              ...(base === undefined ? {} : { base }),
              ...(git === undefined ? {} : { git }),
            });
            result = { ...receipt, outcome: "success", worktree };
          }
        } catch (cause) {
          const known = isArgosError(cause) && (cause.code === "worktree_failed" || cause.code === "worktree_base_dirty");
          result = {
            ...receipt,
            errorCode: known ? cause.code : "worktree_failed",
            detail: known ? cause.message : "could not create the run worktree",
          };
        }
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result } }), context);
      },
    },
    abort: async (task, runtime, context) => {
      const { stepId, attempt, requestId } = task.input;
      const result: WorktreeTaskResult = { stepId, attempt, requestId, errorCode: "step_failed" };
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted", result } }), context);
    },
  });
}
