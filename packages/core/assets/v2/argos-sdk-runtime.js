(function createArgosSdkRuntime() {
  "use strict";

  function fail(code) {
    throw new Error(code);
  }

  function isPlainRecord(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    var prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  }

  function ownKeys(value) {
    if (Object.getOwnPropertySymbols(value).length > 0) fail("unsupported_schema_feature");
    return Object.getOwnPropertyNames(value).sort();
  }

  function ownData(value, key) {
    var descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) fail("unsupported_schema_feature");
    return descriptor.value;
  }

  function assertExactKeys(record, expected) {
    var keys = ownKeys(record);
    var wanted = expected.slice().sort();
    if (keys.length === wanted.length && keys.every(function (key, index) { return key === wanted[index]; })) return;
    for (var i = 0; i < keys.length; i += 1) {
      if (wanted.indexOf(keys[i]) === -1) fail("unsupported_schema_feature");
    }
    fail("invalid_schema");
  }

  function normalizeArrayMax(value) {
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      !Number.isSafeInteger(value) ||
      value < 0
    ) {
      fail("invalid_schema_max");
    }
    return value;
  }

  function freezeDescriptor(descriptor) {
    if (descriptor.kind === "array") {
      return Object.freeze({ kind: "array", item: descriptor.item, max: descriptor.max });
    }
    if (descriptor.kind === "object") {
      var shape = Object.create(null);
      var keys = Object.keys(descriptor.shape).sort();
      for (var i = 0; i < keys.length; i += 1) {
        var key = keys[i];
        var child = descriptor.shape[key];
        if (child === undefined) fail("invalid_schema");
        Object.defineProperty(shape, key, {
          value: child,
          enumerable: true,
          writable: false,
          configurable: false,
        });
      }
      return Object.freeze({ kind: "object", shape: Object.freeze(shape) });
    }
    return Object.freeze({ kind: descriptor.kind });
  }

  function validateSchemaDescriptor(value) {
    var active = new WeakSet();
    function walk(node) {
      if (!isPlainRecord(node)) fail("invalid_schema");
      if (active.has(node)) fail("invalid_schema");
      active.add(node);
      try {
        var kind = ownData(node, "kind");
        if (kind === "string" || kind === "number" || kind === "boolean") {
          assertExactKeys(node, ["kind"]);
          return freezeDescriptor({ kind: kind });
        }
        if (kind === "array") {
          assertExactKeys(node, ["kind", "item", "max"]);
          var rawMax = ownData(node, "max");
          var max = rawMax === null ? null : normalizeArrayMax(rawMax);
          var item = walk(ownData(node, "item"));
          return freezeDescriptor({ kind: "array", item: item, max: max });
        }
        if (kind === "object") {
          assertExactKeys(node, ["kind", "shape"]);
          var shapeValue = ownData(node, "shape");
          if (!isPlainRecord(shapeValue)) fail("invalid_schema");
          if (active.has(shapeValue)) fail("invalid_schema");
          active.add(shapeValue);
          try {
            var shape = Object.create(null);
            var keys = ownKeys(shapeValue);
            for (var i = 0; i < keys.length; i += 1) {
              var key = keys[i];
              if (key.length === 0 || key.indexOf("\0") !== -1) fail("invalid_schema");
              var child = walk(ownData(shapeValue, key));
              Object.defineProperty(shape, key, {
                value: child,
                enumerable: true,
                writable: false,
                configurable: false,
              });
            }
            return freezeDescriptor({ kind: "object", shape: shape });
          } finally {
            active.delete(shapeValue);
          }
        }
        return fail("unsupported_schema_feature");
      } finally {
        active.delete(node);
      }
    }
    return walk(value);
  }

  function schemaDescriptorOf(schema) {
    if (!isPlainRecord(schema)) fail("invalid_schema");
    var descriptor = ownData(schema, "descriptor");
    return validateSchemaDescriptor(descriptor);
  }

  function createSchema(descriptor) {
    return Object.freeze({ descriptor: descriptor });
  }

  function arraySchema(item, max) {
    var itemDescriptor = schemaDescriptorOf(item);
    var descriptor = freezeDescriptor({ kind: "array", item: itemDescriptor, max: max });
    var schema = {
      descriptor: descriptor,
      max: function (next) {
        var extra = Array.prototype.slice.call(arguments, 1);
        if (extra.length > 0) fail("unsupported_schema_feature");
        return arraySchema(item, normalizeArrayMax(next));
      },
    };
    return Object.freeze(schema);
  }

  var z = Object.freeze({
    string: function () {
      if (arguments.length > 0) fail("unsupported_schema_feature");
      return createSchema({ kind: "string" });
    },
    number: function () {
      if (arguments.length > 0) fail("unsupported_schema_feature");
      return createSchema({ kind: "number" });
    },
    boolean: function () {
      if (arguments.length > 0) fail("unsupported_schema_feature");
      return createSchema({ kind: "boolean" });
    },
    array: function (item) {
      if (arguments.length > 1) fail("unsupported_schema_feature");
      return arraySchema(item, null);
    },
    object: function (shape) {
      if (arguments.length > 1) fail("unsupported_schema_feature");
      if (!isPlainRecord(shape)) fail("invalid_schema");
      var shapeDescriptors = Object.create(null);
      var keys = ownKeys(shape);
      for (var i = 0; i < keys.length; i += 1) {
        var key = keys[i];
        if (key.length === 0 || key.indexOf("\0") !== -1) fail("invalid_schema");
        var child = schemaDescriptorOf(ownData(shape, key));
        Object.defineProperty(shapeDescriptors, key, {
          value: child,
          enumerable: true,
          writable: false,
          configurable: false,
        });
      }
      return createSchema(freezeDescriptor({ kind: "object", shape: shapeDescriptors }));
    },
  });

  function workflow(definition) {
    if (!isPlainRecord(definition)) fail("invalid_workflow_definition");
    if (Object.getOwnPropertySymbols(definition).length > 0) fail("unsupported_workflow_feature");
    var keys = Object.getOwnPropertyNames(definition).sort();
    if (keys.length !== 2 || keys[0] !== "input" || keys[1] !== "run") {
      for (var i = 0; i < keys.length; i += 1) {
        if (keys[i] !== "input" && keys[i] !== "run") fail("unsupported_workflow_feature");
      }
      fail("invalid_workflow_definition");
    }
    var input = ownData(definition, "input");
    var run = ownData(definition, "run");
    if (typeof run !== "function") fail("invalid_workflow_definition");
    schemaDescriptorOf(input);
    return Object.freeze({ input: input, run: run });
  }

  function WorkflowOperationError(failure) {
    var code = failure.code.length > 0 ? failure.code : "operation_failed";
    var message = failure.message.slice(0, 500);
    this.name = "WorkflowOperationError";
    this.code = code;
    this.message = message;
    this.failure = Object.freeze({ code: code, message: message });
    if (Error.captureStackTrace) Error.captureStackTrace(this, WorkflowOperationError);
  }
  WorkflowOperationError.prototype = Object.create(Error.prototype);
  WorkflowOperationError.prototype.constructor = WorkflowOperationError;

  function WorkflowAggregateError(errors) {
    if (errors.length === 0) fail("invalid_aggregate_errors");
    for (var i = 0; i < errors.length; i += 1) {
      if (!(errors[i] instanceof WorkflowOperationError)) fail("invalid_aggregate_errors");
    }
    var ordered = Object.freeze(errors.slice());
    var summary = ordered.map(function (error) { return error.code + ": " + error.message; }).join("; ");
    WorkflowOperationError.call(this, { code: "parallel_failed", message: summary });
    this.name = "WorkflowAggregateError";
    this.errors = ordered;
    this.failures = Object.freeze(ordered.map(function (error) { return error.failure; }));
    this.__argosOperationFailure = true;
  }
  WorkflowAggregateError.prototype = Object.create(WorkflowOperationError.prototype);
  WorkflowAggregateError.prototype.constructor = WorkflowAggregateError;

  function createReplayRuntime(config) {
    var runId = String(config && config.runId !== undefined ? config.runId : "");
    var historyList = config && Array.isArray(config.history) ? config.history : [];
    var history = Object.create(null);
    for (var h = 0; h < historyList.length; h += 1) {
      var historicalEntry = historyList[h];
      if (historicalEntry && typeof historicalEntry.key === "string") {
        history[historicalEntry.key] = historicalEntry;
      }
    }
    var configuredLimits = config && isPlainRecord(config.limits) ? config.limits : {};
    var maxFanout =
      typeof configuredLimits.maxFanout === "number" && configuredLimits.maxFanout >= 1
        ? Math.floor(configuredLimits.maxFanout)
        : 12;
    var maxWorkers =
      typeof configuredLimits.maxConcurrentWorkersPerRun === "number" &&
      configuredLimits.maxConcurrentWorkersPerRun >= 1
        ? Math.floor(configuredLimits.maxConcurrentWorkersPerRun)
        : 3;
    var agentOptionsCwd = !(config && config.agentOptionsCwd === false);
    var agentOptionsTimeoutMs = !(config && config.agentOptionsTimeoutMs === false);
    var gateOptionsWithComment = !(config && config.gateOptionsWithComment === false);
    var agentSessions = !(config && config.agentSessions === false);
    var consumedOrder = [];
    var consumedTrace = [];
    var consumedSet = Object.create(null);
    var newCommands = [];
    var newCommandKeys = Object.create(null);
    var pendingKeys = [];
    var pendingSet = Object.create(null);
    var outstanding = [];
    var fatal = null;
    var finalized = false;
    var userSettled = false;
    var checkScheduled = false;
    var checkRetries = 0;
    var rootBranch = null;
    var branchStorage =
      config && config.branchContext && typeof config.branchContext === "object"
        ? config.branchContext
        : null;
    var fallbackBranch = null;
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
      var text = JSON.stringify(value);
      if (typeof text !== "string") throw new Error("non_json_value");
      return JSON.parse(text);
    }

    function deepFreeze(value) {
      if (value === null || typeof value !== "object") return value;
      if (Object.isFrozen(value)) return value;
      Object.freeze(value);
      if (Array.isArray(value)) {
        for (var index = 0; index < value.length; index += 1) deepFreeze(value[index]);
        return value;
      }
      var keys = Object.keys(value);
      for (var keyIndex = 0; keyIndex < keys.length; keyIndex += 1) {
        deepFreeze(value[keys[keyIndex]]);
      }
      return value;
    }

    function branchNow() {
      if (branchStorage !== null && typeof branchStorage.get === "function") {
        var stored = branchStorage.get();
        return stored === undefined ? null : stored;
      }
      return fallbackBranch;
    }

    function withBranchContext(branch, fn) {
      if (branchStorage !== null && typeof branchStorage.run === "function") {
        return branchStorage.run(branch, fn);
      }
      var previous = fallbackBranch;
      fallbackBranch = branch;
      try {
        return fn();
      } finally {
        fallbackBranch = previous;
      }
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
      if (branch === null || branch === undefined || branch.blocked) return;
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
      globalThis.__argosReplayOutcome = JSON.stringify({ ok: true, outcome: outcome });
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

    function recordConsumed(key, trace) {
      if (consumedSet[key] === true) {
        setFatal("nondeterministic_workflow", "duplicate_operation", "operation consumed twice: " + key);
        return;
      }
      consumedSet[key] = true;
      consumedOrder.push(key);
      consumedTrace.push(trace);
    }

    function addCommand(command, commandKey) {
      if (newCommandKeys[commandKey] === true) return;
      newCommandKeys[commandKey] = true;
      newCommands.push(command);
    }

    function unconsumedHistoryKey() {
      for (var i = 0; i < historyList.length; i += 1) {
        if (consumedSet[historyList[i].key] !== true) return historyList[i].key;
      }
      return null;
    }

    function historyConsumptionError() {
      if (consumedOrder.length !== historyList.length) {
        var missing = unconsumedHistoryKey();
        if (missing !== null) return "workflow left historical operation unconsumed: " + missing;
        return "historical operations were consumed more than once";
      }
      return null;
    }

    function addPending(key) {
      if (pendingSet[key] === true) return;
      pendingSet[key] = true;
      pendingKeys.push(key);
    }

    function operationError(failure) {
      var safeFailure = {
        code: String(failure && failure.code ? failure.code : "operation_failed"),
        message: String(failure && failure.message ? failure.message : "operation failed").slice(0, 500),
      };
      var error = new WorkflowOperationError(safeFailure);
      error.__argosOperationFailure = true;
      return error;
    }

    function neverCall(branch) {
      var record = { branch: branch, awaited: false };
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
      var record = { branch: branch, awaited: false };
      outstanding.push(record);
      var promise = Promise.resolve(value);
      return {
        then: function (onOk, onErr) {
          record.awaited = true;
          return promise.then(
            function (resolved) {
              return withBranchContext(branch, function () {
                return onOk ? onOk(resolved) : resolved;
              });
            },
            function (rejected) {
              return withBranchContext(branch, function () {
                return onErr ? onErr(rejected) : Promise.reject(rejected);
              });
            },
          );
        },
        catch: function (onErr) {
          record.awaited = true;
          return promise.then(undefined, function (rejected) {
            return withBranchContext(branch, function () {
              return onErr ? onErr(rejected) : Promise.reject(rejected);
            });
          });
        },
        finally: function (onFin) {
          record.awaited = true;
          return promise.finally(function () {
            return withBranchContext(branch, function () {
              return onFin ? onFin() : undefined;
            });
          });
        },
      };
    }

    function rejectedCall(error, branch) {
      var record = { branch: branch, awaited: false };
      outstanding.push(record);
      return {
        then: function (onOk, onErr) {
          record.awaited = true;
          return Promise.reject(error).then(
            function (resolved) {
              return withBranchContext(branch, function () {
                return onOk ? onOk(resolved) : resolved;
              });
            },
            function (rejected) {
              return withBranchContext(branch, function () {
                return onErr ? onErr(rejected) : Promise.reject(rejected);
              });
            },
          );
        },
        catch: function (onErr) {
          record.awaited = true;
          return Promise.reject(error).then(undefined, function (rejected) {
            return withBranchContext(branch, function () {
              return onErr ? onErr(rejected) : Promise.reject(rejected);
            });
          });
        },
        finally: function (onFin) {
          record.awaited = true;
          return Promise.reject(error).finally(function () {
            return withBranchContext(branch, function () {
              return onFin ? onFin() : undefined;
            });
          });
        },
      };
    }

    function trackParallelPromise(promise, branch) {
      var record = { branch: branch, awaited: false, settled: false };
      outstanding.push(record);
      return {
        then: function (onOk, onErr) {
          record.awaited = true;
          return promise.then(
            function (resolved) {
              record.settled = true;
              return withBranchContext(branch, function () {
                return onOk ? onOk(resolved) : resolved;
              });
            },
            function (rejected) {
              record.settled = true;
              return withBranchContext(branch, function () {
                return onErr ? onErr(rejected) : Promise.reject(rejected);
              });
            },
          );
        },
        catch: function (onErr) {
          record.awaited = true;
          return promise.then(undefined, function (rejected) {
            record.settled = true;
            return withBranchContext(branch, function () {
              return onErr ? onErr(rejected) : Promise.reject(rejected);
            });
          });
        },
        finally: function (onFin) {
          record.awaited = true;
          return promise.finally(function () {
            return withBranchContext(branch, function () {
              return onFin ? onFin() : undefined;
            });
          });
        },
      };
    }

    function parseCwdOption(options) {
      if (!Object.prototype.hasOwnProperty.call(options, "cwd")) return undefined;
      var descriptor = Object.getOwnPropertyDescriptor(options, "cwd");
      if (descriptor === undefined || !("value" in descriptor)) {
        throw new Error("cwd must be an own data property");
      }
      var cwd = descriptor.value;
      // Length is measured in UTF-16 code units to match contracts CALL_CWD_LIMIT.
      if (
        typeof cwd !== "string" ||
        cwd.length === 0 ||
        cwd.length > 1024 ||
        cwd.charAt(0) !== "/" ||
        cwd.indexOf("\0") !== -1
      ) {
        throw new Error("cwd must be a bounded absolute NUL-free path");
      }
      return cwd;
    }

    function parseTimeoutOption(options) {
      if (!Object.prototype.hasOwnProperty.call(options, "timeoutMs")) return undefined;
      var descriptor = Object.getOwnPropertyDescriptor(options, "timeoutMs");
      if (descriptor === undefined || !("value" in descriptor)) {
        throw new Error("timeoutMs must be an own data property");
      }
      var timeoutMs = descriptor.value;
      if (
        typeof timeoutMs !== "number" ||
        !Number.isFinite(timeoutMs) ||
        Math.floor(timeoutMs) !== timeoutMs ||
        !Number.isSafeInteger(timeoutMs) ||
        timeoutMs < 1
      ) {
        throw new Error("timeoutMs must be a positive safe integer in milliseconds");
      }
      return timeoutMs;
    }

    function parseAgentOptions(options, allowCwd, allowTimeoutMs) {
      if (!isPlainRecord(options)) throw new Error("options must be an object");
      var role = ownData(options, "role");
      var prompt = ownData(options, "prompt");
      if (typeof role !== "string" || role.length === 0) throw new Error("role must be a non-empty string");
      if (typeof prompt !== "string") throw new Error("prompt must be a string");
      var schema = schemaDescriptorOf(ownData(options, "output"));
      var args = { role: role, prompt: prompt };
      if (Object.prototype.hasOwnProperty.call(options, "write")) {
        var descriptor = Object.getOwnPropertyDescriptor(options, "write");
        if (descriptor === undefined || !("value" in descriptor)) {
          throw new Error("write must be an own data property");
        }
        var write = descriptor.value;
        if (write !== "read-only" && write !== "shared-checkout" && write !== "isolated-worktree") {
          throw new Error("write must be read-only, shared-checkout or isolated-worktree");
        }
        if (write !== "read-only") args.write = write;
      }
      if (allowCwd) {
        var cwd = parseCwdOption(options);
        if (cwd !== undefined) args.cwd = cwd;
      }
      if (allowTimeoutMs) {
        var timeoutMs = parseTimeoutOption(options);
        if (timeoutMs !== undefined) args.timeoutMs = timeoutMs;
      }
      return { args: args, schema: schema };
    }

    function parseSessionOptions(options, allowCwd, allowTimeoutMs) {
      if (!isPlainRecord(options)) throw new Error("session options must be an object");
      var keys = ownKeys(options);
      var expected = ["role"];
      if (keys.indexOf("write") !== -1) expected.push("write");
      if (allowCwd && keys.indexOf("cwd") !== -1) expected.push("cwd");
      if (allowTimeoutMs && keys.indexOf("timeoutMs") !== -1) expected.push("timeoutMs");
      expected.sort();
      if (keys.length !== expected.length || keys.some(function (key, index) { return key !== expected[index]; })) {
        throw new Error("session options must contain only role and optional write, cwd and timeoutMs");
      }
      var role = ownData(options, "role");
      if (typeof role !== "string" || role.length === 0) throw new Error("role must be a non-empty string");
      var args = { role: role };
      if (keys.indexOf("write") !== -1) {
        var writeDescriptor = Object.getOwnPropertyDescriptor(options, "write");
        if (writeDescriptor === undefined || !("value" in writeDescriptor)) {
          throw new Error("write must be an own data property");
        }
        var write = writeDescriptor.value;
        if (write !== "read-only" && write !== "shared-checkout" && write !== "isolated-worktree") {
          throw new Error("write must be read-only, shared-checkout or isolated-worktree");
        }
        if (write !== "read-only") args.write = write;
      }
      if (allowCwd) {
        var cwd = parseCwdOption(options);
        if (cwd !== undefined) args.cwd = cwd;
      }
      if (allowTimeoutMs) {
        var timeoutMs = parseTimeoutOption(options);
        if (timeoutMs !== undefined) args.timeoutMs = timeoutMs;
      }
      return args;
    }

    function parseSessionSendOptions(options, allowTimeoutMs) {
      if (!isPlainRecord(options)) throw new Error("send options must be an object");
      var keys = ownKeys(options);
      var expected = ["output", "prompt"];
      if (allowTimeoutMs && keys.indexOf("timeoutMs") !== -1) expected.push("timeoutMs");
      expected.sort();
      if (keys.length !== expected.length || keys.some(function (key, index) { return key !== expected[index]; })) {
        throw new Error("send options must contain only prompt, output and optional timeoutMs");
      }
      var prompt = ownData(options, "prompt");
      if (typeof prompt !== "string") throw new Error("prompt must be a string");
      var schema = schemaDescriptorOf(ownData(options, "output"));
      var timeoutMs;
      if (allowTimeoutMs) timeoutMs = parseTimeoutOption(options);
      return { prompt: prompt, schema: schema, timeoutMs: timeoutMs };
    }

    function session(options) {
      var branch = branchNow();
      var unavailable = function () {
        return Object.freeze({ send: function () { return neverCall(branch); } });
      };
      if (fatal !== null || finalized) return unavailable();
      if (branch === null) {
        setFatal("policy_violation", "no_branch", "session outside workflow");
        return unavailable();
      }
      if (!agentSessions) {
        setFatal(
          "policy_violation",
          "unsupported_operation",
          "operation kind is not supported in this phase: session",
        );
        return unavailable();
      }
      var base;
      try {
        base = parseSessionOptions(options, agentOptionsCwd, agentOptionsTimeoutMs);
      } catch (error) {
        setFatal("policy_violation", "invalid_arguments", error && error.message ? error.message : "invalid arguments");
        return unavailable();
      }
      var state = { branch: branch, resumeId: undefined, invalidated: false };
      var handle = {
        send: function (sendOptions) {
          if (fatal !== null || finalized) return neverCall(state.branch);
          if (branchNow() !== state.branch) {
            setFatal(
              "policy_violation",
              "session_branch",
              "session handle cannot be used across workflow branches",
            );
            return neverCall(state.branch);
          }
          if (state.invalidated) {
            setFatal(
              "policy_violation",
              "session_invalidated",
              "session handle cannot be reused after a failed send; create a new session handle",
            );
            return neverCall(state.branch);
          }
          var current = state.branch;
          var ordinal = current.ordinal;
          current.ordinal = ordinal + 1;
          var parsed;
          try {
            parsed = parseSessionSendOptions(sendOptions, agentOptionsTimeoutMs);
          } catch (error) {
            setFatal("policy_violation", "invalid_arguments", error && error.message ? error.message : "invalid arguments");
            return neverCall(current);
          }
          var args = { role: base.role, prompt: parsed.prompt };
          if (base.write !== undefined) args.write = base.write;
          if (base.cwd !== undefined) args.cwd = base.cwd;
          var timeoutMs = parsed.timeoutMs !== undefined ? parsed.timeoutMs : base.timeoutMs;
          if (timeoutMs !== undefined) args.timeoutMs = timeoutMs;
          args.session = true;
          if (state.resumeId !== undefined) args.resume = state.resumeId;
          var argCanonical;
          var schemaCanonical;
          try {
            argCanonical = canon(args);
            schemaCanonical = canon(parsed.schema);
          } catch (error) {
            setFatal("policy_violation", "invalid_arguments", "arguments or schema are not finite JSON");
            return neverCall(current);
          }
          var key = runId + ":" + current.branchPath + ":" + String(ordinal);
          var historical = history[key];
          if (historical !== undefined) {
            if (historical.kind !== "agent") {
              setFatal("nondeterministic_workflow", "kind", "operation " + key + " changed kind");
              return neverCall(current);
            }
            if (
              (historical.schemaCanonical === null || historical.schemaCanonical === undefined
                ? null
                : historical.schemaCanonical) !== schemaCanonical
            ) {
              setFatal("nondeterministic_workflow", "output_schema", "operation " + key + " changed output schema");
              return neverCall(current);
            }
            if (historical.argCanonical !== argCanonical) {
              setFatal("nondeterministic_workflow", "argument", "operation " + key + " changed arguments");
              return neverCall(current);
            }
            var traceArgs;
            var traceSchema;
            try {
              traceArgs = cloneJson(args);
              traceSchema = cloneJson(parsed.schema);
            } catch (error) {
              setFatal("policy_violation", "invalid_arguments", "arguments or schema are not finite JSON");
              return neverCall(current);
            }
            recordConsumed(key, {
              key: key,
              branchPath: current.branchPath,
              ordinal: ordinal,
              kind: "agent",
              args: traceArgs,
              schema: traceSchema,
            });
            if (fatal !== null) return neverCall(current);
            if (historical.status === "settled") {
              if (historical.sessionResumeId !== undefined && historical.sessionResumeId !== null) {
                if (
                  typeof historical.sessionResumeId !== "string" ||
                  historical.sessionResumeId.length === 0 ||
                  historical.sessionResumeId.length > 512 ||
                  historical.sessionResumeId.indexOf("\0") !== -1
                ) {
                  setFatal("policy_violation", "invalid_result", "stored session resume id is invalid");
                  return neverCall(current);
                }
                state.resumeId = historical.sessionResumeId;
              }
              var value;
              try {
                value = deepFreeze(cloneJson(historical.result));
              } catch (error) {
                setFatal("policy_violation", "non_json_result", "stored result is not finite JSON");
                return neverCall(current);
              }
              return resolvedCall(value, current);
            }
            if (historical.status === "failed") {
              state.resumeId = undefined;
              state.invalidated = true;
              return rejectedCall(operationError(historical.failure), current);
            }
            addPending(key);
            blockBranch(current);
            return neverCall(current);
          }
          addCommand(
            {
              kind: "agent",
              branchPath: current.branchPath,
              ordinal: ordinal,
              args: args,
              schema: parsed.schema,
            },
            key,
          );
          if (fatal !== null) return neverCall(current);
          blockBranch(current);
          return neverCall(current);
        },
      };
      return Object.freeze(handle);
    }

    function agent(options) {
      if (fatal !== null || finalized) return neverCall(branchNow());
      var branch = branchNow();
      if (branch === null) {
        setFatal("policy_violation", "no_branch", "operation outside workflow");
        return neverCall(null);
      }
      var ordinal = branch.ordinal;
      branch.ordinal = ordinal + 1;
      var parsed;
      try {
        parsed = parseAgentOptions(options, agentOptionsCwd, agentOptionsTimeoutMs);
      } catch (error) {
        setFatal("policy_violation", "invalid_arguments", error && error.message ? error.message : "invalid arguments");
        return neverCall(branch);
      }
      var argCanonical;
      var schemaCanonical;
      try {
        argCanonical = canon(parsed.args);
        schemaCanonical = canon(parsed.schema);
      } catch (error) {
        setFatal("policy_violation", "invalid_arguments", "arguments or schema are not finite JSON");
        return neverCall(branch);
      }
      var key = runId + ":" + branch.branchPath + ":" + String(ordinal);
      var historical = history[key];
      if (historical !== undefined) {
        if (historical.kind !== "agent") {
          setFatal("nondeterministic_workflow", "kind", "operation " + key + " changed kind");
          return neverCall(branch);
        }
        if (
          (historical.schemaCanonical === null || historical.schemaCanonical === undefined
            ? null
            : historical.schemaCanonical) !== schemaCanonical
        ) {
          setFatal("nondeterministic_workflow", "output_schema", "operation " + key + " changed output schema");
          return neverCall(branch);
        }
        if (historical.argCanonical !== argCanonical) {
          setFatal("nondeterministic_workflow", "argument", "operation " + key + " changed arguments");
          return neverCall(branch);
        }
        var traceArgs;
        var traceSchema;
        try {
          traceArgs = cloneJson(parsed.args);
          traceSchema = cloneJson(parsed.schema);
        } catch (error) {
          setFatal("policy_violation", "invalid_arguments", "arguments or schema are not finite JSON");
          return neverCall(branch);
        }
        recordConsumed(key, {
          key: key,
          branchPath: branch.branchPath,
          ordinal: ordinal,
          kind: "agent",
          args: traceArgs,
          schema: traceSchema,
        });
        if (fatal !== null) return neverCall(branch);
        if (historical.status === "settled") {
          var value;
          try {
            value = deepFreeze(cloneJson(historical.result));
          } catch (error) {
            setFatal("policy_violation", "non_json_result", "stored result is not finite JSON");
            return neverCall(branch);
          }
          return resolvedCall(value, branch);
        }
        if (historical.status === "failed") {
          return rejectedCall(operationError(historical.failure), branch);
        }
        addPending(key);
        blockBranch(branch);
        return neverCall(branch);
      }
      addCommand(
        {
          kind: "agent",
          branchPath: branch.branchPath,
          ordinal: ordinal,
          args: parsed.args,
          schema: parsed.schema,
        },
        key,
      );
      if (fatal !== null) return neverCall(branch);
      blockBranch(branch);
      return neverCall(branch);
    }

    function parseExecOptions(options, allowCwd, allowTimeoutMs) {
      if (!isPlainRecord(options)) throw new Error("exec options must be an object");
      var keys = ownKeys(options);
      var hasArgs = keys.indexOf("args") !== -1;
      var expected = ["command"];
      if (hasArgs) expected.push("args");
      if (allowCwd && keys.indexOf("cwd") !== -1) expected.push("cwd");
      if (allowTimeoutMs && keys.indexOf("timeoutMs") !== -1) expected.push("timeoutMs");
      expected.sort();
      if (keys.length !== expected.length || keys.some(function (key, index) { return key !== expected[index]; })) {
        if (allowCwd || allowTimeoutMs) {
          throw new Error("exec options must contain only command, optional args, optional cwd and optional timeoutMs");
        }
        throw new Error("exec options must contain only command and optional args");
      }
      var command = ownData(options, "command");
      if (typeof command !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(command)) {
        throw new Error("command must match ^[a-z][a-z0-9_-]{0,63}$");
      }
      var args = [];
      if (hasArgs) {
        var rawArgs = ownData(options, "args");
        if (!Array.isArray(rawArgs) || rawArgs.length > 64) {
          throw new Error("args must be an array of at most 64 strings");
        }
        for (var i = 0; i < rawArgs.length; i += 1) {
          var entry = rawArgs[i];
          if (typeof entry !== "string" || entry.length > 4096 || entry.indexOf("\0") !== -1) {
            throw new Error("each argument must be a bounded NUL-free string");
          }
          args.push(entry);
        }
      }
      var execArgs = { command: command, args: args };
      if (allowCwd) {
        var cwd = parseCwdOption(options);
        if (cwd !== undefined) execArgs.cwd = cwd;
      }
      if (allowTimeoutMs) {
        var timeoutMs = parseTimeoutOption(options);
        if (timeoutMs !== undefined) execArgs.timeoutMs = timeoutMs;
      }
      return { args: execArgs, schema: null };
    }

    function parseGateOptions(options, allowWithComment) {
      if (!isPlainRecord(options)) throw new Error("gate options must be an object");
      var keys = ownKeys(options);
      var hasWithComment = allowWithComment && keys.indexOf("withComment") !== -1;
      if (hasWithComment) {
        if (
          keys.length !== 3 ||
          keys[0] !== "choices" ||
          keys[1] !== "question" ||
          keys[2] !== "withComment"
        ) {
          throw new Error("gate options must contain only question, choices and optional withComment");
        }
      } else if (keys.length !== 2 || keys[0] !== "choices" || keys[1] !== "question") {
        if (allowWithComment) {
          throw new Error("gate options must contain only question, choices and optional withComment");
        }
        throw new Error("gate options must contain exactly question and choices");
      }
      var withComment = false;
      if (hasWithComment) {
        var rawWithComment = ownData(options, "withComment");
        if (typeof rawWithComment !== "boolean") {
          throw new Error("withComment must be a boolean");
        }
        withComment = rawWithComment;
      }
      var question = ownData(options, "question");
      var choices = ownData(options, "choices");
      if (
        typeof question !== "string" ||
        question.length === 0 ||
        question.length > 500 ||
        question.indexOf("\0") !== -1
      ) {
        throw new Error("question must be a bounded NUL-free string");
      }
      if (!Array.isArray(choices) || choices.length < 1 || choices.length > 16) {
        throw new Error("choices must contain between 1 and 16 options");
      }
      var normalized = [];
      for (var i = 0; i < choices.length; i += 1) {
        var choice = choices[i];
        if (
          typeof choice !== "string" ||
          choice.length === 0 ||
          choice.length > 64 ||
          choice.indexOf("\0") !== -1
        ) {
          throw new Error("choice must be a bounded NUL-free string");
        }
        if (normalized.indexOf(choice) !== -1) throw new Error("choices must be unique");
        normalized.push(choice);
      }
      var args = { question: question, choices: normalized };
      if (withComment) args.withComment = true;
      return { args: args, schema: null };
    }

    function storedGateResult(result, wantsComment, choices) {
      if (!wantsComment) {
        if (
          typeof result !== "string" ||
          result.length === 0 ||
          result.length > 64 ||
          result.indexOf("\0") !== -1 ||
          choices.indexOf(result) === -1
        ) {
          return undefined;
        }
        return result;
      }
      if (!isPlainRecord(result) || Object.getOwnPropertySymbols(result).length > 0) {
        return undefined;
      }
      var storedKeys = Object.getOwnPropertyNames(result).sort();
      if (storedKeys.length !== 2 || storedKeys[0] !== "choice" || storedKeys[1] !== "comment") {
        return undefined;
      }
      var choiceDescriptor = Object.getOwnPropertyDescriptor(result, "choice");
      var commentDescriptor = Object.getOwnPropertyDescriptor(result, "comment");
      if (
        choiceDescriptor === undefined ||
        !("value" in choiceDescriptor) ||
        commentDescriptor === undefined ||
        !("value" in commentDescriptor)
      ) {
        return undefined;
      }
      var storedChoice = choiceDescriptor.value;
      var storedComment = commentDescriptor.value;
      if (
        typeof storedChoice !== "string" ||
        storedChoice.length === 0 ||
        storedChoice.length > 64 ||
        storedChoice.indexOf("\0") !== -1 ||
        choices.indexOf(storedChoice) === -1
      ) {
        return undefined;
      }
      if (
        storedComment !== null &&
        (typeof storedComment !== "string" ||
          storedComment.length === 0 ||
          storedComment.length > 4000 ||
          storedComment.indexOf("\0") !== -1)
      ) {
        return undefined;
      }
      return { choice: storedChoice, comment: storedComment };
    }

    function parseSleepArguments(ms, argumentCount) {
      if (argumentCount !== 1) throw new Error("sleep takes exactly one millisecond argument");
      if (
        typeof ms !== "number" ||
        !Number.isFinite(ms) ||
        Math.floor(ms) !== ms ||
        ms < 0 ||
        ms > Number.MAX_SAFE_INTEGER
      ) {
        throw new Error("sleep duration must be a non-negative safe integer in milliseconds");
      }
      return { args: { ms: ms }, schema: null };
    }

    function branchPathFor(parentBranch, ordinal, index) {
      var extension = String(ordinal) + "." + String(index);
      return parentBranch.branchPath === "" ? extension : parentBranch.branchPath + "/" + extension;
    }

    function hasUnawaitedForBranch(branch) {
      for (var i = 0; i < outstanding.length; i += 1) {
        if (outstanding[i].branch === branch && outstanding[i].awaited !== true) return true;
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

    async function executeParallel(parentBranch, ordered, run, effective, ordinal) {
      if (fatal !== null || finalized) return await NEVER;
      var unconsumedEmpty = hasUnconsumedHistoryUnderParallel(parentBranch.branchPath, ordinal);
      if (ordered.length === 0) {
        if (unconsumedEmpty !== null) {
          setFatal(
            "nondeterministic_workflow",
            "branch_history",
            "unconsumed history at parallel boundary: " + unconsumedEmpty,
          );
          return await NEVER;
        }
        return [];
      }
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
          var itemClone;
          try {
            itemClone = deepFreeze(cloneJson(ordered[index]));
          } catch (error) {
            setFatal("policy_violation", "invalid_arguments", "parallel item is not finite JSON");
            return await NEVER;
          }
          var runResult;
          try {
            runResult = withBranchContext(branch, function () {
              return run(itemClone, index);
            });
          } catch (error) {
            runResult = Promise.reject(error);
          }
          var runPromise = Promise.resolve(runResult);
          var race = await Promise.race([
            runPromise.then(
              function (value) { return { kind: "value", value: value }; },
              function (error) { return { kind: "error", error: error }; },
            ),
            branch.blockedPromise.then(function () { return { kind: "blocked" }; }),
          ]);
          if (fatal !== null || finalized) return await NEVER;
          if (race.kind === "blocked") {
            blockedCount += 1;
            continue;
          }
          active -= 1;
          if (race.kind === "value") {
            if (hasUnawaitedForBranch(branch)) {
              setFatal(
                "policy_violation",
                "floating_promise",
                "unawaited operation in parallel branch " + branch.branchPath,
              );
              return await NEVER;
            }
            var clonedResult;
            try {
              clonedResult = cloneJson(race.value);
            } catch (error) {
              setFatal("policy_violation", "non_json_result", "branch result is not finite JSON");
              return await NEVER;
            }
            results[index] = clonedResult;
            var unconsumedBranch = hasUnconsumedHistoryUnder(branch.branchPath);
            if (unconsumedBranch !== null) {
              setFatal(
                "nondeterministic_workflow",
                "branch_history",
                "unconsumed history at branch boundary: " + unconsumedBranch,
              );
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
            setFatal(
              "nondeterministic_workflow",
              "branch_history",
              "unconsumed history at parallel boundary: " + unconsumedParallel,
            );
            return await NEVER;
          }
          var typedErrors = [];
          for (var errorIndex = 0; errorIndex < ordered.length; errorIndex += 1) {
            if (errors[errorIndex] === undefined) continue;
            var branchError = errors[errorIndex];
            if (branchError instanceof WorkflowOperationError || (branchError && branchError.__argosOperationFailure === true)) {
              typedErrors.push(branchError);
            } else {
              typedErrors.push(
                new WorkflowOperationError({
                  code: "workflow_error",
                  message: String(
                    branchError && branchError.message ? branchError.message : "parallel branch failed",
                  ).slice(0, 500),
                }),
              );
            }
          }
          if (typedErrors.length > 0) throw new WorkflowAggregateError(typedErrors);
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

    function exec(options) {
      if (fatal !== null || finalized) return neverCall(branchNow());
      var branch = branchNow();
      if (branch === null) {
        setFatal("policy_violation", "no_branch", "operation outside workflow");
        return neverCall(null);
      }
      var ordinal = branch.ordinal;
      branch.ordinal = ordinal + 1;
      var parsed;
      try {
        parsed = parseExecOptions(options, agentOptionsCwd, agentOptionsTimeoutMs);
      } catch (error) {
        setFatal("policy_violation", "invalid_arguments", error && error.message ? error.message : "invalid arguments");
        return neverCall(branch);
      }
      var argCanonical;
      try {
        argCanonical = canon(parsed.args);
      } catch (error) {
        setFatal("policy_violation", "invalid_arguments", "exec arguments are not finite JSON");
        return neverCall(branch);
      }
      var key = runId + ":" + branch.branchPath + ":" + String(ordinal);
      var historical = history[key];
      if (historical !== undefined) {
        if (historical.kind !== "exec") {
          setFatal("nondeterministic_workflow", "kind", "operation " + key + " changed kind");
          return neverCall(branch);
        }
        if (
          (historical.schemaCanonical === null || historical.schemaCanonical === undefined
            ? null
            : historical.schemaCanonical) !== null
        ) {
          setFatal("nondeterministic_workflow", "output_schema", "operation " + key + " changed output schema");
          return neverCall(branch);
        }
        if (historical.argCanonical !== argCanonical) {
          setFatal("nondeterministic_workflow", "argument", "operation " + key + " changed arguments");
          return neverCall(branch);
        }
        var traceArgs;
        try {
          traceArgs = cloneJson(parsed.args);
        } catch (error) {
          setFatal("policy_violation", "invalid_arguments", "exec arguments are not finite JSON");
          return neverCall(branch);
        }
        recordConsumed(key, {
          key: key,
          branchPath: branch.branchPath,
          ordinal: ordinal,
          kind: "exec",
          args: traceArgs,
          schema: null,
        });
        if (fatal !== null) return neverCall(branch);
        if (historical.status === "settled") {
          var stored = historical.result;
          if (
            !isPlainRecord(stored) ||
            typeof stored.exitCode !== "number" ||
            Math.floor(stored.exitCode) !== stored.exitCode ||
            stored.exitCode < 0 ||
            stored.exitCode > 255 ||
            typeof stored.outputTail !== "string" ||
            typeof stored.outputTruncated !== "boolean" ||
            Object.keys(stored).sort().join(",") !== "exitCode,outputTail,outputTruncated"
          ) {
            setFatal("policy_violation", "invalid_result", "stored exec result is invalid");
            return neverCall(branch);
          }
          var resultValue;
          try {
            resultValue = deepFreeze(cloneJson({
              exitCode: stored.exitCode,
              outputTail: stored.outputTail,
              outputTruncated: stored.outputTruncated,
            }));
          } catch (error) {
            setFatal("policy_violation", "non_json_result", "stored exec result is not finite JSON");
            return neverCall(branch);
          }
          return resolvedCall(resultValue, branch);
        }
        if (historical.status === "failed") {
          return rejectedCall(operationError(historical.failure), branch);
        }
        addPending(key);
        blockBranch(branch);
        return neverCall(branch);
      }
      addCommand(
        {
          kind: "exec",
          branchPath: branch.branchPath,
          ordinal: ordinal,
          args: parsed.args,
          schema: null,
        },
        key,
      );
      if (fatal !== null) return neverCall(branch);
      blockBranch(branch);
      return neverCall(branch);
    }

    function gate(options) {
      if (fatal !== null || finalized) return neverCall(branchNow());
      var branch = branchNow();
      if (branch === null) {
        setFatal("policy_violation", "no_branch", "operation outside workflow");
        return neverCall(null);
      }
      var ordinal = branch.ordinal;
      branch.ordinal = ordinal + 1;
      var parsed;
      try {
        parsed = parseGateOptions(options, gateOptionsWithComment);
      } catch (error) {
        setFatal("policy_violation", "invalid_arguments", error && error.message ? error.message : "invalid arguments");
        return neverCall(branch);
      }
      var wantsComment = parsed.args.withComment === true;
      var argCanonical;
      try {
        argCanonical = canon(parsed.args);
      } catch (error) {
        setFatal("policy_violation", "invalid_arguments", "gate arguments are not finite JSON");
        return neverCall(branch);
      }
      var key = runId + ":" + branch.branchPath + ":" + String(ordinal);
      var historical = history[key];
      if (historical !== undefined) {
        if (historical.kind !== "gate") {
          setFatal("nondeterministic_workflow", "kind", "operation " + key + " changed kind");
          return neverCall(branch);
        }
        if (
          (historical.schemaCanonical === null || historical.schemaCanonical === undefined
            ? null
            : historical.schemaCanonical) !== null
        ) {
          setFatal("nondeterministic_workflow", "output_schema", "operation " + key + " changed output schema");
          return neverCall(branch);
        }
        if (historical.argCanonical !== argCanonical) {
          setFatal("nondeterministic_workflow", "argument", "operation " + key + " changed arguments");
          return neverCall(branch);
        }
        var traceArgs;
        try {
          traceArgs = cloneJson(parsed.args);
        } catch (error) {
          setFatal("policy_violation", "invalid_arguments", "gate arguments are not finite JSON");
          return neverCall(branch);
        }
        recordConsumed(key, {
          key: key,
          branchPath: branch.branchPath,
          ordinal: ordinal,
          kind: "gate",
          args: traceArgs,
          schema: null,
        });
        if (fatal !== null) return neverCall(branch);
        if (historical.status === "settled") {
          var storedResult = storedGateResult(historical.result, wantsComment, parsed.args.choices);
          if (storedResult === undefined) {
            setFatal(
              "policy_violation",
              "invalid_result",
              wantsComment
                ? "stored gate result is not a valid choice/comment object"
                : "stored gate decision is not a string",
            );
            return neverCall(branch);
          }
          var resultValue;
          try {
            resultValue = deepFreeze(cloneJson(storedResult));
          } catch (error) {
            setFatal("policy_violation", "non_json_result", "stored gate result is not finite JSON");
            return neverCall(branch);
          }
          return resolvedCall(resultValue, branch);
        }
        if (historical.status === "failed") {
          return rejectedCall(operationError(historical.failure), branch);
        }
        addPending(key);
        blockBranch(branch);
        return neverCall(branch);
      }
      addCommand(
        {
          kind: "gate",
          branchPath: branch.branchPath,
          ordinal: ordinal,
          args: parsed.args,
          schema: null,
        },
        key,
      );
      if (fatal !== null) return neverCall(branch);
      blockBranch(branch);
      return neverCall(branch);
    }

    function sleep(ms) {
      if (fatal !== null || finalized) return neverCall(branchNow());
      var branch = branchNow();
      if (branch === null) {
        setFatal("policy_violation", "no_branch", "operation outside workflow");
        return neverCall(null);
      }
      var ordinal = branch.ordinal;
      branch.ordinal = ordinal + 1;
      var parsed;
      try {
        parsed = parseSleepArguments(ms, arguments.length);
      } catch (error) {
        setFatal("policy_violation", "invalid_arguments", error && error.message ? error.message : "invalid arguments");
        return neverCall(branch);
      }
      var argCanonical;
      try {
        argCanonical = canon(parsed.args);
      } catch (error) {
        setFatal("policy_violation", "invalid_arguments", "sleep arguments are not finite JSON");
        return neverCall(branch);
      }
      var key = runId + ":" + branch.branchPath + ":" + String(ordinal);
      var historical = history[key];
      if (historical !== undefined) {
        if (historical.kind !== "sleep") {
          setFatal("nondeterministic_workflow", "kind", "operation " + key + " changed kind");
          return neverCall(branch);
        }
        if (
          (historical.schemaCanonical === null || historical.schemaCanonical === undefined
            ? null
            : historical.schemaCanonical) !== null
        ) {
          setFatal("nondeterministic_workflow", "output_schema", "operation " + key + " changed output schema");
          return neverCall(branch);
        }
        if (historical.argCanonical !== argCanonical) {
          setFatal("nondeterministic_workflow", "argument", "operation " + key + " changed arguments");
          return neverCall(branch);
        }
        var traceArgs;
        try {
          traceArgs = cloneJson(parsed.args);
        } catch (error) {
          setFatal("policy_violation", "invalid_arguments", "sleep arguments are not finite JSON");
          return neverCall(branch);
        }
        recordConsumed(key, {
          key: key,
          branchPath: branch.branchPath,
          ordinal: ordinal,
          kind: "sleep",
          args: traceArgs,
          schema: null,
        });
        if (fatal !== null) return neverCall(branch);
        if (historical.status === "settled") {
          return resolvedCall(undefined, branch);
        }
        if (historical.status === "failed") {
          return rejectedCall(operationError(historical.failure), branch);
        }
        addPending(key);
        blockBranch(branch);
        return neverCall(branch);
      }
      addCommand(
        {
          kind: "sleep",
          branchPath: branch.branchPath,
          ordinal: ordinal,
          args: parsed.args,
          schema: null,
        },
        key,
      );
      if (fatal !== null) return neverCall(branch);
      blockBranch(branch);
      return neverCall(branch);
    }

    function parallel(items, run, options) {
      if (fatal !== null || finalized) return neverCall(branchNow());
      var parentBranch = branchNow();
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
      if (items.length > maxFanout) {
        setFatal(
          "fanout_limit",
          "fanout_limit",
          "parallel fanout " + String(items.length) + " exceeds " + String(maxFanout),
        );
        return neverCall(parentBranch);
      }
      var ordered;
      try {
        canon(items);
        ordered = cloneJson(items);
        if (!Array.isArray(ordered)) throw new Error("not_array");
      } catch (error) {
        setFatal("policy_violation", "invalid_arguments", "parallel items are not finite JSON");
        return neverCall(parentBranch);
      }
      var requested;
      if (options !== undefined && options !== null) {
        if (!isPlainRecord(options)) {
          setFatal("policy_violation", "invalid_arguments", "parallel options must be an object");
          return neverCall(parentBranch);
        }
        var optionKeys = Object.keys(options).sort();
        if (optionKeys.length > 1 || (optionKeys.length === 1 && optionKeys[0] !== "concurrency")) {
          setFatal("policy_violation", "invalid_arguments", "parallel options contain unsupported fields");
          return neverCall(parentBranch);
        }
        if (options.concurrency === undefined) {
          requested = ordered.length === 0 ? 0 : Math.min(ordered.length, maxWorkers);
        } else {
          requested = options.concurrency;
          if (
            typeof requested !== "number" ||
            !Number.isFinite(requested) ||
            Math.floor(requested) !== requested ||
            requested < 1
          ) {
            setFatal("policy_violation", "invalid_arguments", "concurrency must be a positive integer");
            return neverCall(parentBranch);
          }
          if (ordered.length > 0 && requested > maxWorkers) {
            setFatal(
              "worker_limit",
              "worker_limit",
              "parallel concurrency " + String(requested) + " exceeds " + String(maxWorkers),
            );
            return neverCall(parentBranch);
          }
        }
      } else {
        requested = ordered.length === 0 ? 0 : Math.min(ordered.length, maxWorkers);
      }
      var effective;
      if (ordered.length === 0) effective = 0;
      else effective = Math.max(1, Math.min(Math.floor(requested), ordered.length, maxWorkers));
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
        addCommand(
          {
            kind: "parallel",
            branchPath: parentBranch.branchPath,
            ordinal: ordinal,
            args: args,
            schema: null,
          },
          key,
        );
        if (fatal !== null) return neverCall(parentBranch);
        blockBranch(parentBranch);
        return neverCall(parentBranch);
      }
      if (historical.kind !== "parallel") {
        setFatal("nondeterministic_workflow", "kind", "operation " + key + " changed kind");
        return neverCall(parentBranch);
      }
      if ((historical.branchCount === null || historical.branchCount === undefined ? null : historical.branchCount) !== ordered.length) {
        setFatal("nondeterministic_workflow", "branch_count", "operation " + key + " changed branch count");
        return neverCall(parentBranch);
      }
      if ((historical.schemaCanonical === null || historical.schemaCanonical === undefined ? null : historical.schemaCanonical) !== null) {
        setFatal("nondeterministic_workflow", "output_schema", "operation " + key + " changed output schema");
        return neverCall(parentBranch);
      }
      if (historical.argCanonical !== argCanonical) {
        setFatal("nondeterministic_workflow", "argument", "operation " + key + " changed arguments");
        return neverCall(parentBranch);
      }
      var traceArgs;
      try {
        traceArgs = cloneJson(args);
      } catch (error) {
        setFatal("policy_violation", "invalid_arguments", "parallel arguments are not finite JSON");
        return neverCall(parentBranch);
      }
      recordConsumed(key, {
        key: key,
        branchPath: parentBranch.branchPath,
        ordinal: ordinal,
        kind: "parallel",
        args: traceArgs,
        schema: null,
      });
      if (fatal !== null) return neverCall(parentBranch);
      if (historical.status === "failed") {
        return rejectedCall(operationError(historical.failure), parentBranch);
      }
      return trackParallelPromise(executeParallel(parentBranch, ordered, run, effective, ordinal), parentBranch);
    }

    function findUnawaited() {
      return hasUnawaitedAny();
    }

    function handleUserResult(value) {
      if (fatal !== null || finalized) return;
      if (findUnawaited()) {
        setFatal("policy_violation", "floating_promise", "workflow returned with an unawaited operation");
        return;
      }
      var consumptionError = historyConsumptionError();
      if (consumptionError !== null) {
        setFatal("nondeterministic_workflow", "return", consumptionError);
        return;
      }
      var result;
      try {
        result = cloneJson(value);
      } catch (error) {
        setFatal("policy_violation", "non_json_result", "workflow result is not finite JSON");
        return;
      }
      setOutcome({ kind: "complete", result: result, consumed: consumedTrace.slice() });
    }

    function handleUserReject(error) {
      if (fatal !== null || finalized) return;
      var failure;
      if (error instanceof WorkflowOperationError || (error && error.__argosOperationFailure === true)) {
        var raw = (error && error.failure) || { code: "operation_failed", message: "operation failed" };
        failure = { code: String(raw.code), message: String(raw.message).slice(0, 500) };
      } else {
        failure = { code: "workflow_error", message: "workflow raised an uncaught error" };
      }
      setOutcome({ kind: "operation_failure", failure: failure, consumed: consumedTrace.slice() });
    }

    function finalizeBlocked() {
      if (fatal !== null || finalized || userSettled) return;
      if (findUnawaited()) {
        setFatal("policy_violation", "floating_promise", "workflow blocked with an unawaited operation");
        return;
      }
      var consumptionError = historyConsumptionError();
      if (consumptionError !== null) {
        setFatal("nondeterministic_workflow", "blocked", consumptionError);
        return;
      }
      setOutcome({
        kind: "blocked",
        commands: newCommands.slice(),
        pendingKeys: pendingKeys.slice(),
        consumed: consumedTrace.slice(),
      });
    }

    function scheduleBlockedCheck() {
      if (checkScheduled || finalized || userSettled) return;
      checkScheduled = true;
      Promise.resolve().then(function () {
        Promise.resolve().then(function () {
          checkScheduled = false;
          if (fatal !== null || finalized || userSettled) return;
          if (findUnawaited() && checkRetries < 8) {
            checkRetries += 1;
            scheduleBlockedCheck();
            return;
          }
          if (findUnawaited()) {
            setFatal("policy_violation", "floating_promise", "workflow blocked with an unawaited operation");
            return;
          }
          if (rootBranch !== null && rootBranch.blocked) finalizeBlocked();
        });
      });
    }

    function start(definition, ctx, inputValue) {
      if (fatal !== null || finalized) return;
      rootBranch = makeBranch("");
      deepFreeze(inputValue);
      var promise;
      try {
        promise = Promise.resolve(
          withBranchContext(rootBranch, function () {
            return definition.run(ctx, inputValue);
          }),
        );
      } catch (error) {
        userSettled = true;
        handleUserReject(error);
        return;
      }
      promise.then(
        function (value) {
          if (userSettled) return;
          userSettled = true;
          handleUserResult(value);
        },
        function (error) {
          if (userSettled) return;
          userSettled = true;
          handleUserReject(error);
        },
      );
      rootBranch.blockedPromise.then(function () {
        scheduleBlockedCheck();
      });
    }

    function unsupported(kind) {
      return function () {
        if (fatal === null && !finalized) {
          setFatal(
            "policy_violation",
            "unsupported_operation",
            "operation kind is not supported in this phase: " + kind,
          );
        }
        return neverCall(branchNow());
      };
    }

    var replayContext = {
      agent: function (options) {
        return agent(options);
      },
      session: function (options) {
        return session(options);
      },
      gate: function (options) {
        return gate(options);
      },
      sleep: function (ms) {
        return sleep(ms);
      },
      parallel: function (items, run, options) {
        return parallel(items, run, options);
      },
      exec: function (options) {
        return exec(options);
      },
    };

    return {
      sdk: Object.freeze({
        workflow: workflow,
        z: z,
        AGGREGATE_FAILURE_CODE: "parallel_failed",
        FAILURE_MESSAGE_LIMIT: 500,
        SLEEP_UNIT: "ms",
        WorkflowOperationError: WorkflowOperationError,
        WorkflowAggregateError: WorkflowAggregateError,
      }),
      createContext: function () {
        return replayContext;
      },
      start: start,
    };
  }

  return {
    sdk: Object.freeze({
      workflow: workflow,
      z: z,
      AGGREGATE_FAILURE_CODE: "parallel_failed",
      FAILURE_MESSAGE_LIMIT: 500,
      SLEEP_UNIT: "ms",
      WorkflowOperationError: WorkflowOperationError,
      WorkflowAggregateError: WorkflowAggregateError,
    }),
    schemaDescriptorOf: schemaDescriptorOf,
    validateSchemaDescriptor: validateSchemaDescriptor,
    createReplayRuntime: createReplayRuntime,
  };
})()
