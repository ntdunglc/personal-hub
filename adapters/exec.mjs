// Safe, zero-shell process execution helper shared by adapters and core OS notifications.

import { spawn } from 'node:child_process';

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/** Execute a binary directly (no shell) with bounded stdout/stderr buffering and timeout. */
export function execCommand(file, args = [], { timeoutMs = 45000, env = process.env, stdin = '' } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks = [];
    const stderrChunks = [];

    let child;
    try {
      child = spawn(file, args, {
        env,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ ok: false, code: -1, stdout: '', stderr: '', error: err?.message || String(err) });
      return;
    }

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, 500).unref();
      finish({
        ok: false,
        code: -1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        error: `Command timed out after ${timeoutMs}ms: ${file}`,
      });
    }, timeoutMs);
    timer.unref();

    child.stdout.on('data', (chunk) => {
      if (stdoutBytes < MAX_OUTPUT_BYTES) {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });
    child.stderr.on('data', (chunk) => {
      if (stderrBytes < MAX_OUTPUT_BYTES) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });
    child.on('error', (err) => {
      finish({
        ok: false,
        code: typeof err?.code === 'number' ? err.code : -1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        error: err?.message || String(err),
      });
    });
    child.on('close', (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      finish({
        ok: code === 0,
        code: typeof code === 'number' ? code : -1,
        stdout,
        stderr,
        error: code === 0 ? null : `Command exited with code ${code}`,
      });
    });

    try {
      child.stdin.end(stdin || '');
    } catch {}
  });
}
