import { describe, expect, it } from 'vitest';

import {
  planSceneSplit,
  planSceneSplitIntoParts,
  reflowSceneRows,
} from '@/lib/maintenance/split-overloaded-scene';

const text = (id: string, top: number, height: number) => ({
  id,
  type: 'text',
  left: 60,
  top,
  width: 880,
  height,
  content: '<p>row</p>',
});

const document = {
  outline: {
    outlines: [
      { id: 'o1', title: 'Dense slide', order: 2, type: 'slide' },
    ],
  },
  scenes: [
    {
      id: 's1',
      type: 'slide',
      outlineId: 'o1',
      order: 2,
      content: {
        canvas: {
          viewportSize: 1000,
          viewportRatio: 0.5625,
          elements: [
            text('t1', 40, 30),
            text('t2', 80, 180),
            text('t3', 270, 180),
            text('t4', 460, 180),
          ],
        },
      },
    },
  ],
};

describe('overloaded slide splitting', () => {
  it('reflows stacked rows when the content fits one canvas', () => {
    const scene = document.scenes[0] as Record<string, unknown>;
    const packed = reflowSceneRows(scene);
    // The four rows (570px + gaps) exceed the 506px body band.
    expect(packed).toBeNull();
  });

  it('partitions a very dense slide into more than two fitting parts', () => {
    const rows = Array.from({ length: 21 }, (_, i) => text(`t${i}`, 40 + i * 55, 53));
    const dense = {
      outline: { outlines: [{ id: 'dense', title: 'Dense', order: 4, type: 'slide' }] },
      scenes: [
        {
          id: 'dense-1',
          type: 'slide',
          outlineId: 'dense',
          order: 4,
          content: {
            canvas: { viewportSize: 1000, viewportRatio: 0.5625, elements: rows },
          },
        },
      ],
    };
    const plan = planSceneSplitIntoParts(dense as never, 'dense-1');
    expect(plan).not.toBeNull();
    expect(plan!.continuations.length).toBeGreaterThan(1);
    expect(plan!.continuationOutlines).toHaveLength(plan!.continuations.length);
    const ids = new Set([
      ...(plan!.scene.content as { canvas: { elements: Array<{ id: string }> } }).canvas.elements,
      ...plan!.continuations.flatMap(
        (scene) => (scene.content as { canvas: { elements: Array<{ id: string }> } }).canvas.elements,
      ),
    ].map((element) => element.id));
    expect(ids.size).toBe(21);
    for (const scene of [plan!.scene, ...plan!.continuations]) {
      const elements = (scene.content as { canvas: { elements: Array<{ top: number; height: number }> } }).canvas.elements;
      const bottom = elements.reduce((max, el) => Math.max(max, el.top + el.height), 0);
      expect(bottom).toBeLessThanOrEqual(562);
    }
  });

  it('splits a dense slide into two with a fresh outline', () => {
    const plan = planSceneSplit(document as never, 's1');
    expect(plan).not.toBeNull();
    const first = plan!.scene.content as { canvas: { elements: Array<{ id: string }> } };
    const second = plan!.continuation.content as { canvas: { elements: Array<{ id: string }> } };
    const ids = new Set([...first.canvas.elements, ...second.canvas.elements].map((e) => e.id));
    expect(ids.size).toBe(4);
    expect(plan!.continuationOutline.title).toBe('Dense slide (continued)');
    expect(plan!.continuation.order).toBeGreaterThan(2);
  });
});
