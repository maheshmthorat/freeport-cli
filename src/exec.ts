import { execFile } from 'node:child_process';

export interface ExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
  /** The command is not installed. */
  missing: boolean;
}

/** Run a command without a shell. Never throws. */
export function run(command: string, args: readonly string[], timeoutMs = 5000): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8', windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ ok: true, stdout, stderr, code: 0, missing: false });
          return;
        }
        const err = error as NodeJS.ErrnoException & { code?: string | number };
        resolve({
          ok: false,
          stdout: stdout ?? '',
          stderr: stderr ?? '',
          code: typeof err.code === 'number' ? err.code : null,
          missing: err.code === 'ENOENT',
        });
      },
    );
  });
}
