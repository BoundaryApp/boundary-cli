import winston from 'winston';
import { resolve } from 'path';
import { getBoundaryLogsDir } from './paths';
import { skipsLocalState } from './local-state-argv';

function createLogger(): winston.Logger {
  // `cost --all` and `user-data` run from any directory and write no log files there.
  const files = !skipsLocalState(process.argv);
  // getBoundaryLogsDir creates the directory.
  const logsDir = files ? getBoundaryLogsDir() : '';

  return winston.createLogger({
    level: process.env['LOG_LEVEL'] || 'info',
    format: winston.format.combine(
      winston.format.timestamp(),
      winston.format.errors({ stack: true }),
      winston.format.json()
    ),
    defaultMeta: { service: 'boundary-cli' },
    transports: [
      new winston.transports.Console({
        format: winston.format.combine(winston.format.colorize(), winston.format.simple()),
      }),
      ...(files
        ? [
            new winston.transports.File({
              filename: resolve(logsDir, 'error.log'),
              level: 'error',
            }),
            new winston.transports.File({
              filename: resolve(logsDir, 'combined.log'),
            }),
          ]
        : []),
    ],
  });
}

// Create logger instance (uses workspace .boundary/logs after BOUNDARY_WORKSPACE_ROOT is set)
export const logger = createLogger();

/** Sends every log level to stderr so a command's stdout holds only its own output. */
export function routeLogsToStderr(): void {
  const levels = Object.fromEntries(Object.keys(logger.levels).map((l) => [l, true]));
  for (const t of logger.transports) {
    if (t instanceof winston.transports.Console) (t as unknown as { stderrLevels: Record<string, boolean> }).stderrLevels = levels;
  }
}

export function addFileTransport(filePath: string): void {
  logger.add(
    new winston.transports.File({
      filename: filePath,
      format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
    })
  );
}

export default logger;
