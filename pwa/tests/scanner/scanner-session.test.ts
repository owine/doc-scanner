import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { StabilityState } from '../../src/scanner/stability.js';
import type { Quad } from '../../src/scanner/types.js';

const camera = vi.hoisted(() => ({
  startCamera: vi.fn(),
  captureFrame: vi.fn(),
  stopCamera: vi.fn(),
}));
const edges = vi.hoisted(() => ({
  findQuad: vi.fn(),
  warpToFlat: vi.fn(),
}));

vi.mock('../../src/scanner/camera.js', () => ({
  startCamera: camera.startCamera,
  captureFrame: camera.captureFrame,
}));
vi.mock('../../src/scanner/edge-detect.js', () => ({
  findQuad: edges.findQuad,
  warpToFlat: edges.warpToFlat,
  defaultQuad: vi.fn(),
}));

const { ScannerSession } = await import('../../src/scanner/scanner-session.js');
const { ScansStore } = await import('../../src/scanner/scans-store.js');

function quad(x: number, y = x): Quad {
  return {
    tl: { x, y },
    tr: { x: x + 100, y },
    bl: { x, y: y + 100 },
    br: { x: x + 100, y: y + 100 },
  };
}

function expectQuadCloseTo(actual: Quad | null, expected: Quad): void {
  expect(actual).not.toBeNull();
  for (const corner of ['tl', 'tr', 'bl', 'br'] as const) {
    expect(actual![corner].x).toBeCloseTo(expected[corner].x, 9);
    expect(actual![corner].y).toBeCloseTo(expected[corner].y, 9);
  }
}

const stream = { id: 'stream' } as unknown as MediaStream;
const canvas = { width: 1080, height: 1920 } as HTMLCanvasElement;

function fakeVideo(): HTMLVideoElement {
  return { srcObject: null, play: vi.fn().mockResolvedValue(undefined) } as unknown as HTMLVideoElement;
}

/** A store that records pages without IndexedDB, for the live-loop tests. */
function fakeStore() {
  return {
    appendPage: vi.fn().mockResolvedValue(0),
    finish: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
  };
}

let states: { state: StabilityState; quad: Quad | null }[];
const onStability = (state: StabilityState, q: Quad | null) => states.push({ state, quad: q });

/**
 * Runs the live loop until it has processed one more frame. The loop runs on
 * requestAnimationFrame and throttles itself to LIVE_PREVIEW_FPS, so this
 * steps the fake clock one rAF tick at a time until findQuad is called again.
 */
async function nextFrame(): Promise<void> {
  const seen = edges.findQuad.mock.calls.length;
  for (let i = 0; i < 100 && edges.findQuad.mock.calls.length === seen; i++) {
    await vi.advanceTimersByTimeAsync(16);
  }
  if (edges.findQuad.mock.calls.length === seen) throw new Error('the loop processed no frame');
  // Let processFrame (and any commitPage it starts) finish.
  await vi.advanceTimersByTimeAsync(0);
}

async function frames(n: number): Promise<void> {
  for (let i = 0; i < n; i++) await nextFrame();
}

/** Runs frames until the store holds `count` pages; ~10 s of frames at most. */
async function untilPages(store: ReturnType<typeof fakeStore>, count: number): Promise<void> {
  for (let i = 0; i < 60 && store.appendPage.mock.calls.length < count; i++) await nextFrame();
  expect(store.appendPage).toHaveBeenCalledTimes(count);
}

function detects(...quads: (Quad | null)[]): void {
  for (const q of quads) edges.findQuad.mockResolvedValueOnce({ quad: q, canvasW: 1080, canvasH: 1920, contourPts: 4 });
}

function detectsAlways(q: Quad | null): void {
  edges.findQuad.mockResolvedValue({ quad: q, canvasW: 1080, canvasH: 1920, contourPts: 4 });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
  states = [];
  camera.startCamera.mockResolvedValue({ stream, stop: camera.stopCamera });
  camera.captureFrame.mockReturnValue(canvas);
  edges.warpToFlat.mockResolvedValue(new Blob(['page'], { type: 'image/jpeg' }));
});

const live: InstanceType<typeof ScannerSession>[] = [];

afterEach(() => {
  // Stop every loop before its fake clock goes, so none runs into the next test.
  for (const session of live.splice(0)) session.stop();
  vi.useRealTimers();
  vi.resetAllMocks();
});

async function liveSession(store = fakeStore()) {
  const session = new ScannerSession('scan-1', store as unknown as InstanceType<typeof ScansStore>, { onStability });
  live.push(session);
  const video = fakeVideo();
  await session.attachVideo(video);
  return { session, store, video };
}

describe('ScannerSession corner smoothing', () => {
  it('passes the first detected quad through unchanged', async () => {
    detects(quad(0));
    await liveSession();

    await nextFrame();

    expect(states.at(-1)?.quad).toEqual(quad(0));
  });

  it('blends each new quad 30% into the previous smoothed one', async () => {
    detects(quad(0), quad(100), quad(100));
    await liveSession();

    await frames(3);

    // 0.7 * previous + 0.3 * new, on every coordinate of every corner.
    expectQuadCloseTo(states[0]!.quad, quad(0));
    expectQuadCloseTo(states[1]!.quad, quad(30));
    expectQuadCloseTo(states[2]!.quad, quad(51));
  });

  it('starts smoothing afresh after a frame with no quad', async () => {
    detects(quad(0), null, quad(100));
    await liveSession();

    await frames(3);

    expect(states.map((s) => s.quad)).toEqual([quad(0), null, quad(100)]);
  });
});

describe('ScannerSession auto-capture', () => {
  it('commits a page only once the quad has been stable', async () => {
    detectsAlways(quad(10));
    const { store } = await liveSession();

    for (let i = 0; i < 30 && !states.some((s) => s.state === 'stable'); i++) {
      await nextFrame();
      if (states.at(-1)?.state !== 'stable') expect(store.appendPage).not.toHaveBeenCalled();
    }

    expect(store.appendPage).toHaveBeenCalledTimes(1);
    expect(store.appendPage).toHaveBeenCalledWith('scan-1', expect.any(Blob), quad(10));
    expect(edges.warpToFlat).toHaveBeenCalledWith(canvas, quad(10));
  });

  it('does not capture again during the cooldown after a capture', async () => {
    detectsAlways(quad(10));
    const { store } = await liveSession();
    await untilPages(store, 1);
    const capturedAt = performance.now();

    // The cooldown is 3 s; stability alone would re-trigger after 1.5 s.
    while (performance.now() - capturedAt < 2900) {
      await nextFrame();
      expect(states.at(-1)?.state).toBe('searching');
    }

    expect(store.appendPage).toHaveBeenCalledTimes(1);
  });

  it('captures again once the cooldown is over and the quad is stable anew', async () => {
    detectsAlways(quad(10));
    const { store } = await liveSession();
    await untilPages(store, 1);
    const capturedAt = performance.now();

    await untilPages(store, 2);

    // 3 s of cooldown, then 1.5 s of stability counted from scratch.
    expect(performance.now() - capturedAt).toBeGreaterThanOrEqual(4500);
  });

  it('never captures with auto-capture off, even when stable', async () => {
    detectsAlways(quad(10));
    const { session, store } = await liveSession();
    session.setAutoCapture(false);

    await frames(15); // about 2.6 s, past the 1.5 s stability window

    expect(states.some((s) => s.state === 'stable')).toBe(true);
    expect(store.appendPage).not.toHaveBeenCalled();
    expect(edges.warpToFlat).not.toHaveBeenCalled();
  });

  it('never captures with no quad, however long the camera runs', async () => {
    detectsAlways(null);
    const { store } = await liveSession();

    await frames(15);

    expect(states.every((s) => s.state === 'searching')).toBe(true);
    expect(store.appendPage).not.toHaveBeenCalled();
  });
});

describe('ScannerSession.stop', () => {
  it('cancels the frame loop', async () => {
    detectsAlways(quad(10));
    const { session } = await liveSession();
    await nextFrame();
    const processed = edges.findQuad.mock.calls.length;

    session.stop();
    await vi.advanceTimersByTimeAsync(5000);

    expect(edges.findQuad).toHaveBeenCalledTimes(processed);
  });

  it('clears the video source and stops the camera', async () => {
    detectsAlways(quad(10));
    const { session, video } = await liveSession();
    expect(video.srcObject).toBe(stream);

    session.stop();

    expect(video.srcObject).toBeNull();
    expect(camera.stopCamera).toHaveBeenCalledTimes(1);
  });
});

describe('ScannerSession.commitPage', () => {
  beforeEach(() => {
    // IndexedDB (fake-indexeddb) needs real timers.
    vi.useRealTimers();
  });

  it('writes the flattened page and its corners to the ScansStore', async () => {
    const store = new ScansStore();
    await store.open();
    const onPageAdded = vi.fn();
    const session = await ScannerSession.start(store, { onPageAdded });

    await session.commitPage(canvas, quad(10));

    const pages = await store.getPages(session.scanId);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.ordinal).toBe(0);
    expect(pages[0]!.quad).toEqual(quad(10));
    expect(await pages[0]!.blob.text()).toBe('page');
    expect(onPageAdded).toHaveBeenCalledWith(0, expect.any(Blob));
    expect((await store.findInProgress())?.pageCount).toBe(1);
  });

  it('appends each later page at the next ordinal', async () => {
    const store = new ScansStore();
    await store.open();
    const session = await ScannerSession.start(store);

    await session.commitPage(canvas, quad(10));
    await session.commitPage(canvas, quad(20));

    const pages = await store.getPages(session.scanId);
    expect(pages.map((p) => [p.ordinal, p.quad.tl.x])).toEqual([[0, 10], [1, 20]]);
  });

  it('reports a failed flatten and writes nothing', async () => {
    const store = new ScansStore();
    await store.open();
    const onError = vi.fn();
    const session = await ScannerSession.start(store, { onError });
    const failure = new Error('warp failed');
    edges.warpToFlat.mockRejectedValueOnce(failure);

    await expect(session.commitPage(canvas, quad(10))).rejects.toBe(failure);

    expect(onError).toHaveBeenCalledWith(failure);
    expect(await store.getPages(session.scanId)).toEqual([]);
  });
});
