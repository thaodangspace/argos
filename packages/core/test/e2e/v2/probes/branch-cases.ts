/**
 * Argos v2 Phase 3 E2E probe: branch fixtures, the deterministic replay SDK runtime, and the
 * source-policy validator.
 *
 * Everything here is test-only. The replay SDK runtime is a plain JavaScript function expression
 * evaluated inside the Phase 1 isolated `node:vm` helper; it never touches Node, time or entropy.
 * It reads the committed replay history from `scripted.replay`, returns stored successes or typed
 * failures, blocks (without throwing) at a pending or new operation, and reports either a blocked
 * frontier, a terminal result, or a fatal policy / nondeterministic-workflow outcome through the
 * helper's outcome channel. Because a fatal outcome never throws into workflow code, `try/catch`
 * cannot intercept it.
 */

import { REVIEW_WORKFLOW_SOURCE } from "./fixtures.js";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ReplayScript } from "./replay.js";

export { REVIEW_WORKFLOW_SOURCE };

/** The replay runtime evaluated inside the Phase 1 isolated helper in place of the scripted SDK. */
export const REPLAY_SDK_RUNTIME_SOURCE = `(function createReplaySdk(scripted) {
  "use strict";
  var config = (scripted && scripted.replay) || {};
  var runId = String(config.runId || "");
  var historyList = Array.isArray(config.history) ? config.history : [];
  var history = Object.create(null);
  for (var h = 0; h < historyList.length; h += 1) {
    var historical = historyList[h];
    history[historical.key] = historical;
  }
  var policy = (config.policy && typeof config.policy === "object") ? config.policy : {};
  var allowedRoles = Array.isArray(policy.allowedRoles) ? policy.allowedRoles.slice() : null;
  var stats = { agentCalls: 0, gateCalls: 0, parallelCalls: 0, maxWorkers: 0 };
  var consumedOrder = [];
  var consumedSet = Object.create(null);
  var newCommands = [];
  var newCommandKeys = Object.create(null);
  var pendingKeys = [];
  var pendingSet = Object.create(null);
  var outstanding = [];
  var fatal = null;
  var finalized = false;
  var currentBranch = null;
  var rootBranch = null;
  var NEVER = new Promise(function () {});

  function canon(value) {
    if (value === null) return "null";
    var kind = typeof value;
    if (kind === "string") return JSON.stringify(value);
    if (kind === "number") {
      if (!Number.isFinite(value)) throw new Error("non_finite_number");
      return JSON.stringify(value);
    }
    if (kind === "boolean") return value ? "true" : "false";
    if (kind === "object") {
      if (Array.isArray(value)) {
        var items = [];
        for (var i = 0; i < value.length; i += 1) items.push(canon(value[i]));
        return "[" + items.join(",") + "]";
      }
      var keys = Object.keys(value).sort();
      var fields = [];
      for (var j = 0; j < keys.length; j += 1) {
        var key = keys[j];
        var entry = value[key];
        if (typeof entry === "function" || entry === undefined) throw new Error("non_json_value");
        fields.push(JSON.stringify(key) + ":" + canon(entry));
      }
      return "{" + fields.join(",") + "}";
    }
    throw new Error("non_json_value");
  }

  function cloneJson(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function neverCall(branch) {
    var record = { branch: branch, awaited: false, settled: false };
    outstanding.push(record);
    return {
      then: function () {
        record.awaited = true;
        return NEVER;
      },
      catch: function () {
        record.awaited = true;
        return NEVER;
      },
      finally: function () {
        record.awaited = true;
        return NEVER;
      },
    };
  }

  function resolvedCall(value, branch) {
    var record = { branch: branch, awaited: false, settled: true };
    outstanding.push(record);
    var promise = Promise.resolve(value);
    return {
      then: function (onOk, onErr) {
        record.awaited = true;
        return promise.then(onOk, onErr);
      },
      catch: function (onErr) {
        record.awaited = true;
        return promise.then(undefined, onErr);
      },
      finally: function (onFin) {
        record.awaited = true;
        return promise.finally(onFin);
      },
    };
  }

  function rejectedCall(error, branch) {
    var record = { branch: branch, awaited: false, settled: true };
    outstanding.push(record);
    return {
      then: function (onOk, onErr) {
        record.awaited = true;
        return Promise.reject(error).then(onOk, onErr);
      },
      catch: function (onErr) {
        record.awaited = true;
        return Promise.reject(error).then(undefined, onErr);
      },
      finally: function (onFin) {
        record.awaited = true;
        return Promise.reject(error).finally(onFin);
      },
    };
  }

  function makeBranch(branchPath) {
    var branch = {
      branchPath: branchPath,
      ordinal: 0,
      blocked: false,
      blockedResolve: null,
      blockedPromise: null,
    };
    branch.blockedPromise = new Promise(function (resolve) {
      branch.blockedResolve = resolve;
    });
    return branch;
  }

  function blockBranch(branch) {
    if (branch === null || branch.blocked) return;
    branch.blocked = true;
    if (branch.blockedResolve) {
      var resolve = branch.blockedResolve;
      branch.blockedResolve = null;
      resolve();
    }
  }

  function setOutcome(outcome) {
    if (finalized) return;
    finalized = true;
    globalThis.__argosProbeOutcome = JSON.stringify({
      ok: true,
      result: outcome,
      calls: stats,
    });
  }

  function setFatal(code, reason, message) {
    if (fatal !== null || finalized) return;
    fatal = {
      kind: "fatal",
      code: String(code),
      reason: reason === null || reason === undefined ? null : String(reason),
      message: String(message === null || message === undefined ? code : message).slice(0, 400),
    };
    setOutcome(fatal);
  }

  function recordConsumed(key) {
    if (consumedSet[key] === true) {
      setFatal("nondeterministic_workflow", "duplicate_operation", "operation consumed twice: " + key);
      return;
    }
    consumedSet[key] = true;
    consumedOrder.push(key);
  }

  function addCommand(command) {
    if (newCommandKeys[command.key] === true) return;
    newCommandKeys[command.key] = true;
    newCommands.push(command);
  }

  function addPending(key) {
    if (pendingSet[key] === true) return;
    pendingSet[key] = true;
    pendingKeys.push(key);
  }

  function schemaToJson(schema) {
    if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
      throw new Error("invalid_schema");
    }
    if (schema.kind === "string" || schema.kind === "number" || schema.kind === "boolean") {
      return { kind: schema.kind };
    }
    if (schema.kind === "array") {
      var item = schemaToJson(schema.item);
      var max = schema.maxItems;
      if (max !== null && max !== undefined) {
        if (typeof max !== "number" || !Number.isFinite(max) || max < 0) {
          throw new Error("invalid_schema_max");
        }
        max = Math.floor(max);
      } else {
        max = null;
      }
      return { kind: "array", item: item, max: max };
    }
    if (schema.kind === "object") {
      var shape = schema.shape;
      if (!shape || typeof shape !== "object" || Array.isArray(shape)) {
        throw new Error("invalid_schema_shape");
      }
      var out = {};
      var keys = Object.keys(shape).sort();
      for (var k = 0; k < keys.length; k += 1) {
        out[keys[k]] = schemaToJson(shape[keys[k]]);
      }
      return { kind: "object", shape: out };
    }
    throw new Error("invalid_schema_kind");
  }

  function operationError(failure) {
    var error = new Error(String(failure.message));
    error.name = "WorkflowOperationError";
    error.code = String(failure.code);
    error.message = String(failure.message);
    error.failure = { code: String(failure.code), message: String(failure.message) };
    error.__argosOperationFailure = true;
    return error;
  }

  function parseOperationOptions(kind, options) {
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      throw new Error("options must be an object");
    }
    if (kind === "agent") {
      if (typeof options.role !== "string" || options.role.length === 0) throw new Error("role must be a string");
      if (typeof options.prompt !== "string") throw new Error("prompt must be a string");
      return {
        args: { role: options.role, prompt: options.prompt },
        schema: schemaToJson(options.output),
      };
    }
    if (typeof options.question !== "string" || options.question.length === 0) {
      throw new Error("question must be a string");
    }
    if (!Array.isArray(options.choices) || options.choices.length === 0) {
      throw new Error("choices must be a non-empty array");
    }
    var choices = [];
    for (var i = 0; i < options.choices.length; i += 1) {
      if (typeof options.choices[i] !== "string" || options.choices[i].length === 0) {
        throw new Error("choice must be a non-empty string");
      }
      choices.push(options.choices[i]);
    }
    return { args: { question: options.question, choices: choices }, schema: null };
  }

  function operation(kind, options) {
    if (fatal !== null || finalized) return neverCall(currentBranch);
    var branch = currentBranch;
    if (branch === null) {
      setFatal("policy_violation", "no_branch", "operation outside workflow");
      return neverCall(branch);
    }
    var ordinal = branch.ordinal;
    branch.ordinal = ordinal + 1;
    var parsed;
    try {
      parsed = parseOperationOptions(kind, options);
    } catch (error) {
      setFatal("policy_violation", "invalid_arguments", error && error.message ? error.message : "invalid arguments");
      return neverCall(branch);
    }
    if (kind === "agent") {
      if (allowedRoles !== null && allowedRoles.indexOf(parsed.args.role) === -1) {
        setFatal("policy_violation", "role_denied", "role is not allowed: " + parsed.args.role);
        return neverCall(branch);
      }
      stats.agentCalls += 1;
    } else {
      stats.gateCalls += 1;
    }
    var argCanonical;
    var schemaCanonical;
    try {
      argCanonical = canon(parsed.args);
      schemaCanonical = parsed.schema === null ? null : canon(parsed.schema);
    } catch (error) {
      setFatal("policy_violation", "invalid_arguments", error && error.message ? error.message : "non-json arguments");
      return neverCall(branch);
    }
    var key = runId + ":" + branch.branchPath + ":" + String(ordinal);
    var historical = history[key];
    if (historical !== undefined) {
      if (historical.kind !== kind) {
        setFatal("nondeterministic_workflow", "kind", "operation " + key + " changed kind");
        return neverCall(branch);
      }
      if ((historical.schemaCanonical === null ? null : historical.schemaCanonical) !== (schemaCanonical === null ? null : schemaCanonical)) {
        setFatal("nondeterministic_workflow", "output_schema", "operation " + key + " changed output schema");
        return neverCall(branch);
      }
      if (historical.argCanonical !== argCanonical) {
        setFatal("nondeterministic_workflow", "argument", "operation " + key + " changed arguments");
        return neverCall(branch);
      }
      recordConsumed(key);
      if (fatal !== null) return neverCall(branch);
      if (historical.status === "settled") {
        return resolvedCall(cloneJson(historical.result), branch);
      }
      if (historical.status === "failed") {
        return rejectedCall(operationError(historical.failure), branch);
      }
      addPending(key);
      blockBranch(branch);
      return neverCall(branch);
    }
    addCommand({
      key: key,
      branchPath: branch.branchPath,
      ordinal: ordinal,
      kind: kind,
      args: parsed.args,
      schema: parsed.schema,
      argCanonical: argCanonical,
      schemaCanonical: schemaCanonical,
      branchCount: null,
      concurrency: null,
    });
    blockBranch(branch);
    return neverCall(branch);
  }

  function branchPathFor(parentBranch, ordinal, index) {
    var extension = String(ordinal) + "." + String(index);
    return parentBranch.branchPath === "" ? extension : parentBranch.branchPath + "/" + extension;
  }

  function hasUnawaitedForBranch(branch) {
    for (var i = 0; i < outstanding.length; i += 1) {
      var record = outstanding[i];
      if (record.branch === branch && record.awaited !== true) return true;
    }
    return false;
  }

  function hasUnawaitedAny() {
    for (var i = 0; i < outstanding.length; i += 1) {
      if (outstanding[i].awaited !== true) return true;
    }
    return false;
  }

  function hasUnconsumedHistoryUnder(branchPath) {
    var prefix = branchPath + "/";
    for (var i = 0; i < historyList.length; i += 1) {
      var entry = historyList[i];
      if (consumedSet[entry.key] === true) continue;
      if (entry.branchPath === branchPath || entry.branchPath.indexOf(prefix) === 0) return entry.key;
    }
    return null;
  }

  function hasUnconsumedHistoryUnderParallel(parentPath, ordinal) {
    var base = parentPath === "" ? String(ordinal) + "." : parentPath + "/" + String(ordinal) + ".";
    for (var i = 0; i < historyList.length; i += 1) {
      var entry = historyList[i];
      if (consumedSet[entry.key] === true) continue;
      if (entry.branchPath.indexOf(base) === 0) return entry.key;
    }
    return null;
  }

  function trackParallelPromise(promise, parentBranch) {
    var record = { branch: parentBranch, awaited: false, settled: false };
    outstanding.push(record);
    return {
      then: function (onOk, onErr) {
        record.awaited = true;
        return promise.then(function (value) {
          record.settled = true;
          return onOk ? onOk(value) : value;
        }, function (error) {
          record.settled = true;
          if (onErr) return onErr(error);
          throw error;
        });
      },
      catch: function (onErr) {
        record.awaited = true;
        return promise.then(undefined, function (error) {
          record.settled = true;
          return onErr ? onErr(error) : Promise.reject(error);
        });
      },
      finally: function (onFin) {
        record.awaited = true;
        return promise.finally(onFin);
      },
    };
  }

  async function executeParallel(parentBranch, ordered, run, effective, ordinal) {
    if (ordered.length === 0) return [];
    var results = new Array(ordered.length);
    var errors = new Array(ordered.length);
    var nextIndex = 0;
    var active = 0;
    var blockedCount = 0;
    while (true) {
      while (nextIndex < ordered.length && active < effective) {
        var index = nextIndex;
        nextIndex += 1;
        active += 1;
        var branch = makeBranch(branchPathFor(parentBranch, ordinal, index));
        currentBranch = branch;
        var runResult;
        try {
          runResult = run(cloneJson(ordered[index]), index);
        } catch (error) {
          runResult = Promise.reject(error);
        }
        var runPromise = Promise.resolve(runResult);
        var race = await Promise.race([
          runPromise.then(function (value) {
            return { kind: "value", value: value };
          }, function (error) {
            return { kind: "error", error: error };
          }),
          branch.blockedPromise.then(function () {
            return { kind: "blocked" };
          }),
        ]);
        currentBranch = parentBranch;
        if (fatal !== null || finalized) return await NEVER;
        if (race.kind === "blocked") {
          blockedCount += 1;
          continue;
        }
        active -= 1;
        if (race.kind === "value") {
          if (hasUnawaitedForBranch(branch)) {
            setFatal("policy_violation", "floating_promise", "unawaited operation in parallel branch " + branch.branchPath);
            return await NEVER;
          }
          try {
            results[index] = cloneJson(race.value);
          } catch (error) {
            setFatal("policy_violation", "non_json_result", "branch result is not finite JSON");
            return await NEVER;
          }
          var unconsumedBranch = hasUnconsumedHistoryUnder(branch.branchPath);
          if (unconsumedBranch !== null) {
            setFatal("nondeterministic_workflow", "branch_history", "unconsumed history at branch boundary: " + unconsumedBranch);
            return await NEVER;
          }
        } else {
          errors[index] = race.error;
        }
      }
      if (fatal !== null || finalized) return await NEVER;
      if (nextIndex >= ordered.length && active === 0) {
        var unconsumedParallel = hasUnconsumedHistoryUnderParallel(parentBranch.branchPath, ordinal);
        if (unconsumedParallel !== null) {
          setFatal("nondeterministic_workflow", "branch_history", "unconsumed history at parallel boundary: " + unconsumedParallel);
          return await NEVER;
        }
        for (var e = 0; e < ordered.length; e += 1) {
          if (errors[e] !== undefined) throw errors[e];
        }
        return results;
      }
      if (blockedCount > 0) {
        blockBranch(parentBranch);
        return await NEVER;
      }
      blockBranch(parentBranch);
      return await NEVER;
    }
  }

  function parallel(items, run, options) {
    if (fatal !== null || finalized) return neverCall(currentBranch);
    var parentBranch = currentBranch;
    if (parentBranch === null) {
      setFatal("policy_violation", "no_branch", "parallel outside workflow");
      return neverCall(null);
    }
    var ordinal = parentBranch.ordinal;
    parentBranch.ordinal = ordinal + 1;
    if (!Array.isArray(items) || typeof run !== "function") {
      setFatal("policy_violation", "invalid_arguments", "parallel requires an items array and callback");
      return neverCall(parentBranch);
    }
    var ordered;
    try {
      ordered = cloneJson(items);
    } catch (error) {
      setFatal("policy_violation", "invalid_arguments", "parallel items are not finite JSON");
      return neverCall(parentBranch);
    }
    var requested = options && typeof options.concurrency === "number" ? options.concurrency : ordered.length;
    if (!Number.isFinite(requested) || requested < 1) {
      if (ordered.length === 0) requested = 1;
      else {
        setFatal("policy_violation", "invalid_arguments", "concurrency must be a positive finite number");
        return neverCall(parentBranch);
      }
    }
    var effective = ordered.length === 0 ? 0 : Math.max(1, Math.min(Math.floor(requested), ordered.length));
    stats.parallelCalls += 1;
    if (effective > stats.maxWorkers) stats.maxWorkers = effective;
    var args = { items: ordered, concurrency: effective };
    var argCanonical;
    try {
      argCanonical = canon(args);
    } catch (error) {
      setFatal("policy_violation", "invalid_arguments", "parallel arguments are not finite JSON");
      return neverCall(parentBranch);
    }
    var key = runId + ":" + parentBranch.branchPath + ":" + String(ordinal);
    var historical = history[key];
    if (historical === undefined) {
      addCommand({
        key: key,
        branchPath: parentBranch.branchPath,
        ordinal: ordinal,
        kind: "parallel",
        args: args,
        schema: null,
        argCanonical: argCanonical,
        schemaCanonical: null,
        branchCount: ordered.length,
        concurrency: effective,
      });
      blockBranch(parentBranch);
      return neverCall(parentBranch);
    }
    if (historical.kind !== "parallel") {
      setFatal("nondeterministic_workflow", "kind", "operation " + key + " changed kind");
      return neverCall(parentBranch);
    }
    if (historical.branchCount !== ordered.length) {
      setFatal("nondeterministic_workflow", "branch_count", "operation " + key + " changed branch count");
      return neverCall(parentBranch);
    }
    if (historical.argCanonical !== argCanonical) {
      setFatal("nondeterministic_workflow", "argument", "operation " + key + " changed arguments");
      return neverCall(parentBranch);
    }
    recordConsumed(key);
    if (fatal !== null) return neverCall(parentBranch);
    if (historical.status === "failed") {
      return rejectedCall(operationError(historical.failure), parentBranch);
    }
    return trackParallelPromise(executeParallel(parentBranch, ordered, run, effective, ordinal), parentBranch);
  }

  var z = {
    string: function () {
      return { kind: "string" };
    },
    number: function () {
      return { kind: "number" };
    },
    boolean: function () {
      return { kind: "boolean" };
    },
    array: function (item) {
      var schema = { kind: "array", item: item, maxItems: null };
      Object.defineProperty(schema, "max", {
        enumerable: false,
        value: function (n) {
          if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || Math.floor(n) !== n) {
            throw new Error("invalid_max");
          }
          schema.maxItems = n;
          return schema;
        },
      });
      return schema;
    },
    object: function (shape) {
      if (!shape || typeof shape !== "object" || Array.isArray(shape)) throw new Error("invalid_schema_shape");
      return { kind: "object", shape: shape };
    },
  };

  var userDefinition = null;
  var userRunPromise = null;
  var userSettled = false;
  var checkRetries = 0;
  var checkScheduled = false;

  function findUnawaited() {
    for (var i = 0; i < outstanding.length; i += 1) {
      if (outstanding[i].awaited !== true) return true;
    }
    return false;
  }

  function handleUserResult(value) {
    if (fatal !== null || finalized) return;
    if (findUnawaited()) {
      setFatal("policy_violation", "floating_promise", "workflow returned with an unawaited operation");
      return;
    }
    for (var i = 0; i < historyList.length; i += 1) {
      if (consumedSet[historyList[i].key] !== true) {
        setFatal("nondeterministic_workflow", "return", "workflow returned with unconsumed history: " + historyList[i].key);
        return;
      }
    }
    var resultJson;
    try {
      resultJson = cloneJson(value);
    } catch (error) {
      setFatal("policy_violation", "non_json_result", "workflow result is not finite JSON");
      return;
    }
    setOutcome({ kind: "complete", result: resultJson, consumed: consumedOrder.slice() });
  }

  function handleUserReject(error) {
    if (fatal !== null || finalized) return;
    if (error && error.__argosOperationFailure === true) {
      var failure = error.failure || { code: "operation_failed", message: String(error.message) };
      setOutcome({
        kind: "operation_failure",
        failure: { code: String(failure.code), message: String(failure.message).slice(0, 400) },
        consumed: consumedOrder.slice(),
      });
      return;
    }
    setOutcome({
      kind: "operation_failure",
      failure: {
        code: "workflow_error",
        message: String(error && error.message !== undefined ? error.message : error).slice(0, 400),
      },
      consumed: consumedOrder.slice(),
    });
  }

  function finalizeBlocked() {
    if (fatal !== null || finalized || userSettled) return;
    if (findUnawaited()) {
      setFatal("policy_violation", "floating_promise", "workflow blocked with an unawaited operation");
      return;
    }
    setOutcome({
      kind: "blocked",
      commands: newCommands.slice(),
      pendingKeys: pendingKeys.slice(),
      consumed: consumedOrder.slice(),
    });
  }

  function scheduleBlockedCheck() {
    if (checkScheduled || finalized || userSettled) return;
    checkScheduled = true;
    Promise.resolve().then(function () {
      Promise.resolve().then(function () {
        checkScheduled = false;
        if (fatal !== null || finalized || userSettled) return;
        var unawaited = findUnawaited();
        if (unawaited && checkRetries < 8) {
          checkRetries += 1;
          scheduleBlockedCheck();
          return;
        }
        if (unawaited) {
          setFatal("policy_violation", "floating_promise", "workflow blocked with an unawaited operation");
          return;
        }
        if (rootBranch !== null && rootBranch.blocked) finalizeBlocked();
      });
    });
  }

  function startWorkflow(ctx, inputValue, definition) {
    rootBranch = makeBranch("");
    currentBranch = rootBranch;
    userDefinition = definition;
    try {
      userRunPromise = Promise.resolve(definition.run(ctx, inputValue));
    } catch (error) {
      userSettled = true;
      handleUserReject(error);
      return;
    }
    userRunPromise.then(function (value) {
      if (userSettled) return;
      userSettled = true;
      handleUserResult(value);
    }, function (error) {
      if (userSettled) return;
      userSettled = true;
      handleUserReject(error);
    });
    rootBranch.blockedPromise.then(function () {
      scheduleBlockedCheck();
    });
  }

  function workflow(definition) {
    if (!definition || typeof definition !== "object" || typeof definition.run !== "function") {
      throw new Error("invalid_workflow_definition");
    }
    userDefinition = definition;
    return {
      input: definition.input,
      run: function (ctx, inputValue) {
        if (fatal === null && !finalized) startWorkflow(ctx, inputValue, definition);
        return NEVER;
      },
    };
  }

  var replayContext = {
    agent: function (options) {
      return operation("agent", options);
    },
    gate: function (options) {
      return operation("gate", options);
    },
    parallel: function (items, run, options) {
      return parallel(items, run, options);
    },
  };

  function createContext() {
    return replayContext;
  }

  return {
    sdk: { workflow: workflow, z: z },
    createContext: createContext,
    stats: function () {
      return {
        agentCalls: stats.agentCalls,
        gateCalls: stats.gateCalls,
        parallelCalls: stats.parallelCalls,
        maxWorkers: stats.maxWorkers,
      };
    },
  };
})`;

// ------------------------------------------------------------------ workflow fixtures

export const NESTED_FANOUT_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "",
  "export default workflow({",
  "  input: z.object({ goal: z.string() }),",
  "  async run(ctx, { goal }) {",
  "    const plan = await ctx.agent({",
  "      role: 'planner', prompt: goal,",
  "      output: z.object({ areas: z.array(z.string()).max(4) }),",
  "    });",
  "    const rows = await ctx.parallel(plan.areas, async area => {",
  "      const checks = await ctx.parallel(['read', 'write'], async check => {",
  "        return ctx.agent({",
  "          role: 'checker', prompt: `Check ${area} ${check} for: ${goal}`,",
  "          output: z.object({ ok: z.boolean() }),",
  "        });",
  "      }, { concurrency: 2 });",
  "      return { area, checks };",
  "    }, { concurrency: 2 });",
  "    return { rows };",
  "  },",
  "});",
  "",
].join("\n");

export const CAUGHT_FAILURE_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "",
  "export default workflow({",
  "  input: z.object({}),",
  "  async run(ctx) {",
  "    try {",
  "      await ctx.agent({ role: 'risky', prompt: 'run', output: z.object({ value: z.number() }) });",
  "      return { recovered: false };",
  "    } catch (error) {",
  "      const failure = error as { code: string; message: string };",
  "      const retry = await ctx.agent({",
  "        role: 'recover', prompt: 'retry ' + failure.code,",
  "        output: z.object({ value: z.number() }),",
  "      });",
  "      return { recovered: true, code: failure.code, value: retry.value };",
  "    }",
  "  },",
  "});",
  "",
].join("\n");

export const RETRY_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "",
  "export default workflow({",
  "  input: z.object({ target: z.string() }),",
  "  async run(ctx, { target }) {",
  "    return ctx.agent({ role: 'flaky', prompt: target, output: z.object({ value: z.number() }) });",
  "  },",
  "});",
  "",
].join("\n");

export const FLOATING_PROMISE_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "",
  "export default workflow({",
  "  input: z.object({}),",
  "  async run(ctx) {",
  "    ctx.agent({ role: 'planner', prompt: 'x', output: z.object({ ok: z.boolean() }) });",
  "    return { ok: true };",
  "  },",
  "});",
  "",
].join("\n");

export const POLICY_UNCAUGHT_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "",
  "export default workflow({",
  "  input: z.object({}),",
  "  async run(ctx) {",
  "    try {",
  "      await ctx.agent({ role: 'forbidden', prompt: 'x', output: z.object({ ok: z.boolean() }) });",
  "      return { caught: false };",
  "    } catch (error) {",
  "      return { caught: true };",
  "    }",
  "  },",
  "});",
  "",
].join("\n");

export const UNCAUGHT_MISMATCH_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "",
  "export default workflow({",
  "  input: z.object({ goal: z.string() }),",
  "  async run(ctx, { goal }) {",
  "    try {",
  "      const plan = await ctx.agent({",
  "        role: 'planner', prompt: goal + ' (changed)',",
  "        output: z.object({ areas: z.array(z.string()).max(12) }),",
  "      });",
  "      return { result: 'changed', plan };",
  "    } catch (error) {",
  "      return { result: 'caught' };",
  "    }",
  "  },",
  "});",
  "",
].join("\n");

export const SHARED_MUTATION_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "",
  "export default workflow({",
  "  input: z.object({ items: z.array(z.string()) }),",
  "  async run(ctx, { items }) {",
  "    let total = 0;",
  "    const results = await ctx.parallel(items, async item => {",
  "      total += 1;",
  "      return ctx.agent({",
  "        role: 'worker', prompt: item + ':' + total,",
  "        output: z.object({ ok: z.boolean() }),",
  "      });",
  "    }, { concurrency: 2 });",
  "    return { total, results };",
  "  },",
  "});",
  "",
].join("\n");

export const UNSUPPORTED_CLOSURE_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "",
  "export default workflow({",
  "  input: z.object({ items: z.array(z.string()) }),",
  "  async run(ctx, { items }) {",
  "    const makePrompt = (item: string) => item + '!';",
  "    const results = await ctx.parallel(items, async item => {",
  "      return ctx.agent({",
  "        role: 'worker', prompt: makePrompt(item),",
  "        output: z.object({ ok: z.boolean() }),",
  "      });",
  "    }, { concurrency: 2 });",
  "    return { results };",
  "  },",
  "});",
  "",
].join("\n");

export const DIRECT_ASYNC_API_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "",
  "export default workflow({",
  "  input: z.object({}),",
  "  async run(ctx) {",
  "    const now = Date.now();",
  "    return { now };",
  "  },",
  "});",
  "",
].join("\n");

export const NATIVE_RACE_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "",
  "export default workflow({",
  "  input: z.object({}),",
  "  async run(ctx) {",
  "    const value = await Promise.race([",
  "      ctx.agent({ role: 'a', prompt: 'a', output: z.object({ ok: z.boolean() }) }),",
  "      ctx.agent({ role: 'b', prompt: 'b', output: z.object({ ok: z.boolean() }) }),",
  "    ]);",
  "    return { value };",
  "  },",
  "});",
  "",
].join("\n");

function replaceOnce(source: string, search: string, replacement: string, label: string): string {
  if (!source.includes(search)) throw new Error(`mutation fixture ${label} could not find its anchor`);
  return source.replace(search, replacement);
}

export const MUTATED_SOURCES = {
  kind: replaceOnce(
    REVIEW_WORKFLOW_SOURCE,
    [
      "    const decision = await ctx.gate({",
      "      question: 'Accept the reported risks?', choices: ['accept', 'reject'],",
      "    });",
    ].join("\n"),
    [
      "    const decision = await ctx.agent({",
      "      role: 'reviewer', prompt: 'Accept the reported risks?',",
      "      output: z.object({ choice: z.string() }),",
      "    });",
    ].join("\n"),
    "kind",
  ),
  schema: replaceOnce(REVIEW_WORKFLOW_SOURCE, "areas: z.array(z.string()).max(12)", "areas: z.array(z.string()).max(10)", "schema"),
  argument: replaceOnce(REVIEW_WORKFLOW_SOURCE, "role: 'planner', prompt: goal,", "role: 'planner', prompt: goal + '!',", "argument"),
  branchCount: replaceOnce(REVIEW_WORKFLOW_SOURCE, "await ctx.parallel(plan.areas, async area =>", "await ctx.parallel(plan.areas.slice(0, 2), async area =>", "branch-count"),
  returnPoint: replaceOnce(
    REVIEW_WORKFLOW_SOURCE,
    [
      "    const blockers = reviews.filter(r => r.blocked);",
      "    if (!blockers.length) return { result: 'clear', reviews };",
    ].join("\n"),
    [
      "    if (plan.areas.length >= 0) {",
      "      return { result: 'clear', reviews: [] };",
      "    }",
      "    const blockers = reviews.filter(r => r.blocked);",
      "    if (!blockers.length) return { result: 'clear', reviews };",
    ].join("\n"),
    "return-point",
  ),
  branchHistory: replaceOnce(
    REVIEW_WORKFLOW_SOURCE,
    [
      "    const reviews = await ctx.parallel(plan.areas, async area => {",
      "      return ctx.agent({",
    ].join("\n"),
    [
      "    const reviews = await ctx.parallel(plan.areas, async area => {",
      "      if (area === 'session') return { blocked: false, summary: 'skipped' };",
      "      return ctx.agent({",
    ].join("\n"),
    "branch-history",
  ),
};

export const PARALLEL_FAILURE_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "",
  "export default workflow({",
  "  input: z.object({ items: z.array(z.string()) }),",
  "  async run(ctx, { items }) {",
  "    const results = await ctx.parallel(items, async item => {",
  "      return ctx.agent({",
  "        role: 'worker', prompt: `Work ${item}`,",
  "        output: z.object({ ok: z.boolean() }),",
  "      });",
  "    }, { concurrency: 2 });",
  "    return { results };",
  "  },",
  "});",
  "",
].join("\n");

export const FRONTIER_ORIGINAL_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "",
  "export default workflow({",
  "  input: z.object({ items: z.array(z.string()) }),",
  "  async run(ctx, { items }) {",
  "    const results = await ctx.parallel(items, async item => {",
  "      return ctx.agent({",
  "        role: 'reviewer', prompt: `Review ${item}`,",
  "        output: z.object({ blocked: z.boolean() }),",
  "      });",
  "    }, { concurrency: 2 });",
  "    return { results };",
  "  },",
  "});",
  "",
].join("\n");

export const FRONTIER_MISMATCH_SOURCE = [
  "import { workflow, z } from '@thaodangspace/argos-sdk';",
  "",
  "export default workflow({",
  "  input: z.object({ items: z.array(z.string()) }),",
  "  async run(ctx, { items }) {",
  "    const results = await ctx.parallel(items, async item => {",
  "      if (item === 'a') {",
  "        await ctx.agent({ role: 'reviewer', prompt: `Review ${item}`, output: z.object({ blocked: z.boolean() }) });",
  "        await ctx.agent({ role: 'reviewer', prompt: 'new work', output: z.object({ ok: z.boolean() }) });",
  "        return { blocked: false };",
  "      }",
  "      return ctx.agent({ role: 'reviewer', prompt: `Changed ${item}`, output: z.object({ blocked: z.boolean() }) });",
  "    }, { concurrency: 2 });",
  "    return { results };",
  "  },",
  "});",
  "",
].join("\n");

// ------------------------------------------------------------------ script builders

export function opKey(runId: string, branchPath: string, ordinal: number): string {
  return `${runId}:${branchPath}:${ordinal}`;
}

type Outcome = { kind: "success"; result: JsonValue } | { kind: "failure"; failure: { code: string; message: string } };

function success(result: JsonValue): Outcome {
  return { kind: "success", result };
}

function failure(code: string, message: string): Outcome {
  return { kind: "failure", failure: { code, message } };
}

export function reviewScript(runId: string, variant: "blocked" | "clear" | "empty" = "blocked", reverse = false): ReplayScript {
  const areas = variant === "empty" ? [] : ["auth", "session", "error handling"];
  const outcomes: Record<string, Outcome[]> = {
    [opKey(runId, "", 0)]: [success({ areas })],
  };
  if (variant === "blocked") {
    outcomes[opKey(runId, "1.0", 0)] = [success({ blocked: false, summary: "auth checks look sound" })];
    outcomes[opKey(runId, "1.1", 0)] = [success({ blocked: true, summary: "session fixation risk" })];
    outcomes[opKey(runId, "1.2", 0)] = [success({ blocked: false, summary: "errors are surfaced" })];
    outcomes[opKey(runId, "", 2)] = [success("accept")];
  } else if (variant === "clear") {
    outcomes[opKey(runId, "1.0", 0)] = [success({ blocked: false, summary: "auth checks look sound" })];
    outcomes[opKey(runId, "1.1", 0)] = [success({ blocked: false, summary: "sessions rotate" })];
    outcomes[opKey(runId, "1.2", 0)] = [success({ blocked: false, summary: "errors are surfaced" })];
  }
  const branchOrder = [opKey(runId, "1.0", 0), opKey(runId, "1.1", 0), opKey(runId, "1.2", 0)];
  return {
    outcomes,
    ...(variant === "empty"
      ? {}
      : { settlementOrder: reverse ? [...branchOrder].reverse() : branchOrder }),
    policy: { allowedRoles: ["planner", "reviewer"] },
    maxAttempts: 2,
  };
}

export function nestedScript(runId: string): ReplayScript {
  const outcomes: Record<string, Outcome[]> = {
    [opKey(runId, "", 0)]: [success({ areas: ["auth", "session"] })],
    [opKey(runId, "1.0/0.0", 0)]: [success({ ok: true })],
    [opKey(runId, "1.0/0.1", 0)]: [success({ ok: false })],
    [opKey(runId, "1.1/0.0", 0)]: [success({ ok: true })],
    [opKey(runId, "1.1/0.1", 0)]: [success({ ok: true })],
  };
  return {
    outcomes,
    settlementOrder: [
      opKey(runId, "1.0/0.0", 0),
      opKey(runId, "1.0/0.1", 0),
      opKey(runId, "1.1/0.0", 0),
      opKey(runId, "1.1/0.1", 0),
    ],
    policy: { allowedRoles: ["planner", "checker"] },
    maxAttempts: 2,
  };
}

export function caughtFailureScript(runId: string): ReplayScript {
  return {
    outcomes: {
      [opKey(runId, "", 0)]: [failure("step_failed", "boom")],
      [opKey(runId, "", 1)]: [success({ value: 7 })],
    },
    policy: { allowedRoles: ["risky", "recover"] },
    maxAttempts: 2,
  };
}

export function retryScript(runId: string): ReplayScript {
  return {
    outcomes: {
      [opKey(runId, "", 0)]: [failure("step_failed", "first attempt failed"), success({ value: 9 })],
    },
    policy: { allowedRoles: ["flaky"] },
    maxAttempts: 2,
  };
}

export function floatingScript(runId: string): ReplayScript {
  return {
    outcomes: {
      [opKey(runId, "", 0)]: [success({ ok: true })],
    },
    policy: { allowedRoles: ["planner"] },
    maxAttempts: 2,
  };
}

export function policyScript(runId: string): ReplayScript {
  return {
    outcomes: {
      [opKey(runId, "", 0)]: [success({ ok: true })],
    },
    policy: { allowedRoles: ["planner", "reviewer"] },
    maxAttempts: 2,
  };
}

export function parallelFailureScript(runId: string, reverse = false): ReplayScript {
  const order = [opKey(runId, "0.0", 0), opKey(runId, "0.1", 0)];
  return {
    outcomes: {
      [opKey(runId, "0.0", 0)]: [success({ ok: true })],
      [opKey(runId, "0.1", 0)]: [failure("step_failed", "worker failed")],
    },
    settlementOrder: reverse ? [...order].reverse() : order,
    policy: { allowedRoles: ["worker"] },
    maxAttempts: 2,
  };
}

export function frontierOriginalScript(runId: string): ReplayScript {
  return {
    outcomes: {
      [opKey(runId, "0.0", 0)]: [success({ blocked: false })],
      [opKey(runId, "0.1", 0)]: [success({ blocked: true })],
    },
    settlementOrder: [opKey(runId, "0.0", 0), opKey(runId, "0.1", 0)],
    policy: { allowedRoles: ["reviewer"] },
    maxAttempts: 2,
  };
}

// ------------------------------------------------------------------ source policy validator

export interface SourceValidationResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
}

interface Token {
  readonly kind: "id" | "str" | "num" | "punct" | "tmpl";
  readonly value: string;
  readonly start: number;
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const identStart = /[A-Za-z_$]/u;
  const identPart = /[A-Za-z0-9_$]/u;
  while (i < source.length) {
    const ch = source[i] as string;
    if (/\s/u.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      const start = i;
      const quote = ch;
      i += 1;
      let value = "";
      while (i < source.length) {
        const current = source[i] as string;
        if (current === "\\") {
          const next = source[i + 1];
          if (next !== undefined) value += next;
          i += 2;
          continue;
        }
        if (current === quote) {
          i += 1;
          break;
        }
        value += current;
        i += 1;
      }
      tokens.push({ kind: "str", value, start });
      continue;
    }
    if (ch === "`") {
      const start = i;
      i += 1;
      let value = "";
      let depth = 0;
      while (i < source.length) {
        const current = source[i] as string;
        if (current === "\\") {
          i += 2;
          continue;
        }
        if (current === "`" && depth === 0) {
          i += 1;
          break;
        }
        if (current === "$" && source[i + 1] === "{") {
          depth += 1;
          value += "${";
          i += 2;
          continue;
        }
        if (depth > 0) {
          if (current === "{") depth += 1;
          else if (current === "}") depth -= 1;
          value += current;
          i += 1;
          continue;
        }
        value += current;
        i += 1;
      }
      tokens.push({ kind: "tmpl", value, start });
      continue;
    }
    if (identStart.test(ch)) {
      const start = i;
      let end = i + 1;
      while (end < source.length && identPart.test(source[end] as string)) end += 1;
      tokens.push({ kind: "id", value: source.slice(i, end), start });
      i = end;
      continue;
    }
    if (/[0-9]/u.test(ch)) {
      const start = i;
      let end = i + 1;
      while (end < source.length && /[0-9.]/u.test(source[end] as string)) end += 1;
      tokens.push({ kind: "num", value: source.slice(i, end), start });
      i = end;
      continue;
    }
    const operators = ["===", "!==", "=>", "+=", "-=", "*=", "/=", "++", "--", "==", "!=", "&&", "||", "??"];
    const operator = operators.find((candidate) => source.startsWith(candidate, i));
    if (operator !== undefined) {
      tokens.push({ kind: "punct", value: operator, start: i });
      i += operator.length;
      continue;
    }
    tokens.push({ kind: "punct", value: ch, start: i });
    i += 1;
  }
  return tokens;
}

function tokenIs(token: Token | undefined, value: string): boolean {
  return token !== undefined && (token.kind === "punct" || token.kind === "id") && token.value === value;
}

function matchingClose(tokens: readonly Token[], openIndex: number, open: string, close: string): number {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    const token = tokens[i] as Token;
    if (token.kind === "punct" && token.value === open) depth += 1;
    else if (token.kind === "punct" && token.value === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function validateCallbacks(source: string): SourceValidationResult {
  const tokens = tokenize(source);
  // Direct async APIs and native races.
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] as Token;
    if (token.kind !== "id") continue;
    const previous = tokens[i - 1];
    const next = tokens[i + 1];
    if (token.value === "Promise") {
      if (tokenIs(next, ".") && tokenIs(tokens[i + 2], "race")) {
        return { ok: false, code: "native_race", message: "Promise.race is not allowed; use ctx.parallel" };
      }
      if (tokenIs(next, ".") && tokenIs(tokens[i + 2], "any")) {
        return { ok: false, code: "native_race", message: "Promise.any is not allowed; use ctx.parallel" };
      }
      return { ok: false, code: "direct_async_api", message: "direct Promise APIs are not allowed" };
    }
    if (
      token.value === "Date" ||
      token.value === "performance" ||
      token.value === "setTimeout" ||
      token.value === "setInterval" ||
      token.value === "setImmediate" ||
      token.value === "queueMicrotask" ||
      token.value === "fetch" ||
      token.value === "WebSocket" ||
      token.value === "XMLHttpRequest" ||
      token.value === "process" ||
      token.value === "require" ||
      token.value === "Buffer" ||
      token.value === "crypto"
    ) {
      return { ok: false, code: "direct_async_api", message: `${token.value} is not available to a workflow` };
    }
    if (token.value === "Math" && tokenIs(next, ".") && tokenIs(tokens[i + 2], "random")) {
      return { ok: false, code: "direct_async_api", message: "Math.random is not available to a workflow" };
    }
    if (token.value === "import" && tokenIs(next, "(")) {
      return { ok: false, code: "direct_async_api", message: "dynamic import is not allowed" };
    }
    if (token.value === "globalThis" || token.value === "process") {
      return { ok: false, code: "direct_async_api", message: `${token.value} is not available to a workflow` };
    }
    if (token.value === "globalThis" && previous !== undefined) {
      return { ok: false, code: "direct_async_api", message: "globalThis is not available to a workflow" };
    }
  }

  // Input parameter names accepted by `run(ctx, input)`.
  const allowedCapture = new Set<string>(["ctx"]);
  let runParams: readonly Token[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (!tokenIs(tokens[i], "run") || !tokenIs(tokens[i + 1], "(")) continue;
    const close = matchingClose(tokens, i + 1, "(", ")");
    if (close < 0) continue;
    const inner = tokens.slice(i + 2, close);
    let contextSeen = false;
    for (let j = 0; j < inner.length; j += 1) {
      const token = inner[j] as Token;
      if (tokenIs(token, ",")) continue;
      if (!contextSeen) {
        if (token.kind === "id") {
          contextSeen = true;
          allowedCapture.add(token.value);
        }
        continue;
      }
      if (tokenIs(token, "{") || tokenIs(token, "[")) {
        const closeInner = matchingClose(inner, j, token.value, token.value === "{" ? "}" : "]");
        if (closeInner > j) {
          for (let k = j + 1; k < closeInner; k += 1) {
            const field = inner[k] as Token;
            if (field.kind === "id") {
              const before = inner[k - 1];
              const after = inner[k + 1];
              if (tokenIs(before, ":") || tokenIs(after, ":")) continue;
              allowedCapture.add(field.value);
            }
          }
        }
        break;
      }
      if (token.kind === "id") {
        allowedCapture.add(token.value);
        break;
      }
    }
    runParams = inner;
    break;
  }
  void runParams;

  // Outer declarations: const/let/var names and positions plus simple function declarations.
  const declarations: Array<{ readonly name: string; readonly kind: "const" | "let" | "var" | "function"; readonly index: number }> = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] as Token;
    if (token.kind === "id" && (token.value === "const" || token.value === "let" || token.value === "var")) {
      const nameToken = tokens[i + 1];
      if (nameToken !== undefined && nameToken.kind === "id") {
        declarations.push({ name: nameToken.value, kind: token.value as "const" | "let" | "var", index: i });
      }
    }
    if (token.kind === "id" && token.value === "function") {
      const nameToken = tokens[i + 1];
      if (nameToken !== undefined && nameToken.kind === "id") {
        declarations.push({ name: nameToken.value, kind: "function", index: i });
      }
    }
  }

  interface CallbackRange {
    readonly start: number;
    readonly end: number;
    readonly params: ReadonlySet<string>;
  }
  const callbacks: CallbackRange[] = [];

  function findCallbacks(startIdx: number, endIdx: number): void {
    for (let i = startIdx; i < endIdx; i += 1) {
      if (!(tokenIs(tokens[i], "ctx") && tokenIs(tokens[i + 1], ".") && tokenIs(tokens[i + 2], "parallel") && tokenIs(tokens[i + 3], "("))) continue;
      const close = matchingClose(tokens, i + 3, "(", ")");
      if (close < 0 || close > endIdx) continue;
      let arrow = -1;
      let depth = 0;
      for (let j = i + 4; j < close; j += 1) {
        const token = tokens[j] as Token;
        if (token.kind === "punct" && (token.value === "(" || token.value === "[" || token.value === "{")) depth += 1;
        else if (token.kind === "punct" && (token.value === ")" || token.value === "]" || token.value === "}")) depth -= 1;
        else if (tokenIs(token, "=>") && depth === 0) {
          arrow = j;
          break;
        }
      }
      if (arrow < 0) continue;
      const params = new Set<string>();
      for (let j = i + 4; j < arrow; j += 1) {
        const token = tokens[j] as Token;
        if (token.kind === "id" && token.value !== "async" && !tokenIs(tokens[j - 1], ":") && !tokenIs(tokens[j + 1], ":")) {
          params.add(token.value);
        }
      }
      let bodyStart = arrow + 1;
      let bodyEnd = arrow + 1;
      if (tokenIs(tokens[arrow + 1], "{")) {
        const closeBody = matchingClose(tokens, arrow + 1, "{", "}");
        if (closeBody < 0) continue;
        bodyStart = arrow + 2;
        bodyEnd = closeBody;
      } else {
        bodyEnd = bodyStart;
        while (bodyEnd < close && !tokenIs(tokens[bodyEnd], ",") && !tokenIs(tokens[bodyEnd], ")")) bodyEnd += 1;
      }
      callbacks.push({ start: bodyStart, end: bodyEnd, params });
    }
  }
  findCallbacks(0, tokens.length);
  findCallbacks(0, tokens.length);
  // Nested callbacks were already covered by the full token scan above; collect their ranges too.

  for (const callback of callbacks) {
    for (let i = callback.start; i < callback.end; i += 1) {
      const token = tokens[i] as Token;
      if (token.kind !== "id") continue;
      if (callback.params.has(token.value)) continue;
      if (allowedCapture.has(token.value)) continue;
      if (tokenIs(tokens[i - 1], ".")) continue;
      const declaration = declarations.find(
        (entry) => entry.name === token.value && (entry.index < callback.start || entry.index >= callback.end),
      );
      if (declaration === undefined) continue;
      const next = tokens[i + 1];
      const afterDot = tokenIs(next, ".") ? tokens[i + 2] : undefined;
      const assignment =
        tokenIs(next, "=") ||
        tokenIs(next, "+=") ||
        tokenIs(next, "-=") ||
        tokenIs(next, "*=") ||
        tokenIs(next, "/=") ||
        tokenIs(next, "++") ||
        tokenIs(next, "--") ||
        (tokenIs(next, ".") && (tokenIs(tokens[i + 3], "=") || tokenIs(afterDot, "="))) ||
        (tokenIs(next, ".") && tokenIs(afterDot, "push")) ||
        (tokenIs(next, ".") && tokenIs(afterDot, "pop")) ||
        (tokenIs(next, ".") && tokenIs(afterDot, "splice")) ||
        (tokenIs(next, ".") && tokenIs(afterDot, "set")) ||
        (tokenIs(next, ".") && tokenIs(afterDot, "add")) ||
        (tokenIs(next, ".") && tokenIs(afterDot, "assign")) ||
        (tokenIs(next, "[") && (() => {
          const closeBracket = matchingClose(tokens, i + 1, "[", "]");
          return closeBracket > i && tokenIs(tokens[closeBracket + 1], "=");
        })());
      if (assignment || declaration.kind === "let" || declaration.kind === "var") {
        return {
          ok: false,
          code: "shared_mutation",
          message: `parallel branch captures mutable binding ${token.value}`,
        };
      }
      return {
        ok: false,
        code: "unsupported_closure",
        message: `parallel branch captures unsupported closure ${token.value}`,
      };
    }
  }
  return { ok: true };
}

export function validateReplaySource(source: string): SourceValidationResult {
  return validateCallbacks(source);
}
