/**
 * Attributing published answers to published questions.
 *
 * The one interesting case is a question that appears twice. `How many singers do we have?` is in
 * the dev set twice over one graph with the same gold, so a lookup keyed on the text returns the
 * first prediction for both and silently drops the second — a board of 1,033 rows that reports
 * itself as 1,034. The queue is what makes the repeated question cost nothing, and the leftovers in
 * both directions are counted rather than discarded, because "we could not line up four rows" is a
 * fact about the reading.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attribute, loadPredictions, predictionsOf } from '../eval/text2sparql/reference.js';

const PREDICTION = { db_id: 'concert_singer', natural_language_question: 'How many singers?', predicted_sparql: 'SELECT * WHERE { ?s ?p ?o }' };
const PAIR = { kg: 'concert_singer', question: 'How many singers?', index: 1 };

describe('predictionsOf', () => {
  it('lower-cases the graph so a case disagreement is not a lost row', () => {
    expect(predictionsOf([{ ...PREDICTION, db_id: 'cre_Doc_Template_Mgt' }])[0]?.kg).toBe('cre_doc_template_mgt');
  });

  it('refuses a file that is not a list of rows', () => {
    expect(() => predictionsOf({ rows: [PREDICTION] })).toThrow('not an array of rows');
  });

  it('names the position of every malformed row', () => {
    expect(() => predictionsOf([PREDICTION, 7])).toThrow('prediction 2: not an object');
    expect(() => predictionsOf([{ ...PREDICTION, db_id: '' }])).toThrow('prediction 1: db_id is not a name');
    expect(() => predictionsOf([{ ...PREDICTION, natural_language_question: '' }])).toThrow(
      'prediction 1: natural_language_question is not a question',
    );
    expect(() => predictionsOf([{ ...PREDICTION, predicted_sparql: null }])).toThrow(
      'prediction 1: predicted_sparql is not a string',
    );
  });

  it('reads the file on disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'predictions-'));
    const path = join(dir, 'predictions.json');
    writeFileSync(path, JSON.stringify([PREDICTION]));
    expect(loadPredictions(path)).toHaveLength(1);
  });
});

describe('attribute', () => {
  it('pairs a question with its answer', () => {
    const found = attribute([PAIR], predictionsOf([PREDICTION]));
    expect(found.matched).toHaveLength(1);
    expect(found.matched[0]?.prediction.query).toBe(PREDICTION.predicted_sparql);
  });

  it('consumes a repeated question in order rather than answering it twice with one', () => {
    const second = { ...PREDICTION, predicted_sparql: 'SELECT ?n WHERE { ?s a :singer }' };
    const found = attribute(
      [PAIR, { ...PAIR, index: 2 }],
      predictionsOf([PREDICTION, second]),
    );
    expect(found.matched.map((item) => item.prediction.query)).toEqual([PREDICTION.predicted_sparql, second.predicted_sparql]);
    expect(found.pairsWithoutPrediction).toBe(0);
    expect(found.predictionsWithoutPair).toBe(0);
  });

  it('counts a question with no answer and an answer with no question', () => {
    const found = attribute(
      [PAIR, { ...PAIR, question: 'Another one', index: 2 }],
      predictionsOf([PREDICTION, { ...PREDICTION, natural_language_question: 'Extra' }]),
    );
    expect(found.matched).toHaveLength(1);
    expect(found.pairsWithoutPrediction).toBe(1);
    expect(found.predictionsWithoutPair).toBe(1);
  });

  it('matches a graph name written in another case', () => {
    const found = attribute(
      [{ kg: 'cre_Doc_Template_Mgt', question: PREDICTION.natural_language_question, index: 1 }],
      predictionsOf([{ ...PREDICTION, db_id: 'cre_doc_template_mgt' }]),
    );
    expect(found.matched).toHaveLength(1);
  });

  it('ignores whitespace around the question, which the file pads', () => {
    const found = attribute([{ ...PAIR, question: `  ${PREDICTION.natural_language_question}  ` }], predictionsOf([PREDICTION]));
    expect(found.matched).toHaveLength(1);
  });
});
