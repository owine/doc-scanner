import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { clearNudgeDismissal, nudgeDismissed, storeNudgeDismissal } from '../../src/ui/inbox/nudge.js';

const KEY = 'docscanner.passkeyNudgeDismissed';

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('passkey nudge dismissal', () => {
  it('is not dismissed on a fresh device', () => {
    expect(nudgeDismissed()).toBe(false);
  });

  it('stays dismissed once stored', () => {
    storeNudgeDismissal();

    expect(localStorage.getItem(KEY)).toBe('1');
    expect(nudgeDismissed()).toBe(true);
  });

  it('shows again once the dismissal is cleared', () => {
    storeNudgeDismissal();

    clearNudgeDismissal();

    expect(localStorage.getItem(KEY)).toBeNull();
    expect(nudgeDismissed()).toBe(false);
  });

  it('counts only the value it stores', () => {
    localStorage.setItem(KEY, 'true');

    expect(nudgeDismissed()).toBe(false);
  });
});

describe('passkey nudge dismissal with storage refused', () => {
  // Private browsing can throw on every access; none of it may reach the UI.
  beforeEach(() => {
    const refuse = () => {
      throw new DOMException('refused', 'SecurityError');
    };
    vi.stubGlobal('localStorage', { getItem: refuse, setItem: refuse, removeItem: refuse });
  });

  it('reads as not dismissed', () => {
    expect(nudgeDismissed()).toBe(false);
  });

  it('stores and clears without throwing', () => {
    expect(() => storeNudgeDismissal()).not.toThrow();
    expect(() => clearNudgeDismissal()).not.toThrow();
  });
});
