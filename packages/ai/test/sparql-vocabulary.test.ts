/**
 * The repair of a name the graph does not hold, against the vocabulary it does.
 *
 * The fixtures are the materialised graphs' own vocabularies — `concert_singer`, `poker_player` and
 * `student_transcripts_tracking` — printed by querying the triples, not written from memory. Each
 * "refused" case is a statement shape the archive produced where the repair would have been wrong:
 * a property losing the fragment that makes it a property, a column name three tables share, a
 * datatype on another host.
 */
import { describe, expect, it } from 'vitest';
import { repairVocabulary } from '../src/sparql-vocabulary.js';

const BASE = 'http://valuenet/ontop/';

/** `concert_singer`, read from its 200-ish triples: four classes and every property of each. */
const CONCERT = [
  `${BASE}concert`,
  `${BASE}singer`,
  `${BASE}singer_in_concert`,
  `${BASE}stadium`,
  `${BASE}concert#concert_id`,
  `${BASE}concert#concert_name`,
  `${BASE}concert#ref-stadium_id`,
  `${BASE}concert#stadium_id`,
  `${BASE}concert#theme`,
  `${BASE}concert#year`,
  `${BASE}singer#age`,
  `${BASE}singer#country`,
  `${BASE}singer#name`,
  `${BASE}singer#singer_id`,
  `${BASE}stadium#capacity`,
  `${BASE}stadium#stadium_id`,
  'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
];

/** `student_transcripts_tracking`: the graph where three different tables hold a `course_id`. */
const TRANSCRIPTS = [
  `${BASE}courses`,
  `${BASE}sections`,
  `${BASE}semesters`,
  `${BASE}student_enrolment`,
  `${BASE}degree_programs`,
  `${BASE}courses#course_id`,
  `${BASE}courses#course_name`,
  `${BASE}courses#course_description`,
  `${BASE}sections#course_id`,
  `${BASE}sections#section_name`,
  `${BASE}semesters#semester_name`,
  `${BASE}semesters#semester_id`,
  `${BASE}student_enrolment#ref-semester_id`,
  `${BASE}student_enrolment#ref-degree_program_id`,
  `${BASE}degree_programs#degree_summary_name`,
  `${BASE}degree_programs#ref-department_id`,
];

describe('repairVocabulary', () => {
  it('drops the fragment a class does not have, in the shape the arm actually wrote', () => {
    // Index 24, verbatim: the model declared `concert#` as a namespace and then `c:concert`.
    const measured =
      `PREFIX c: <${BASE}concert#> PREFIX s: <${BASE}stadium#> SELECT ?stadium `
      + '(COUNT(?concert) AS ?count) WHERE { ?concert a c:concert . ?concert c:ref-stadium_id ?stadium . '
      + `?stadium a s:stadium . } GROUP BY ?stadium`;
    const repair = repairVocabulary(measured, CONCERT);
    expect(repair?.renamed).toEqual([
      { from: `${BASE}concert#concert`, to: `${BASE}concert` },
      { from: `${BASE}stadium#stadium`, to: `${BASE}stadium` },
    ]);
    expect(repair?.query).toBe(
      `PREFIX c: <${BASE}concert#> PREFIX s: <${BASE}stadium#> SELECT ?stadium `
      + `(COUNT(?concert) AS ?count) WHERE { ?concert a <${BASE}concert> . `
      // `c:ref-stadium_id` resolves to a property the graph holds, so it is left as the model wrote
      // it: the repair edits the names that are wrong and nothing else.
      + `?concert c:ref-stadium_id ?stadium . ?stadium a <${BASE}stadium> . } GROUP BY ?stadium`,
    );
  });

  it('leaves a property alone, because its fragment is not the name of its head', () => {
    const query = `SELECT ?s WHERE { ?s <${BASE}concert#ref-stadium_id> ?o }`;
    expect(repairVocabulary(query, CONCERT)).toBeUndefined();
  });

  it('adds the fragment a table-level IRI is missing', () => {
    // Index 513: `PREFIX st: <…/>` then `st:course_name`, while the property is `courses#course_name`.
    const query = `PREFIX st: <${BASE}> SELECT ?d WHERE { ?c st:course_name "math" ; st:course_description ?d }`;
    expect(repairVocabulary(query, TRANSCRIPTS)?.renamed).toEqual([
      { from: `${BASE}course_name`, to: `${BASE}courses#course_name` },
      { from: `${BASE}course_description`, to: `${BASE}courses#course_description` },
    ]);
  });

  it('restores a property whose owner is the wrong table', () => {
    const query = `SELECT ?s WHERE { ?s <${BASE}semester#ref-semester_id> ?o }`;
    expect(repairVocabulary(query, TRANSCRIPTS)?.renamed).toEqual([
      { from: `${BASE}semester#ref-semester_id`, to: `${BASE}student_enrolment#ref-semester_id` },
    ]);
  });

  it('refuses a name three tables carry, because picking one would invent the join', () => {
    const query = `SELECT ?s WHERE { ?s <${BASE}course_id> ?o }`;
    expect(repairVocabulary(query, TRANSCRIPTS)).toBeUndefined();
  });

  it('refuses a name on another host, so a datatype is never rewritten into a column', () => {
    const query = `SELECT ?s WHERE { ?s <${BASE}singer#age> ?age . FILTER(?age > "1"^^<http://www.w3.org/2001/XMLSchema#integer>) }`;
    expect(repairVocabulary(query, CONCERT)).toBeUndefined();
  });

  it('refuses a table-level IRI that is itself a class of the graph', () => {
    const query = `SELECT ?s WHERE { ?s a <${BASE}concert> }`;
    expect(repairVocabulary(query, CONCERT)).toBeUndefined();
  });

  it('does not rewrite a namespace in a prefix declaration', () => {
    const query = `PREFIX c: <${BASE}concert#> SELECT ?s WHERE { ?s a c:concert }`;
    const repair = repairVocabulary(query, CONCERT);
    // The declaration keeps `concert#`; only the name in the body is rewritten.
    expect(repair?.query.startsWith(`PREFIX c: <${BASE}concert#>`)).toBe(true);
    expect(repair?.query.endsWith(`?s a <${BASE}concert> }`)).toBe(true);
  });

  it('does not rewrite an undeclared prefix, because it cannot say what name was meant', () => {
    expect(repairVocabulary('SELECT ?s WHERE { ?s x:concert ?o }', CONCERT)).toBeUndefined();
  });

  it('resolves an escaped separator before deciding, so a real property is left as written', () => {
    const query = `PREFIX : <${BASE}> SELECT ?c WHERE { ?singer :singer\\#country ?c }`;
    expect(repairVocabulary(query, CONCERT)).toBeUndefined();
  });

  it('returns nothing to say when the statement names only what the graph holds', () => {
    const query = `SELECT ?c WHERE { ?s a <${BASE}singer> ; <${BASE}singer#country> ?c }`;
    expect(repairVocabulary(query, CONCERT)).toBeUndefined();
  });

  it('returns nothing for an empty vocabulary rather than rewriting against nothing', () => {
    expect(repairVocabulary(`SELECT ?s WHERE { ?s a <${BASE}concert#concert> }`, [])).toBeUndefined();
  });

  it('keeps a literal`s text intact, even when it holds a name and a comment', () => {
    const query = `SELECT ?s WHERE { ?s <${BASE}singer#name> "<${BASE}concert#concert> # not a comment" }`;
    expect(repairVocabulary(query, CONCERT)).toBeUndefined();
  });

  it('reports each rewrite once however many times the name is used', () => {
    const query = `PREFIX s: <${BASE}singer#> SELECT ?a ?b WHERE { ?a a s:singer }`;
    expect(repairVocabulary(query, CONCERT)?.renamed).toHaveLength(1);
  });

  it('applies every splice, including one before a name that grows', () => {
    const query = `SELECT ?x WHERE { ?x a <${BASE}singer#singer> . ?x <${BASE}country> ?c }`;
    const repair = repairVocabulary(query, CONCERT);
    expect(repair?.query).toBe(
      `SELECT ?x WHERE { ?x a <${BASE}singer> . ?x <${BASE}singer#country> ?c }`,
    );
  });
});
