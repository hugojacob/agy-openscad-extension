// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

export type McpLogLevel =
  | 'debug'
  | 'info'
  | 'notice'
  | 'warning'
  | 'error'
  | 'critical'
  | 'alert'
  | 'emergency';

export const MCP_LOG_LEVEL_SEVERITY: Record<McpLogLevel, number> = {
  debug: 0,
  info: 1,
  notice: 2,
  warning: 3,
  error: 4,
  critical: 5,
  alert: 6,
  emergency: 7,
};

export function isValidMcpLogLevel(raw: unknown): raw is McpLogLevel {
  return (
    typeof raw === 'string' &&
    Object.prototype.hasOwnProperty.call(MCP_LOG_LEVEL_SEVERITY, raw)
  );
}

export interface ServerLogMeta {
  component?: string;
  rpcId?: string | number | null;
  error?: unknown;
  [key: string]: unknown;
}

export type McpLogNotificationSink = (params: {
  level: McpLogLevel;
  logger: string;
  data: Record<string, unknown>;
}) => void;

export interface ServerLoggerOptions {
  loggerName?: string;
  stderrMinLevel?: McpLogLevel | null;
  stderrWriter?: (line: string) => void;
  notificationSink?: McpLogNotificationSink;
  notificationMinLevel?: McpLogLevel | null;
}

function loggerFormatError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

function loggerParseEnvMinLevel(env: NodeJS.ProcessEnv = process.env): McpLogLevel | null {
  const raw = env.OPENSCAD_LOG_LEVEL?.trim().toLowerCase();
  if (raw && isValidMcpLogLevel(raw)) {
    return raw;
  }
  if (env.OPENSCAD_DEBUG === '1' || env.OPENSCAD_DEBUG === 'true') {
    return 'debug';
  }
  return 'warning';
}

/**
 * Structured RFC-5424 MCP & stderr JSON logger supporting `logging/setLevel`,
 * `notifications/message` emission, and end-to-end `rpcId` correlation.
 */
export class ServerLogger {
  private readonly loggerName: string;
  private stderrMinLevel: McpLogLevel | null;
  private notificationMinLevel: McpLogLevel | null;
  private readonly stderrWriter: (line: string) => void;
  private notificationSink: McpLogNotificationSink | null;

  constructor(options: ServerLoggerOptions = {}) {
    this.loggerName = options.loggerName ?? 'openscad-preview';
    this.stderrMinLevel =
      options.stderrMinLevel !== undefined ? options.stderrMinLevel : loggerParseEnvMinLevel();
    this.notificationMinLevel = options.notificationMinLevel ?? null;
    this.stderrWriter =
      options.stderrWriter ?? ((line: string) => void process.stderr.write(`${line}\n`));
    this.notificationSink = options.notificationSink ?? null;
  }

  setNotificationSink(sink: McpLogNotificationSink | null): void {
    this.notificationSink = sink;
  }

  setClientLogLevel(level: McpLogLevel): void {
    this.notificationMinLevel = level;
  }

  getClientLogLevel(): McpLogLevel | null {
    return this.notificationMinLevel;
  }

  log(level: McpLogLevel, message: string, meta?: ServerLogMeta): void {
    const severity = MCP_LOG_LEVEL_SEVERITY[level];
    const shouldStderr =
      this.stderrMinLevel !== null && severity >= MCP_LOG_LEVEL_SEVERITY[this.stderrMinLevel];
    const shouldNotify =
      this.notificationSink !== null &&
      this.notificationMinLevel !== null &&
      severity >= MCP_LOG_LEVEL_SEVERITY[this.notificationMinLevel];

    if (!shouldStderr && !shouldNotify) {
      return;
    }

    const data: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level,
      logger: this.loggerName,
      message,
    };
    if (meta) {
      for (const [k, v] of Object.entries(meta)) {
        if (v === undefined) continue;
        data[k] = k === 'error' ? loggerFormatError(v) : v;
      }
    }

    if (shouldStderr) {
      try {
        this.stderrWriter(JSON.stringify(data));
      } catch {
        // Ignore broken stderr pipe
      }
    }

    if (shouldNotify && this.notificationSink) {
      try {
        this.notificationSink({
          level,
          logger: this.loggerName,
          data,
        });
      } catch {
        // Never allow logging failures to break request processing
      }
    }
  }

  debug(message: string, meta?: ServerLogMeta): void {
    this.log('debug', message, meta);
  }

  info(message: string, meta?: ServerLogMeta): void {
    this.log('info', message, meta);
  }

  notice(message: string, meta?: ServerLogMeta): void {
    this.log('notice', message, meta);
  }

  warn(message: string, meta?: ServerLogMeta): void {
    this.log('warning', message, meta);
  }

  error(message: string, meta?: ServerLogMeta): void {
    this.log('error', message, meta);
  }
}

export const defaultServerLogger = new ServerLogger();
