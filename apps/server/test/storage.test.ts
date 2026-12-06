// The storage report says whether the database survives a deploy.
import { describe, expect, it } from 'vitest';
import { config, storageInfo } from '../src/config';

describe('storage report', () => {
  it('reports where the data lives and makes no persistence claim off Render', () => {
    const s = storageInfo();
    expect(s.dataDir).toBe(config.DATA_DIR);
    expect(typeof s.separateVolume).toBe('boolean');
    if (!process.env.RENDER) {
      expect(s.host).toBeNull();
      expect(s.persistent).toBeNull();
      expect(s.warning).toBeNull();
    }
  });
});
