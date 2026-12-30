/**
 * Sanitized synthetic pre-sandbox-removal fixture for Argos #50 Phase 3.
 *
 * Captured from a private synthetic temporary home by the pre-change capture script (runtime
 * v26.12.1, SDK 0.1.6, compiler 7.0.2). Only the synthetic workflow source/input, compiled
 * artifact bytes, captured hashes and the synthetic completed replay history are retained. No
 * home path, token, raw database, real hc state, operator/user data or repository state is
 * included. Tests run on any supported Node version by deriving only the runtime version label
 * through the production artifact envelope; compiled bytes and operation history entries stay
 * unchanged.
 */
export const preSandboxRemovalFixture = {
  "provenance": {
    "description": "Sanitized synthetic fixture captured from a pre-Phase-2 Argos v2 home before sandbox removal; no home, token, raw database, operator/user data, real hc state or repository state is included.",
    "capturedRuntime": "v26.12.1",
    "capturedSdk": "0.1.6",
    "capturedCompiler": "7.0.2",
    "capturedRequestId": "req-prechange-resume",
    "capturedRunId": "01HF7YAT00FTJDVZABE524SEG4",
    "capturedWaitingHistoryStatus": "waiting",
    "capturedWaitingHistoryDigest": "05965dcbae5f5b19895c2d23cd57af57c8b8b3e421a6197c7828c00577e109c5",
    "capturedWaitingHistoryBytes": 1973,
    "completedHistoryDigest": "326b6c4325e10dc66284f9f2e7c902555390f56891fa65212ef66bd8457e3073",
    "completedHistoryBytes": 2018
  },
  "requestId": "req-prechange-resume",
  "runId": "01HF7YAT00FTJDVZABE524SEG4",
  "source": "import { workflow, z } from '@thaodangspace/argos-sdk';\nexport default workflow({\n  input: z.object({ goal: z.string() }),\n  async run(ctx, { goal }) {\n    const plan = await ctx.agent({ role: 'planner', prompt: `Plan ${goal}`, output: z.object({ area: z.string() }) });\n    const decision = await ctx.gate({ question: 'Accept?', choices: ['accept', 'reject'] });\n    return { plan, decision };\n  },\n});\n",
  "input": {
    "goal": "pre-change-resume"
  },
  "artifact": {
    "protocol": 1,
    "version": 1,
    "type": "artifact",
    "source": {
      "content": "import { workflow, z } from '@thaodangspace/argos-sdk';\nexport default workflow({\n  input: z.object({ goal: z.string() }),\n  async run(ctx, { goal }) {\n    const plan = await ctx.agent({ role: 'planner', prompt: `Plan ${goal}`, output: z.object({ area: z.string() }) });\n    const decision = await ctx.gate({ question: 'Accept?', choices: ['accept', 'reject'] });\n    return { plan, decision };\n  },\n});\n",
      "bytes": 404,
      "sha256": "143cc4bc11f40b33440a7a0de51d75b3dc6d3f853df44e9a6f34781215cad5f8"
    },
    "compiled": {
      "content": "\"use strict\";\nObject.defineProperty(exports, \"__esModule\", { value: true });\nconst argos_sdk_1 = require(\"@thaodangspace/argos-sdk\");\nexports.default = (0, argos_sdk_1.workflow)({\n    input: argos_sdk_1.z.object({ goal: argos_sdk_1.z.string() }),\n    async run(ctx, { goal }) {\n        const plan = await ctx.agent({ role: 'planner', prompt: `Plan ${goal}`, output: argos_sdk_1.z.object({ area: argos_sdk_1.z.string() }) });\n        const decision = await ctx.gate({ question: 'Accept?', choices: ['accept', 'reject'] });\n        return { plan, decision };\n    },\n});\n",
      "bytes": 568,
      "sha256": "b732bdc5d686992e1c066e14ed877fd21ee38707c6f8509db4c327b54ccc3dab"
    },
    "inputSchema": {
      "kind": "object",
      "shape": {
        "goal": {
          "kind": "string"
        }
      }
    },
    "inputSchemaDigest": "097bc7ab2b49cc30fa37d3d88da82ce7667f9b68bc0c362a704709d9937539b6",
    "versions": {
      "sdk": "0.1.6",
      "compiler": "7.0.2",
      "runtime": "v26.12.1"
    }
  },
  "artifactDigest": "6d41744b228d6c4079d3a3810ded07572a5e361dbb380b696f9006cc3eec116c",
  "completedHistory": {
    "version": 1,
    "runId": "01HF7YAT00FTJDVZABE524SEG4",
    "status": "completed",
    "cursor": 8,
    "createdAt": 1700000000000,
    "updatedAt": 1700000100000,
    "deadlineAt": 1700086400000,
    "artifactDigest": "6d41744b228d6c4079d3a3810ded07572a5e361dbb380b696f9006cc3eec116c",
    "versions": {
      "sdk": "0.1.6",
      "compiler": "7.0.2",
      "runtime": "v26.12.1"
    },
    "started": true,
    "entries": [
      {
        "key": "01HF7YAT00FTJDVZABE524SEG4::0",
        "invocationId": "inv:ff9aacb05ad9c3d5ca3956d28c29a085e952ed3bb0256a56",
        "branchPath": "",
        "ordinal": 0,
        "kind": "agent",
        "args": {
          "role": "planner",
          "prompt": "Plan pre-change-resume"
        },
        "schema": {
          "kind": "object",
          "shape": {
            "area": {
              "kind": "string"
            }
          }
        },
        "argDigest": "e7e000afff5e2cebb352e8c4480a3d5c72ca50e15a3b638764189b48e05c2daf",
        "schemaDigest": "1ac0121933f47b0e4825db642342a2191e59a4927c145f0988ab7adac658ede1",
        "executor": "hc",
        "target": "hc/planner",
        "workerWriteMode": "read-only",
        "exclusiveCheckout": false,
        "reservationReleased": true,
        "branchCount": null,
        "concurrency": null,
        "gateId": null,
        "wakeAt": null,
        "status": "settled",
        "attempt": 1,
        "attempts": 1,
        "childTaskId": "15",
        "launchIds": [
          "01HF7YAT00FTJDVZABE524SEG4::0#1"
        ],
        "result": {
          "area": "auth"
        },
        "failure": null,
        "attemptFailures": []
      },
      {
        "key": "01HF7YAT00FTJDVZABE524SEG4::1",
        "invocationId": "inv:ca9e0c1aecb819e21e19cba4937383c2f4a49ed1bc56a737",
        "branchPath": "",
        "ordinal": 1,
        "kind": "gate",
        "args": {
          "question": "Accept?",
          "choices": [
            "accept",
            "reject"
          ]
        },
        "schema": null,
        "argDigest": "b2f0fecb68f66abefb6af96f3377a9bb5133ed4d1ca008d3bf5b8afd3377b1a3",
        "schemaDigest": null,
        "executor": null,
        "target": null,
        "exclusiveCheckout": false,
        "reservationReleased": true,
        "branchCount": null,
        "concurrency": null,
        "gateId": "gate-fa1b9c7a57b2bdd1fdd2735fd346cea9",
        "wakeAt": null,
        "status": "settled",
        "attempt": 0,
        "attempts": 0,
        "childTaskId": "16",
        "launchIds": [],
        "result": "accept",
        "failure": null,
        "attemptFailures": []
      }
    ],
    "reservations": {
      "operations": 2,
      "workers": 1,
      "attempts": 1,
      "activeWorkers": 0
    },
    "result": {
      "plan": {
        "area": "auth"
      },
      "decision": "accept"
    },
    "failure": null,
    "fence": {
      "cancelled": false,
      "at": null
    },
    "suspension": null,
    "workerAttempts": [],
    "unresolvedWorkers": []
  }
} as const;
