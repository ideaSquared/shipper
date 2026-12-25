import { describe, expect, it } from 'vitest';
import { newestVersions } from '../src/version.ts';

describe('newestVersions', () => {
  it('orders by semantic version, a stable version above its pre-releases', () => {
    expect(newestVersions(['v1.0.0-alpha.2', 'v1.0.0-beta.10', 'v1.0.0', 'v1.0.0-beta.9', 'v1.10.0', 'v1.9.3', 'v1.0.0-beta'])).toEqual([
      'v1.10.0',
      'v1.9.3',
      'v1.0.0',
      'v1.0.0-beta.10',
      'v1.0.0-beta.9',
      'v1.0.0-beta',
      'v1.0.0-alpha.2',
    ]);
  });

  it('leaves out tags that are not versions', () => {
    expect(newestVersions(['last-mit-release', 'v1', 'v1.2.3'])).toEqual(['v1.2.3']);
  });
});
