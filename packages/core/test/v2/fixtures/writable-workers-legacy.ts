/**
 * Synthetic pre-change writable-workers fixture captured from baseline cf0c3c8 before any
 * serialization change. No operator, user, repository or real executor state is included.
 */

export const legacyWritableWorkersFixture = {
  "capturedRuntime": "v26.12.1",
  "completed": {
    "source": "import { workflow, z } from '@thaodangspace/argos-sdk';\nexport default workflow({\n  input: z.object({ goal: z.string() }),\n  async run(ctx, { goal }) {\n    const plan = await ctx.agent({ role: 'planner', prompt: `Plan ${goal}`, output: z.object({ area: z.string() }) });\n    const reviews = await ctx.parallel([plan.area], async area => {\n      return ctx.agent({ role: 'reviewer', prompt: `Review ${area}`, output: z.object({ ok: z.boolean() }) });\n    }, { concurrency: 1 });\n    return { plan, reviews };\n  },\n});\n",
    "input": {
      "goal": "legacy"
    },
    "submittedOptions": {
      "limits": {},
      "requireCostCap": false
    },
    "projectRoot": "/private/var/folders/zv/vb_byz0x6nbf3qyg9z15cbx40000gp/T/argos-ww-capture-NbEiUg/project",
    "receipt": {
      "requestId": "req-ww-legacy-completed",
      "homeIdentity": "8ce083a6f6fb96565964c04085962dea4e5291a45afde01dab55c5bd6ba0f38f",
      "requestDigest": "bbc4aa28783e3fbf912f8f65cad3777b982a8742c13c139e6f5047a4174cd1fe",
      "runId": "01HF7YAT00KHY466FCDZ6ZH9V5",
      "rootTaskId": "11",
      "artifactDigest": "33f7ba189059f3f474feccdfa62614ccaf0b6bf71e3828f9ec2fdb13e6368b67",
      "createdAt": 1700000000000
    },
    "artifact": {
      "protocol": 1,
      "version": 1,
      "type": "artifact",
      "source": {
        "content": "import { workflow, z } from '@thaodangspace/argos-sdk';\nexport default workflow({\n  input: z.object({ goal: z.string() }),\n  async run(ctx, { goal }) {\n    const plan = await ctx.agent({ role: 'planner', prompt: `Plan ${goal}`, output: z.object({ area: z.string() }) });\n    const reviews = await ctx.parallel([plan.area], async area => {\n      return ctx.agent({ role: 'reviewer', prompt: `Review ${area}`, output: z.object({ ok: z.boolean() }) });\n    }, { concurrency: 1 });\n    return { plan, reviews };\n  },\n});\n",
        "bytes": 517,
        "sha256": "2a0ced2ac166ac705f51d8afb2c14dd0f40302828b8003b78c4a980226dd4d6e"
      },
      "compiled": {
        "content": "\"use strict\";\nObject.defineProperty(exports, \"__esModule\", { value: true });\nconst argos_sdk_1 = require(\"@thaodangspace/argos-sdk\");\nexports.default = (0, argos_sdk_1.workflow)({\n    input: argos_sdk_1.z.object({ goal: argos_sdk_1.z.string() }),\n    async run(ctx, { goal }) {\n        const plan = await ctx.agent({ role: 'planner', prompt: `Plan ${goal}`, output: argos_sdk_1.z.object({ area: argos_sdk_1.z.string() }) });\n        const reviews = await ctx.parallel([plan.area], async (area) => {\n            return ctx.agent({ role: 'reviewer', prompt: `Review ${area}`, output: argos_sdk_1.z.object({ ok: argos_sdk_1.z.boolean() }) });\n        }, { concurrency: 1 });\n        return { plan, reviews };\n    },\n});\n",
        "bytes": 717,
        "sha256": "df6a2b879f17cee9e52f51ac63a9d543d1c37fcb081b2c2794ff07b02298c475"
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
    "history": {
      "version": 1,
      "runId": "01HF7YAT00KHY466FCDZ6ZH9V5",
      "status": "completed",
      "cursor": 8,
      "createdAt": 1700000000000,
      "updatedAt": 1700000000000,
      "deadlineAt": 1700086400000,
      "artifactDigest": "33f7ba189059f3f474feccdfa62614ccaf0b6bf71e3828f9ec2fdb13e6368b67",
      "versions": {
        "sdk": "0.1.6",
        "compiler": "7.0.2",
        "runtime": "v26.12.1"
      },
      "started": true,
      "entries": [
        {
          "key": "01HF7YAT00KHY466FCDZ6ZH9V5::0",
          "invocationId": "inv:cab7e59a9c629d96b0c9673ba6592e30b47c9c14ab66d72f",
          "branchPath": "",
          "ordinal": 0,
          "kind": "agent",
          "args": {
            "role": "planner",
            "prompt": "Plan legacy"
          },
          "schema": {
            "kind": "object",
            "shape": {
              "area": {
                "kind": "string"
              }
            }
          },
          "argDigest": "00f3e03d3adc08c17ef227d11ac3eadf7d3a6eb16d3e9afcacb81f0d2681e344",
          "schemaDigest": "1ac0121933f47b0e4825db642342a2191e59a4927c145f0988ab7adac658ede1",
          "executor": "hc",
          "target": "hc/planner",
          "exclusiveCheckout": true,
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
            "01HF7YAT00KHY466FCDZ6ZH9V5::0#1"
          ],
          "result": {
            "area": "auth"
          },
          "failure": null,
          "attemptFailures": []
        },
        {
          "key": "01HF7YAT00KHY466FCDZ6ZH9V5::1",
          "invocationId": "inv:99f5628f4a05ca579dfff5c1040e638229fcdbb7cbfd42ec",
          "branchPath": "",
          "ordinal": 1,
          "kind": "parallel",
          "args": {
            "items": [
              "auth"
            ],
            "concurrency": 1
          },
          "schema": null,
          "argDigest": "19aab838058358c7f3241cd394dcf36014182a9792ac721bd260d48c9ebb5aac",
          "schemaDigest": null,
          "executor": null,
          "target": null,
          "exclusiveCheckout": false,
          "reservationReleased": true,
          "branchCount": 1,
          "concurrency": 1,
          "gateId": null,
          "wakeAt": null,
          "status": "settled",
          "attempt": 0,
          "attempts": 0,
          "childTaskId": null,
          "launchIds": [],
          "result": null,
          "failure": null,
          "attemptFailures": []
        },
        {
          "key": "01HF7YAT00KHY466FCDZ6ZH9V5:1.0:0",
          "invocationId": "inv:9dee156227ef6587950a13fd549cca296ea4348e66fef08c",
          "branchPath": "1.0",
          "ordinal": 0,
          "kind": "agent",
          "args": {
            "role": "reviewer",
            "prompt": "Review auth"
          },
          "schema": {
            "kind": "object",
            "shape": {
              "ok": {
                "kind": "boolean"
              }
            }
          },
          "argDigest": "1c51dc25f04996b04101be17ce7af3a0c2c5932b3336a44dfade978b3c6c5c4d",
          "schemaDigest": "6b9d1a067f5d4b51255afcca4f3c04ad0f25391d377cbc25a6dbe7e88a9e9a95",
          "executor": "hc",
          "target": "hc/reviewer",
          "exclusiveCheckout": true,
          "reservationReleased": true,
          "branchCount": null,
          "concurrency": null,
          "gateId": null,
          "wakeAt": null,
          "status": "settled",
          "attempt": 1,
          "attempts": 1,
          "childTaskId": "16",
          "launchIds": [
            "01HF7YAT00KHY466FCDZ6ZH9V5:1.0:0#1"
          ],
          "result": {
            "ok": true
          },
          "failure": null,
          "attemptFailures": []
        }
      ],
      "reservations": {
        "operations": 3,
        "workers": 2,
        "attempts": 2,
        "activeWorkers": 0
      },
      "result": {
        "plan": {
          "area": "auth"
        },
        "reviews": [
          {
            "ok": true
          }
        ]
      },
      "failure": null,
      "fence": {
        "cancelled": false,
        "at": null
      },
      "suspension": null,
      "workerAttempts": [],
      "unresolvedWorkers": []
    },
    "historyCanonical": "{\"artifactDigest\":\"33f7ba189059f3f474feccdfa62614ccaf0b6bf71e3828f9ec2fdb13e6368b67\",\"createdAt\":1700000000000,\"cursor\":8,\"deadlineAt\":1700086400000,\"entries\":[{\"argDigest\":\"00f3e03d3adc08c17ef227d11ac3eadf7d3a6eb16d3e9afcacb81f0d2681e344\",\"args\":{\"prompt\":\"Plan legacy\",\"role\":\"planner\"},\"attempt\":1,\"attemptFailures\":[],\"attempts\":1,\"branchCount\":null,\"branchPath\":\"\",\"childTaskId\":\"15\",\"concurrency\":null,\"exclusiveCheckout\":true,\"executor\":\"hc\",\"failure\":null,\"gateId\":null,\"invocationId\":\"inv:cab7e59a9c629d96b0c9673ba6592e30b47c9c14ab66d72f\",\"key\":\"01HF7YAT00KHY466FCDZ6ZH9V5::0\",\"kind\":\"agent\",\"launchIds\":[\"01HF7YAT00KHY466FCDZ6ZH9V5::0#1\"],\"ordinal\":0,\"reservationReleased\":true,\"result\":{\"area\":\"auth\"},\"schema\":{\"kind\":\"object\",\"shape\":{\"area\":{\"kind\":\"string\"}}},\"schemaDigest\":\"1ac0121933f47b0e4825db642342a2191e59a4927c145f0988ab7adac658ede1\",\"status\":\"settled\",\"target\":\"hc/planner\",\"wakeAt\":null},{\"argDigest\":\"19aab838058358c7f3241cd394dcf36014182a9792ac721bd260d48c9ebb5aac\",\"args\":{\"concurrency\":1,\"items\":[\"auth\"]},\"attempt\":0,\"attemptFailures\":[],\"attempts\":0,\"branchCount\":1,\"branchPath\":\"\",\"childTaskId\":null,\"concurrency\":1,\"exclusiveCheckout\":false,\"executor\":null,\"failure\":null,\"gateId\":null,\"invocationId\":\"inv:99f5628f4a05ca579dfff5c1040e638229fcdbb7cbfd42ec\",\"key\":\"01HF7YAT00KHY466FCDZ6ZH9V5::1\",\"kind\":\"parallel\",\"launchIds\":[],\"ordinal\":1,\"reservationReleased\":true,\"result\":null,\"schema\":null,\"schemaDigest\":null,\"status\":\"settled\",\"target\":null,\"wakeAt\":null},{\"argDigest\":\"1c51dc25f04996b04101be17ce7af3a0c2c5932b3336a44dfade978b3c6c5c4d\",\"args\":{\"prompt\":\"Review auth\",\"role\":\"reviewer\"},\"attempt\":1,\"attemptFailures\":[],\"attempts\":1,\"branchCount\":null,\"branchPath\":\"1.0\",\"childTaskId\":\"16\",\"concurrency\":null,\"exclusiveCheckout\":true,\"executor\":\"hc\",\"failure\":null,\"gateId\":null,\"invocationId\":\"inv:9dee156227ef6587950a13fd549cca296ea4348e66fef08c\",\"key\":\"01HF7YAT00KHY466FCDZ6ZH9V5:1.0:0\",\"kind\":\"agent\",\"launchIds\":[\"01HF7YAT00KHY466FCDZ6ZH9V5:1.0:0#1\"],\"ordinal\":0,\"reservationReleased\":true,\"result\":{\"ok\":true},\"schema\":{\"kind\":\"object\",\"shape\":{\"ok\":{\"kind\":\"boolean\"}}},\"schemaDigest\":\"6b9d1a067f5d4b51255afcca4f3c04ad0f25391d377cbc25a6dbe7e88a9e9a95\",\"status\":\"settled\",\"target\":\"hc/reviewer\",\"wakeAt\":null}],\"failure\":null,\"fence\":{\"at\":null,\"cancelled\":false},\"reservations\":{\"activeWorkers\":0,\"attempts\":2,\"operations\":3,\"workers\":2},\"result\":{\"plan\":{\"area\":\"auth\"},\"reviews\":[{\"ok\":true}]},\"runId\":\"01HF7YAT00KHY466FCDZ6ZH9V5\",\"started\":true,\"status\":\"completed\",\"suspension\":null,\"unresolvedWorkers\":[],\"updatedAt\":1700000000000,\"version\":1,\"versions\":{\"compiler\":\"7.0.2\",\"runtime\":\"v26.12.1\",\"sdk\":\"0.1.6\"},\"workerAttempts\":[]}",
    "historyDigest": "9665185a6e67ce106bbb2e264a94bff29ee48b6a04be09d688d0d28d43184968",
    "historyBytes": 2680,
    "artifactDigest": "33f7ba189059f3f474feccdfa62614ccaf0b6bf71e3828f9ec2fdb13e6368b67",
    "result": {
      "plan": {
        "area": "auth"
      },
      "reviews": [
        {
          "ok": true
        }
      ]
    }
  },
  "unfinished": {
    "source": "import { workflow, z } from '@thaodangspace/argos-sdk';\nexport default workflow({\n  input: z.object({ goal: z.string() }),\n  async run(ctx, { goal }) {\n    const plan = await ctx.agent({ role: 'planner', prompt: `Plan ${goal}`, output: z.object({ area: z.string() }) });\n    const decision = await ctx.gate({ question: 'Accept?', choices: ['accept', 'reject'] });\n    return { plan, decision };\n  },\n});\n",
    "input": {
      "goal": "legacy-unfinished"
    },
    "submittedOptions": {
      "limits": {},
      "requireCostCap": false
    },
    "projectRoot": "/private/var/folders/zv/vb_byz0x6nbf3qyg9z15cbx40000gp/T/argos-ww-capture-XFwEtd/project",
    "receipt": {
      "requestId": "req-ww-legacy-unfinished",
      "homeIdentity": "2359e428d1d6f55db5fe21a81077165360271c03eb23d16494441ec99ca53e1f",
      "requestDigest": "a24643066b9f2b47885b40eaad7c8fcbb5dab6415c8edd423b5ad5428f17f6fa",
      "runId": "01HF7YAT00KHY466FCDZ6ZH9V6",
      "rootTaskId": "11",
      "artifactDigest": "6d41744b228d6c4079d3a3810ded07572a5e361dbb380b696f9006cc3eec116c",
      "createdAt": 1700000000000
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
    "history": {
      "version": 1,
      "runId": "01HF7YAT00KHY466FCDZ6ZH9V6",
      "status": "waiting",
      "cursor": 6,
      "createdAt": 1700000000000,
      "updatedAt": 1700000000000,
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
          "key": "01HF7YAT00KHY466FCDZ6ZH9V6::0",
          "invocationId": "inv:5f82ae5969ff5bca39a150dc39f89623ec944c2e3b918f1a",
          "branchPath": "",
          "ordinal": 0,
          "kind": "agent",
          "args": {
            "role": "planner",
            "prompt": "Plan legacy-unfinished"
          },
          "schema": {
            "kind": "object",
            "shape": {
              "area": {
                "kind": "string"
              }
            }
          },
          "argDigest": "5b85f794381b90043596ffa889101b10ec9b491596615abf5f6f3021d3624d1c",
          "schemaDigest": "1ac0121933f47b0e4825db642342a2191e59a4927c145f0988ab7adac658ede1",
          "executor": "hc",
          "target": "hc/planner",
          "exclusiveCheckout": true,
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
            "01HF7YAT00KHY466FCDZ6ZH9V6::0#1"
          ],
          "result": {
            "area": "auth"
          },
          "failure": null,
          "attemptFailures": []
        },
        {
          "key": "01HF7YAT00KHY466FCDZ6ZH9V6::1",
          "invocationId": "inv:6e454586e4b346136bfca9d03968fea5c4edb287f348307c",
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
          "reservationReleased": false,
          "branchCount": null,
          "concurrency": null,
          "gateId": "gate-386ebb3399ebcc0979a3d9606a352849",
          "wakeAt": null,
          "status": "pending",
          "attempt": 0,
          "attempts": 0,
          "childTaskId": "16",
          "launchIds": [],
          "result": null,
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
      "result": null,
      "failure": null,
      "fence": {
        "cancelled": false,
        "at": null
      },
      "suspension": null,
      "workerAttempts": [],
      "unresolvedWorkers": []
    },
    "historyCanonical": "{\"artifactDigest\":\"6d41744b228d6c4079d3a3810ded07572a5e361dbb380b696f9006cc3eec116c\",\"createdAt\":1700000000000,\"cursor\":6,\"deadlineAt\":1700086400000,\"entries\":[{\"argDigest\":\"5b85f794381b90043596ffa889101b10ec9b491596615abf5f6f3021d3624d1c\",\"args\":{\"prompt\":\"Plan legacy-unfinished\",\"role\":\"planner\"},\"attempt\":1,\"attemptFailures\":[],\"attempts\":1,\"branchCount\":null,\"branchPath\":\"\",\"childTaskId\":\"15\",\"concurrency\":null,\"exclusiveCheckout\":true,\"executor\":\"hc\",\"failure\":null,\"gateId\":null,\"invocationId\":\"inv:5f82ae5969ff5bca39a150dc39f89623ec944c2e3b918f1a\",\"key\":\"01HF7YAT00KHY466FCDZ6ZH9V6::0\",\"kind\":\"agent\",\"launchIds\":[\"01HF7YAT00KHY466FCDZ6ZH9V6::0#1\"],\"ordinal\":0,\"reservationReleased\":true,\"result\":{\"area\":\"auth\"},\"schema\":{\"kind\":\"object\",\"shape\":{\"area\":{\"kind\":\"string\"}}},\"schemaDigest\":\"1ac0121933f47b0e4825db642342a2191e59a4927c145f0988ab7adac658ede1\",\"status\":\"settled\",\"target\":\"hc/planner\",\"wakeAt\":null},{\"argDigest\":\"b2f0fecb68f66abefb6af96f3377a9bb5133ed4d1ca008d3bf5b8afd3377b1a3\",\"args\":{\"choices\":[\"accept\",\"reject\"],\"question\":\"Accept?\"},\"attempt\":0,\"attemptFailures\":[],\"attempts\":0,\"branchCount\":null,\"branchPath\":\"\",\"childTaskId\":\"16\",\"concurrency\":null,\"exclusiveCheckout\":false,\"executor\":null,\"failure\":null,\"gateId\":\"gate-386ebb3399ebcc0979a3d9606a352849\",\"invocationId\":\"inv:6e454586e4b346136bfca9d03968fea5c4edb287f348307c\",\"key\":\"01HF7YAT00KHY466FCDZ6ZH9V6::1\",\"kind\":\"gate\",\"launchIds\":[],\"ordinal\":1,\"reservationReleased\":false,\"result\":null,\"schema\":null,\"schemaDigest\":null,\"status\":\"pending\",\"target\":null,\"wakeAt\":null}],\"failure\":null,\"fence\":{\"at\":null,\"cancelled\":false},\"reservations\":{\"activeWorkers\":0,\"attempts\":1,\"operations\":2,\"workers\":1},\"result\":null,\"runId\":\"01HF7YAT00KHY466FCDZ6ZH9V6\",\"started\":true,\"status\":\"waiting\",\"suspension\":null,\"unresolvedWorkers\":[],\"updatedAt\":1700000000000,\"version\":1,\"versions\":{\"compiler\":\"7.0.2\",\"runtime\":\"v26.12.1\",\"sdk\":\"0.1.6\"},\"workerAttempts\":[]}",
    "historyDigest": "4b3010b48ac7dc261e4800faf2ba1f27e18dc8caa7619ec8b2a7c40a11ab83df",
    "historyBytes": 1942,
    "artifactDigest": "6d41744b228d6c4079d3a3810ded07572a5e361dbb380b696f9006cc3eec116c"
  },
  "operations": {
    "root": {
      "key": "01HF7YAT00KHY466FCDZ6ZH9V5::0",
      "invocationId": "inv:cab7e59a9c629d96b0c9673ba6592e30b47c9c14ab66d72f",
      "branchPath": "",
      "ordinal": 0,
      "kind": "agent",
      "args": {
        "role": "planner",
        "prompt": "Plan legacy"
      },
      "schema": {
        "kind": "object",
        "shape": {
          "area": {
            "kind": "string"
          }
        }
      },
      "argDigest": "00f3e03d3adc08c17ef227d11ac3eadf7d3a6eb16d3e9afcacb81f0d2681e344",
      "schemaDigest": "1ac0121933f47b0e4825db642342a2191e59a4927c145f0988ab7adac658ede1",
      "executor": "hc",
      "target": "hc/planner",
      "exclusiveCheckout": true,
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
        "01HF7YAT00KHY466FCDZ6ZH9V5::0#1"
      ],
      "result": {
        "area": "auth"
      },
      "failure": null,
      "attemptFailures": []
    },
    "parallel": {
      "key": "01HF7YAT00KHY466FCDZ6ZH9V5::1",
      "invocationId": "inv:99f5628f4a05ca579dfff5c1040e638229fcdbb7cbfd42ec",
      "branchPath": "",
      "ordinal": 1,
      "kind": "parallel",
      "args": {
        "items": [
          "auth"
        ],
        "concurrency": 1
      },
      "schema": null,
      "argDigest": "19aab838058358c7f3241cd394dcf36014182a9792ac721bd260d48c9ebb5aac",
      "schemaDigest": null,
      "executor": null,
      "target": null,
      "exclusiveCheckout": false,
      "reservationReleased": true,
      "branchCount": 1,
      "concurrency": 1,
      "gateId": null,
      "wakeAt": null,
      "status": "settled",
      "attempt": 0,
      "attempts": 0,
      "childTaskId": null,
      "launchIds": [],
      "result": null,
      "failure": null,
      "attemptFailures": []
    },
    "branch": {
      "key": "01HF7YAT00KHY466FCDZ6ZH9V5:1.0:0",
      "invocationId": "inv:9dee156227ef6587950a13fd549cca296ea4348e66fef08c",
      "branchPath": "1.0",
      "ordinal": 0,
      "kind": "agent",
      "args": {
        "role": "reviewer",
        "prompt": "Review auth"
      },
      "schema": {
        "kind": "object",
        "shape": {
          "ok": {
            "kind": "boolean"
          }
        }
      },
      "argDigest": "1c51dc25f04996b04101be17ce7af3a0c2c5932b3336a44dfade978b3c6c5c4d",
      "schemaDigest": "6b9d1a067f5d4b51255afcca4f3c04ad0f25391d377cbc25a6dbe7e88a9e9a95",
      "executor": "hc",
      "target": "hc/reviewer",
      "exclusiveCheckout": true,
      "reservationReleased": true,
      "branchCount": null,
      "concurrency": null,
      "gateId": null,
      "wakeAt": null,
      "status": "settled",
      "attempt": 1,
      "attempts": 1,
      "childTaskId": "16",
      "launchIds": [
        "01HF7YAT00KHY466FCDZ6ZH9V5:1.0:0#1"
      ],
      "result": {
        "ok": true
      },
      "failure": null,
      "attemptFailures": []
    }
  },
  "review": {
    "sourceSha256": "794adc8132f23385d4319d3b27905d2d28f3025064b256a64d7e93240277a467",
    "sourceBytes": 855,
    "compiledSha256": "39b845085fab23be60dc951091aa0ec819a388ed81b5b917bee27215e5d0ac80",
    "compiledBytes": 1150,
    "inputSchemaDigest": "097bc7ab2b49cc30fa37d3d88da82ce7667f9b68bc0c362a704709d9937539b6",
    "versions": {
      "sdk": "0.1.6",
      "compiler": "7.0.2",
      "runtime": "v26.12.1"
    }
  },
  "sourceDigest": "2a0ced2ac166ac705f51d8afb2c14dd0f40302828b8003b78c4a980226dd4d6e"
};
