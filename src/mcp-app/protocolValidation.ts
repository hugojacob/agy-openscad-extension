// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;
export const DEFAULT_MCP_PROTOCOL_VERSION = SUPPORTED_MCP_PROTOCOL_VERSIONS[0];

export interface JsonSchemaProperty {
  type?: 'string' | 'number' | 'boolean' | 'object' | 'array';
  const?: string | number | boolean;
  enum?: readonly (string | number | boolean)[];
  default?: unknown;
  description?: string;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  items?: JsonSchemaProperty;
  properties?: Record<string, JsonSchemaProperty>;
  required?: readonly string[];
  additionalProperties?: boolean | JsonSchemaProperty;
}

export interface JsonSchemaConditionalBranch {
  properties?: Record<string, JsonSchemaProperty>;
  required?: readonly string[];
}

export interface JsonSchemaConditionalRule {
  if: JsonSchemaConditionalBranch;
  then: JsonSchemaConditionalBranch;
}

export interface ToolInputSchema {
  type: 'object';
  properties: Record<string, JsonSchemaProperty>;
  required?: readonly string[];
  additionalProperties?: boolean;
  allOf?: readonly JsonSchemaConditionalRule[];
}

export interface ToolOutputSchema {
  type: 'object';
  properties: Record<string, JsonSchemaProperty>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

export type ToolValidationResult =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; error: string };

/**
 * Per-action required parameter contracts for the multiplexed `render_scad` tool.
 */
export const RENDER_SCAD_ACTION_REQUIRED_FIELDS: Readonly<Record<string, readonly string[]>> = {
  save_snapshot: ['pngBase64'],
  get_iteration: ['modelKey', 'iterationId'],
  diff_iterations: ['modelKey', 'fromIterationId', 'toIterationId'],
  clear_iterations: ['modelKey'],
  restore_iteration: ['modelKey', 'iterationId'],
  save_pins: ['modelKey', 'pins'],
  get_iteration_diff_context: ['modelKey', 'iterationIds'],
  migrate_history_metadata: ['modelKey'],
};

/**
 * Negotiates the MCP protocol version against the server's explicit supported list.
 * Never echoes arbitrary unsupported client version strings.
 */
export function negotiateProtocolVersion(requested?: unknown): string {
  if (typeof requested === 'string') {
    const trimmed = requested.trim();
    for (const supported of SUPPORTED_MCP_PROTOCOL_VERSIONS) {
      if (supported === trimmed) {
        return supported;
      }
    }
  }
  return DEFAULT_MCP_PROTOCOL_VERSION;
}

function protoDescribeType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function protoValidateProperty(
  pathLabel: string,
  value: unknown,
  prop: JsonSchemaProperty
): string | null {
  if (value === undefined) {
    return null;
  }

  if (prop.type === 'string') {
    if (typeof value !== 'string') {
      return `Invalid argument "${pathLabel}": expected string, got ${protoDescribeType(value)}.`;
    }
  } else if (prop.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return `Invalid argument "${pathLabel}": expected finite number, got ${protoDescribeType(value)}.`;
    }
    if (prop.minimum !== undefined && value < prop.minimum) {
      return `Invalid argument "${pathLabel}": expected number >= ${prop.minimum}, got ${value}.`;
    }
    if (prop.maximum !== undefined && value > prop.maximum) {
      return `Invalid argument "${pathLabel}": expected number <= ${prop.maximum}, got ${value}.`;
    }
  } else if (prop.type === 'boolean') {
    if (typeof value !== 'boolean') {
      return `Invalid argument "${pathLabel}": expected boolean, got ${protoDescribeType(value)}.`;
    }
  } else if (prop.type === 'array') {
    if (!Array.isArray(value)) {
      return `Invalid argument "${pathLabel}": expected array, got ${protoDescribeType(value)}.`;
    }
    if (prop.items) {
      for (let i = 0; i < value.length; i++) {
        const itemErr = protoValidateProperty(`${pathLabel}[${i}]`, value[i], prop.items);
        if (itemErr) return itemErr;
      }
    }
  } else if (prop.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return `Invalid argument "${pathLabel}": expected object, got ${protoDescribeType(value)}.`;
    }
    const objVal = value as Record<string, unknown>;
    if (prop.required) {
      for (const reqKey of prop.required) {
        if (objVal[reqKey] === undefined) {
          return `Missing required argument "${pathLabel}.${reqKey}".`;
        }
      }
    }
    if (prop.properties) {
      for (const [subKey, subSchema] of Object.entries(prop.properties)) {
        if (Object.prototype.hasOwnProperty.call(objVal, subKey) && objVal[subKey] !== undefined) {
          const subErr = protoValidateProperty(`${pathLabel}.${subKey}`, objVal[subKey], subSchema);
          if (subErr) return subErr;
        }
      }
    }
  }

  if (prop.enum && prop.enum.length > 0) {
    if (!prop.enum.includes(value as string | number | boolean)) {
      return `Invalid argument "${pathLabel}": expected one of [${prop.enum.join(', ')}], got ${JSON.stringify(value)}.`;
    }
  }

  return null;
}

/**
 * Enforces discriminated required-field contracts for the multiplexed `render_scad` tool.
 */
export function validateRenderScadActionArgs(args: Record<string, unknown>): string | null {
  const action = typeof args.action === 'string' ? args.action : undefined;
  if (!action) {
    return null;
  }
  const requiredFields = RENDER_SCAD_ACTION_REQUIRED_FIELDS[action];
  if (!requiredFields) {
    return null;
  }
  for (const field of requiredFields) {
    const val = args[field];
    if (val === undefined || (typeof val === 'string' && val.trim().length === 0)) {
      return `Missing required argument "${field}" for render_scad action "${action}".`;
    }
  }
  return null;
}

/**
 * Validates tools/call arguments against a tool's declared JSON inputSchema.
 * Note: string maxLength on descriptive fields (e.g. changeDescription) is enforced by
 * domain clamping rather than hard rejection to preserve backward compatibility.
 */
export function validateToolArguments(
  schema: ToolInputSchema,
  rawArgs: unknown,
  toolName?: string
): ToolValidationResult {
  if (rawArgs === undefined) {
    if (schema.required && schema.required.length > 0) {
      return { ok: false, error: `Missing required argument "${schema.required[0]}".` };
    }
    return { ok: true, args: {} };
  }

  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return {
      ok: false,
      error: `Invalid tool arguments: expected object, got ${protoDescribeType(rawArgs)}.`,
    };
  }

  const args = rawArgs as Record<string, unknown>;
  if (schema.required) {
    for (const reqKey of schema.required) {
      if (args[reqKey] === undefined) {
        return { ok: false, error: `Missing required argument "${reqKey}".` };
      }
    }
  }

  for (const [key, propSchema] of Object.entries(schema.properties)) {
    if (!Object.prototype.hasOwnProperty.call(args, key) || args[key] === undefined) {
      continue;
    }
    const err = protoValidateProperty(key, args[key], propSchema);
    if (err) {
      return { ok: false, error: err };
    }
  }

  if (toolName === 'render_scad') {
    // Allow explicit security rejection of raw filePath/outputPath to surface clear domain errors
    if (args.filePath === undefined && !(args.action === 'export' && args.outputPath !== undefined)) {
      const actionErr = validateRenderScadActionArgs(args);
      if (actionErr) {
        return { ok: false, error: actionErr };
      }
    }
  }

  return { ok: true, args };
}
