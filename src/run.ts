// Runs a deploy command, streaming its output to the terminal or job log and also returning it.
import { spawn } from 'node:child_process';
import { childEnv, type Run } from './cloudflare.ts';

// On Windows pnpm is usually a .cmd shim, which spawn can't start, so go through bash (Git for Windows),
// which a component's `build` needs anyway. Arguments are passed as they are, never put into the script.
export function commandFor(platform: NodeJS.Platform, command: string, args: readonly string[]): { command: string; args: string[] } {
  if (platform !== 'win32' || command === 'bash') return { command, args: [...args] };
  return { command: 'bash', args: ['-c', 'exec "$0" "$@"', command, ...args] };
}

export const run: Run = (command, args, cwd, extraEnv = {}) =>
  new Promise((resolve) => {
    const target = commandFor(process.platform, command, args);
    const child = spawn(target.command, target.args, { cwd, env: childEnv(process.env, extraEnv), stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: string[] = [];
    const collect = (stream: NodeJS.WritableStream) => (chunk: Buffer) => {
      chunks.push(chunk.toString());
      stream.write(chunk);
    };
    child.stdout.on('data', collect(process.stdout));
    child.stderr.on('data', collect(process.stderr));
    child.on('error', (error) => resolve({ code: 1, output: error.message }));
    child.on('close', (code) => resolve({ code: code ?? 1, output: chunks.join('') }));
  });
