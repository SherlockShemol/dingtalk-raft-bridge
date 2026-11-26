export type LogFields = Record<string, unknown>;

export interface Logger {
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

/** Values that look like credentials never reach the log, even inside error text. */
export function redact(text: string): string {
  return text
    .replace(/sk_agent_[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/(access[-_]?token["'=:\s]+)[A-Za-z0-9._-]{12,}/gi, "$1[redacted]");
}

function line(level: string, message: string, fields?: LogFields): string {
  const suffix = fields && Object.keys(fields).length > 0 ? ` ${JSON.stringify(fields)}` : "";
  return redact(`${new Date().toISOString()} ${level} ${message}${suffix}`);
}

export const consoleLogger: Logger = {
  info: (message, fields) => console.log(line("INFO ", message, fields)),
  warn: (message, fields) => console.warn(line("WARN ", message, fields)),
  error: (message, fields) => console.error(line("ERROR", message, fields)),
};

export const silentLogger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};
