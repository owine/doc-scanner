import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { CameraError, startCamera, type CameraErrorCode } from '../../src/scanner/camera.js';

const getUserMedia = vi.fn();

beforeEach(() => {
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  // startCamera waits 250 ms before its one retry.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  getUserMedia.mockReset();
});

/** Starts the camera with getUserMedia always rejecting with `err`. */
async function failureFor(err: unknown): Promise<CameraError> {
  getUserMedia.mockRejectedValue(err);
  const started = startCamera().catch((e: unknown) => e);
  await vi.advanceTimersByTimeAsync(250);
  const result = await started;
  expect(result).toBeInstanceOf(CameraError);
  return result as CameraError;
}

describe('startCamera error mapping', () => {
  const cases: [string, CameraErrorCode][] = [
    ['NotAllowedError', 'permission_denied'],
    ['SecurityError', 'permission_denied'],
    ['NotFoundError', 'no_camera'],
    ['OverconstrainedError', 'no_camera'],
    ['NotReadableError', 'busy'],
    ['AbortError', 'busy'],
    ['TypeError', 'other'],
  ];
  for (const [name, code] of cases) {
    it(`maps ${name} to ${code}`, async () => {
      const err = await failureFor(new DOMException('camera failed', name));

      expect(err.code).toBe(code);
    });
  }

  it('names an unrecognised error in the message', async () => {
    const err = await failureFor(new DOMException('camera failed', 'WeirdError'));

    expect(err.message).toBe('Camera error: WeirdError');
  });

  it('maps a rejection with no name to other', async () => {
    const err = await failureFor('boom');

    expect(err.code).toBe('other');
    expect(err.message).toBe('Camera error: boom');
  });

  it('reports other when the browser has no getUserMedia', async () => {
    vi.stubGlobal('navigator', {});

    const err = await startCamera().catch((e: unknown) => e);

    expect(err).toBeInstanceOf(CameraError);
    expect((err as CameraError).code).toBe('other');
  });
});

describe('startCamera retry', () => {
  it('retries once, so a first NotReadableError (an iOS Safari quirk) still starts the camera', async () => {
    const stop = vi.fn();
    const stream = { getTracks: () => [{ stop }] } as unknown as MediaStream;
    getUserMedia.mockRejectedValueOnce(new DOMException('busy', 'NotReadableError')).mockResolvedValueOnce(stream);

    const started = startCamera();
    await vi.advanceTimersByTimeAsync(250);
    const handle = await started;

    expect(handle.stream).toBe(stream);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    handle.stop();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('gives up after the second failure', async () => {
    await failureFor(new DOMException('busy', 'NotReadableError'));

    expect(getUserMedia).toHaveBeenCalledTimes(2);
  });
});
