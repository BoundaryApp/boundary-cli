/** Whether an archive or restore interrupt is being handled. Apart from run-signals.ts so phase-runner.ts can read it without an import cycle. */
let interrupting = false;

export function isInterrupting(): boolean {
  return interrupting;
}

export function setInterrupting(value: boolean): void {
  interrupting = value;
}

/**
 * Never resolves. Code that notices an interrupt awaits this so the interrupt handler alone ends
 * the run: no more phases, no run.end of its own, and no finally blocks.
 */
export async function handOverToInterrupt(): Promise<never> {
  await new Promise<never>(() => {});
  throw new Error('unreachable');
}
