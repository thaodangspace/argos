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

    function blockRoot() {
      if (rootBranch === null || rootBranch.blocked) return;
      rootBranch.blocked = true;
      if (rootBranch.blockedResolve) {
        var resolve = rootBranch.blockedResolve;
        rootBranch.blockedResolve = null;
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
      if (newCommands.length > 0) {
        setFatal("nondeterministic_workflow", "multiple_commands", "multiple concurrent root operations are not supported");
        return;
      }
      newCommandKeys[commandKey] = true;
      newCommands.push(command);
    }

    function historyConsumptionError() {
      if (consumedOrder.length !== historyList.length) {
        for (var i = 0; i < historyList.length; i += 1) {
          if (consumedSet[historyList[i].key] !== true) {
            return "workflow left historical operation unconsumed: " + historyList[i].key;
          }
        }
        return "historical operations were consumed more than once";
      }
      for (var j = 0; j < historyList.length; j += 1) {
        if (consumedOrder[j] !== historyList[j].key) {
          return "historical operations were consumed out of order";
        }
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

    function neverCall() {
      var record = { awaited: false };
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

    function resolvedCall(value) {
      var record = { awaited: false };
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

    function rejectedCall(error) {
      var record = { awaited: false };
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

    function parseAgentOptions(options) {
      if (!isPlainRecord(options)) throw new Error("options must be an object");
      var role = ownData(options, "role");
      var prompt = ownData(options, "prompt");
      if (typeof role !== "string" || role.length === 0) throw new Error("role must be a non-empty string");
      if (typeof prompt !== "string") throw new Error("prompt must be a string");
      var schema = schemaDescriptorOf(ownData(options, "output"));
      return { args: { role: role, prompt: prompt }, schema: schema };
    }

    function operation(kind, options) {
      if (fatal !== null || finalized) return neverCall();
      if (rootBranch === null) {
        setFatal("policy_violation", "no_branch", "operation outside workflow");
        return neverCall();
      }
      if (kind !== "agent") {
        setFatal("policy_violation", "unsupported_operation", "operation kind is not supported in this phase: " + kind);
        return neverCall();
      }
      var ordinal = rootBranch.ordinal;
      rootBranch.ordinal = ordinal + 1;
      var parsed;
      try {
        parsed = parseAgentOptions(options);
      } catch (error) {
        setFatal("policy_violation", "invalid_arguments", error && error.message ? error.message : "invalid arguments");
        return neverCall();
      }
      var argCanonical;
      var schemaCanonical;
      try {
        argCanonical = canon(parsed.args);
        schemaCanonical = canon(parsed.schema);
      } catch (error) {
        setFatal("policy_violation", "invalid_arguments", "arguments or schema are not finite JSON");
        return neverCall();
      }
      var key = runId + ":" + rootBranch.branchPath + ":" + String(ordinal);
      var historical = history[key];
      if (historical !== undefined) {
        if (historical.kind !== kind) {
          setFatal("nondeterministic_workflow", "kind", "operation " + key + " changed kind");
          return neverCall();
        }
        if ((historical.schemaCanonical === null || historical.schemaCanonical === undefined ? null : historical.schemaCanonical) !== schemaCanonical) {
          setFatal("nondeterministic_workflow", "output_schema", "operation " + key + " changed output schema");
          return neverCall();
        }
        if (historical.argCanonical !== argCanonical) {
          setFatal("nondeterministic_workflow", "argument", "operation " + key + " changed arguments");
          return neverCall();
        }
        var traceArgs;
        var traceSchema;
        try {
          traceArgs = cloneJson(parsed.args);
          traceSchema = cloneJson(parsed.schema);
        } catch (error) {
          setFatal("policy_violation", "invalid_arguments", "arguments or schema are not finite JSON");
          return neverCall();
        }
        recordConsumed(key, {
          key: key,
          branchPath: rootBranch.branchPath,
          ordinal: ordinal,
          kind: kind,
          args: traceArgs,
          schema: traceSchema,
        });
        if (fatal !== null) return neverCall();
        if (historical.status === "settled") {
          var value;
          try {
            value = cloneJson(historical.result);
          } catch (error) {
            setFatal("policy_violation", "non_json_result", "stored result is not finite JSON");
            return neverCall();
          }
          return resolvedCall(value);
        }
        if (historical.status === "failed") {
          return rejectedCall(operationError(historical.failure));
        }
        addPending(key);
        blockRoot();
        return neverCall();
      }
      addCommand(
        {
          kind: "agent",
          branchPath: rootBranch.branchPath,
          ordinal: ordinal,
          args: parsed.args,
          schema: parsed.schema,
        },
        key,
      );
      if (fatal !== null) return neverCall();
      blockRoot();
      return neverCall();
    }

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
      var consumptionError = historyConsumptionError();
      if (consumptionError !== null) {
        setFatal("nondeterministic_workflow", "return", consumptionError);
        return;
      }
      var failure;
      if (error && error.__argosOperationFailure === true) {
        var raw = error.failure || { code: "operation_failed", message: "operation failed" };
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
      var promise;
      try {
        promise = Promise.resolve(definition.run(ctx, inputValue));
      } catch (error) {
        userSettled = true;
        handleUserReject(error);
        return;
      }
      promise.then(function (value) {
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

    function unsupported(kind) {
      return function () {
        if (fatal === null && !finalized) {
          setFatal("policy_violation", "unsupported_operation", "operation kind is not supported in this phase: " + kind);
        }
        return neverCall();
      };
    }

    var replayContext = {
      agent: function (options) {
        return operation("agent", options);
      },
      gate: unsupported("gate"),
      sleep: unsupported("sleep"),
      parallel: unsupported("parallel"),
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
