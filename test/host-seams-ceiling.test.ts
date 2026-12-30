import { describe, expect, it } from 'vitest';
import { REQUIRED_NET_BAR, runHostSeamsCeiling } from './fixtures/host-seams-ceiling.js';

/**
 * Zero-call ceiling per new host seam: both seams close in writing on the frozen artifacts
 * because their reachable upper bound is below the 16-net-win bar.
 */
describe('host seams zero-call ceiling', () => {
  it('reports one ceiling per seam, each below the 16-net bar, and closes them in writing', () => {
    const report = runHostSeamsCeiling();
    expect(report.bar).toBe(REQUIRED_NET_BAR);
    expect(report.seams.map((seam) => seam.seam)).toEqual(['semantic-authoring', 'conversation-feedback']);
    for (const seam of report.seams) {
      expect(seam.reachableUpperBound).toBeLessThan(REQUIRED_NET_BAR);
      expect(seam.clearsBar).toBe(false);
      expect(seam.verdict).toBe('closed-in-writing');
      expect(seam.reason.length).toBeGreaterThan(0);
      expect(seam.frozenFailures).toBeGreaterThanOrEqual(0);
    }
    expect(report.ok).toBe(true);
  });

  it('counts the frozen artifacts: 15 build scenarios and 2 adversarial refusal turns', () => {
    const [authoring, conversation] = runHostSeamsCeiling().seams;
    expect(authoring?.population).toBe(18);
    expect(authoring?.reachableUpperBound).toBe(15);
    expect(conversation?.population).toBe(21);
    expect(conversation?.reachableUpperBound).toBe(2);
  });

  it('turns a seam into a candidate only when the bar is low enough', () => {
    const low = runHostSeamsCeiling(10);
    expect(low.seams[0]?.clearsBar).toBe(true);
    expect(low.seams[0]?.verdict).toBe('candidate');
    expect(low.seams[1]?.clearsBar).toBe(false);
    expect(low.seams[1]?.verdict).toBe('closed-in-writing');
    expect(low.ok).toBe(true);
  });
});
