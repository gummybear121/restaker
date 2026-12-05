import { pino, type Logger } from "pino";

export type { Logger };

export function createLogger(level: string): Logger {
  return pino({
    level,
    base: { svc: "restaker-agent" },
    timestamp: pino.stdTimeFunctions.isoTime,
  });
}
