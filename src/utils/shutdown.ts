import { closeDatabase } from '../db/connection';

type ShutdownSignal = 'SIGINT' | 'SIGTERM';

interface ShutdownDeps {
  close: () => void;
  exit: (code: number) => void;
  listeners: () => number;
  print: (message: string) => void;
}

/**
 * The CLI-wide handler for SIGINT and SIGTERM: close the database and exit 128 + the signal
 * number. A command that registered its own handler (archive, restore and migrate release
 * the server lock first) handles the signal instead, since this one would exit before it ran.
 */
export function shutdownHandler(
  signal: ShutdownSignal,
  deps: ShutdownDeps = {
    close: closeDatabase,
    exit: (code) => process.exit(code),
    listeners: () => process.listenerCount(signal),
    print: (message) => console.log(message),
  }
): () => void {
  return () => {
    if (deps.listeners() > 1) return;
    deps.print('\nShutting down...');
    deps.close();
    deps.exit(signal === 'SIGINT' ? 130 : 143);
  };
}
