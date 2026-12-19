import { describe, expect, it } from 'vitest';
import { usesNativeAdapter } from './claude-native.js';

describe('terminal adapter routing', () => {
  it('keeps Claude Code on its native status-line hook', () => {
    expect(usesNativeAdapter('claude')).toBe(true);
    expect(usesNativeAdapter('/usr/local/bin/claude')).toBe(true);
  });

  it('keeps Codex and Antigravity CLI on the PTY renderer', () => {
    expect(usesNativeAdapter('codex')).toBe(false);
    expect(usesNativeAdapter('agy')).toBe(false);
  });
});
