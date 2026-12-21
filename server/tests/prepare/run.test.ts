import { describe, it, expect, vi } from 'vitest';
import { MAX_OUTPUT_CHARS, runTool, ToolMissingError, ToolTimeoutError } from '../../src/prepare/run.js';

const node = process.execPath;

describe('runTool', () => {
  it('returns the exit code and output without throwing on a non-zero exit', async () => {
    const r = await runTool(node, ['-e', 'process.stdout.write("out"); process.stderr.write("err"); process.exit(3)'], { timeoutMs: 10_000 });
    expect(r).toEqual({ code: 3, stdout: 'out', stderr: 'err' });
  });

  it('passes arguments verbatim, with no shell', async () => {
    const r = await runTool(node, ['-e', 'process.stdout.write(process.argv[1])', '$(echo hi); rm -rf /'], { timeoutMs: 10_000 });
    expect(r.stdout).toBe('$(echo hi); rm -rf /');
  });

  it('adds the given environment variables to the inherited ones', async () => {
    const r = await runTool(node, ['-e', 'process.stdout.write(process.env.TMPDIR + " " + process.env.OMP_THREAD_LIMIT)'], {
      timeoutMs: 10_000,
      env: { TMPDIR: '/job/dir' },
    });
    expect(r.stdout).toBe('/job/dir 1');
  });

  it('does not pass secrets from the parent environment to the tool', async () => {
    process.env.SESSION_ENCRYPTION_KEY = 'fictional-secret';
    process.env.ANTHROPIC_API_KEY = 'fictional-key';
    try {
      const r = await runTool(node, ['-e', 'process.stdout.write(JSON.stringify([process.env.SESSION_ENCRYPTION_KEY, process.env.ANTHROPIC_API_KEY, typeof process.env.PATH]))'], { timeoutMs: 10_000 });
      expect(JSON.parse(r.stdout)).toEqual([null, null, 'string']);
    } finally {
      delete process.env.SESSION_ENCRYPTION_KEY;
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it('keeps only the end of a long output, where a tool says what went wrong', async () => {
    const r = await runTool(node, ['-e', 'process.stderr.write("x".repeat(200000) + "END")'], { timeoutMs: 10_000 });
    expect(r.stderr).toHaveLength(MAX_OUTPUT_CHARS);
    expect(r.stderr.endsWith('END')).toBe(true);
  });

  it('rejects with ToolMissingError when the program does not exist', async () => {
    await expect(runTool('/nonexistent/doc-scanner-tool', [], { timeoutMs: 1000 })).rejects.toBeInstanceOf(ToolMissingError);
  });

  it('kills a tool that runs too long, children included', async () => {
    // The child spawns a grandchild that would outlive a plain kill.
    // On Linux a killed grandchild stays a zombie until PID 1 reaps it, so in
    // Docker run this with an init process (`docker run --init`).
    const script = `
      const { spawn } = require('node:child_process');
      const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      process.stdout.write(g.pid + '\\n');
      setInterval(() => {}, 1000);`;
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    // The timeout is runTool's own setTimeout, so faking it lets the test fire
    // it once the grandchild exists, however slowly the machine starts Node,
    // rather than measure how long the kill took on the wall clock.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let grandchild: number;
    let run: Promise<unknown>;
    try {
      // The pid may arrive in more than one chunk; the newline ends it.
      let out = '';
      const pid = new Promise<number>((resolve) => {
        run = runTool(node, ['-e', script], {
          timeoutMs: 2000,
          onStdout: (s) => {
            out += s;
            if (out.includes('\n')) resolve(Number(out));
          },
        });
      });
      grandchild = await pid;
      expect(grandchild).toBeGreaterThan(0);

      vi.advanceTimersByTime(1999);
      expect(alive(grandchild)).toBe(true); // not killed before the timeout

      vi.advanceTimersByTime(1);
    } finally {
      vi.useRealTimers();
    }
    await expect(run!).rejects.toBeInstanceOf(ToolTimeoutError);
    // The kill is delivered at once, but the exit can take a moment to show.
    for (const until = Date.now() + 3000; alive(grandchild) && Date.now() < until; ) await new Promise((r) => setTimeout(r, 50));
    expect(alive(grandchild)).toBe(false); // gone
  }, 15_000);
});
