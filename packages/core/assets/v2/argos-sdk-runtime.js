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
  };
})()
