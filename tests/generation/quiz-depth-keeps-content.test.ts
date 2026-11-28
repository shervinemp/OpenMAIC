import { describe, expect, it } from 'vitest';

import { generateSceneContent } from '@openmaic/generation';
import type { SceneOutline } from '@/lib/types/generation';
import type { AICallFn } from '@/lib/generation/pipeline-types';

/**
 * A depth finding is a quality signal, not missing content. When the model
 * never reaches the citation floor, rejecting the quiz made the outer job
 * retry the same outline forever; the usable questions must still ship and
 * the finding is recorded for QA instead.
 */
const outline: SceneOutline = {
  id: 'quiz-depth',
  type: 'quiz',
  title: 'Water cycle checkpoint',
  description: 'Check understanding of evaporation and condensation.',
  keyPoints: ['evaporation', 'condensation'],
  order: 1,
  lessonId: 'lesson-1',
  quizConfig: { questionCount: 2, difficulty: 'medium', questionTypes: ['single'] },
};

const questions = [
  {
    id: 'q1',
    type: 'single',
    question: 'What happens during evaporation?',
    concepts: ['evaporation'],
    options: [
      { value: 'A', label: 'Liquid water becomes vapor', rationale: 'It leaves the liquid.' },
      { value: 'B', label: 'Vapor becomes liquid', rationale: 'That is condensation.' },
    ],
    answer: ['A'],
    analysis: 'Evaporation turns liquid water into vapor. [source p.1]',
    points: 10,
  },
  {
    id: 'q2',
    type: 'single',
    question: 'What happens during condensation?',
    concepts: ['condensation'],
    options: [
      { value: 'A', label: 'Vapor becomes liquid droplets', rationale: 'It forms clouds.' },
      { value: 'B', label: 'Liquid water becomes vapor', rationale: 'That is evaporation.' },
    ],
    answer: ['A'],
    analysis: 'Condensation turns vapor into liquid droplets.',
    points: 10,
  },
];

const retrievalContext = [
  '--- [source p.1] ---',
  'Evaporation turns liquid water into vapor and moves it into the atmosphere.',
  '--- [source p.2] ---',
  'Condensation turns vapor into liquid droplets and forms clouds.',
].join('\n');

describe('quiz depth contract failure fallback', () => {
  it('keeps usable questions when the citation floor is never met', async () => {
    const aiCall: AICallFn = async () => JSON.stringify(questions);
    const result = await generateSceneContent(outline, aiCall, { retrievalContext });
    expect(result).not.toBeNull();
    const produced = (result as { questions: unknown[] }).questions;
    expect(produced).toHaveLength(2);
  });
});
