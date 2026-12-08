import { describe, expect, it } from 'vitest';
import type { GraphSchema } from '@agentix-e/nl2charts-spec';
import { foldValue } from '@agentix-e/nl2charts-spec';
import { columnKey, relinkCypherLiterals } from '../src/graph-link.js';
import type { ValueOwners } from '../src/graph-link.js';

/**
 * The cinema graph, declared the way its fixture declares it.
 *
 * `Actor` and `Director` are the two labels that share the concept "a person", which is what makes
 * a name ambiguous to a model and unambiguous to the store: they are told apart only by the column
 * the name sits in (`stageName` against `fullName`) and by where `bornIn` runs.
 */
const SCHEMA: GraphSchema = {
  name: 'cinema',
  labels: ['Film', 'Director', 'Studio', 'Country', 'Actor'],
  relationshipTypes: ['directed', 'actedIn', 'filmedIn', 'bornIn', 'producedBy'],
  properties: [
    { name: 'code', numeric: true },
    { name: 'title', numeric: false, labels: ['Film'] },
    { name: 'budget', numeric: true, labels: ['Film'] },
    { name: 'runtime', numeric: true, labels: ['Film'] },
    { name: 'fullName', numeric: false, labels: ['Director'] },
    { name: 'stageName', numeric: false, labels: ['Actor'] },
    { name: 'birthYear', numeric: true, labels: ['Director', 'Actor'] },
    { name: 'debutYear', numeric: true, labels: ['Actor'] },
    { name: 'name', numeric: false, labels: ['Country'] },
  ],
  relationshipEnds: [
    { type: 'directed', from: 'Director', to: 'Film' },
    { type: 'actedIn', from: 'Actor', to: 'Film' },
    { type: 'filmedIn', from: 'Film', to: 'Country' },
    { type: 'bornIn', from: 'Actor', to: 'Country' },
    { type: 'bornIn', from: 'Director', to: 'Country' },
    { type: 'producedBy', from: 'Film', to: 'Studio' },
  ],
};

/** The store's answer, built by hand so each test changes exactly one fact about it. */
function owners(entries: Record<string, readonly [string, string][]>, capped: readonly string[] = []): ValueOwners {
  const spelled = new Map<string, string[]>();
  for (const value of Object.keys(entries)) {
    const key = foldValue(value);
    spelled.set(key, [...(spelled.get(key) ?? []), value]);
  }
  return {
    at: new Map(Object.entries(entries).map(([value, places]) => [value, places.map(([label, property]) => ({ label, property }))])),
    spelled,
    capped: new Set(capped),
  };
}

/** The store as the cinema fixture has it, for the questions that should be relinked. */
const CINEMA = owners({
  'Mira Kestrel': [['Director', 'fullName']],
  'Hana Okada': [['Actor', 'stageName']],
  'Ruth Calder': [['Actor', 'stageName'], ['Director', 'fullName']],
  Iceland: [['Country', 'name']],
});

describe('relinkCypherLiterals — a constant the store does not hold under the label it was given', () => {
  it('moves a name to the label whose column holds it, and names both halves of the move', () => {
    // The measured shape: `hop-kestrel-birthplace-films`, wrong in fifteen of fifteen samples.
    // Mira Kestrel is a director, `Director` has no `stageName`, and `bornIn` is declared from both
    // labels — so every part of the statement stays legal once the label is the one the store has.
    const relinked = relinkCypherLiterals(
      "MATCH (`a`:`Actor`)-[:`bornIn`]->(`c`:`Country`), (`f`:`Film`)-[:`filmedIn`]->(`c`) " +
        "WHERE `a`.`stageName` = 'Mira Kestrel' RETURN `f`.`title`",
      SCHEMA,
      CINEMA,
    );
    expect(relinked?.query).toBe(
      "MATCH (`a`:`Director`)-[:`bornIn`]->(`c`:`Country`), (`f`:`Film`)-[:`filmedIn`]->(`c`) " +
        "WHERE `a`.`fullName` = 'Mira Kestrel' RETURN `f`.`title`",
    );
    expect(relinked?.relinked).toEqual(['Mira Kestrel Actor.stageName to Director.fullName']);
  });

  it('leaves a constant the store already holds there alone', () => {
    // Nothing to report, and `undefined` rather than the unchanged string: a rewrite that reported
    // itself on every query would make its own effect unmeasurable.
    expect(
      relinkCypherLiterals("MATCH (a:Actor)-[:bornIn]->(c:Country) WHERE a.stageName = 'Hana Okada' RETURN c.name", SCHEMA, CINEMA),
    ).toBeUndefined();
  });

  it('refuses a value two labels hold, because that value names no one entity', () => {
    // Ruth Calder is both an actor and a director. Relinking her to whichever label the map happened
    // to list first would be picking one at random — and a question about her films has two true
    // answers, so the statement's own label is the only one that can be trusted.
    expect(
      relinkCypherLiterals("MATCH (a:Actor)-[:actedIn]->(f:Film) WHERE a.stageName = 'Ruth Calder' RETURN f.title", SCHEMA, CINEMA),
    ).toBeUndefined();
  });

  it('refuses a value the store holds nowhere, which is a question about something it does not have', () => {
    expect(
      relinkCypherLiterals("MATCH (a:Actor)-[:bornIn]->(c:Country) WHERE a.stageName = 'Nobody Atall' RETURN c.name", SCHEMA, CINEMA),
    ).toBeUndefined();
  });

  it('refuses when the column the statement named was only partly read', () => {
    // "Not in Actor.stageName" is a fact about a whole column. A capped scan did not look, so its
    // silence is not evidence — and a repair that took it as evidence would move a constant out of
    // the column that holds it whenever the value sorted past the cap.
    expect(
      relinkCypherLiterals(
        "MATCH (a:Actor)-[:bornIn]->(c:Country) WHERE a.stageName = 'Mira Kestrel' RETURN c.name",
        SCHEMA,
        owners({ 'Mira Kestrel': [['Director', 'fullName']] }, ['Actor.stageName']),
      ),
    ).toBeUndefined();
  });

  it('refuses when the only candidate column was only partly read', () => {
    // The other half of the same rule: a truncated `Director.fullName` could hold a second
    // `Mira Kestrel` and could also not, so it is one candidate of unknown rank rather than one.
    expect(
      relinkCypherLiterals(
        "MATCH (a:Actor)-[:bornIn]->(c:Country) WHERE a.stageName = 'Mira Kestrel' RETURN c.name",
        SCHEMA,
        owners({ 'Mira Kestrel': [['Director', 'fullName']] }, ['Director.fullName']),
      ),
    ).toBeUndefined();
  });

  it('refuses a swap that would leave the statement reading a column the new label does not have', () => {
    // `debutYear` is an `Actor` column. Moving the variable to `Director` would trade an empty answer
    // for a binder error, which is worse for the reader and not what the question asked.
    expect(
      relinkCypherLiterals(
        "MATCH (a:Actor)-[:bornIn]->(c:Country) WHERE a.stageName = 'Mira Kestrel' RETURN a.debutYear",
        SCHEMA,
        CINEMA,
      ),
    ).toBeUndefined();
  });

  it('refuses a swap that would leave the variable in a relationship the new label is not declared in', () => {
    // The other half of "it still has to bind": `producedBy` runs from a film to a studio, so no
    // `Director` can take part in it, and the statement would stop being executable at all.
    expect(
      relinkCypherLiterals(
        "MATCH (a:Actor)-[:producedBy]->(f:Film) WHERE a.stageName = 'Mira Kestrel' RETURN f.title",
        SCHEMA,
        CINEMA,
      ),
    ).toBeUndefined();
  });

  it('refuses when the same column is read twice, because only the constraint would move', () => {
    // Half a rename: the constraint would say `fullName` and the projection would still say
    // `stageName`, which binds on `Actor` and not on `Director`. One edit cannot fix both, so the
    // repair makes neither.
    expect(
      relinkCypherLiterals(
        "MATCH (a:Actor)-[:bornIn]->(c:Country) WHERE a.stageName = 'Mira Kestrel' RETURN a.stageName",
        SCHEMA,
        CINEMA,
      ),
    ).toBeUndefined();
  });

  it('relinks every place the statement gives the variable its label', () => {
    // A statement may open the same variable in two patterns; both are the same claim, so both move.
    const relinked = relinkCypherLiterals(
      "MATCH (a:Actor)-[:bornIn]->(c:Country), (a:Actor) WHERE a.stageName = 'Mira Kestrel' RETURN c.name",
      SCHEMA,
      CINEMA,
    );
    expect(relinked?.query).toBe(
      "MATCH (a:Director)-[:bornIn]->(c:Country), (a:Director) WHERE a.fullName = 'Mira Kestrel' RETURN c.name",
    );
  });

  it('leaves a variable whose label the statement never states alone', () => {
    // No label means no label can be wrong. A pattern that labels `a` elsewhere is read by the same
    // table the arrow repair uses, so this is only the case where nothing states it at all.
    expect(
      relinkCypherLiterals("MATCH (a)-[:bornIn]->(c:Country) WHERE a.stageName = 'Mira Kestrel' RETURN c.name", SCHEMA, CINEMA),
    ).toBeUndefined();
  });

  it('reads a constraint that appears inside a string literal as data', () => {
    // The literal is the question's text (`browserUsed = 'a.stageName = "Mira Kestrel"'` is
    // contrived, but a comment column holding a fragment of Cypher is not), and editing inside it
    // would change what the statement compares against.
    expect(
      relinkCypherLiterals(
        "MATCH (a:Actor)-[:bornIn]->(c:Country) WHERE c.name = 'a.stageName = Mira Kestrel' RETURN c.name",
        SCHEMA,
        CINEMA,
      ),
    ).toBeUndefined();
  });

  it('leaves an inequality alone, because it does not name an entity', () => {
    // `<> 'Mira Kestrel'` asks for everything that is not her, which is a true question about a
    // value in any column; there is no entity to relocate.
    expect(
      relinkCypherLiterals("MATCH (a:Actor)-[:bornIn]->(c:Country) WHERE a.stageName <> 'Mira Kestrel' RETURN c.name", SCHEMA, CINEMA),
    ).toBeUndefined();
  });

  it('leaves a numeric literal alone, because almost every column holds numbers', () => {
    expect(
      relinkCypherLiterals('MATCH (d:Director)-[:directed]->(f:Film) WHERE d.birthYear = 1961 RETURN f.title', SCHEMA, CINEMA),
    ).toBeUndefined();
  });

  it('refuses a schema that does not say where its relationship types run', () => {
    // Without `relationshipEnds` nothing can be checked about the pattern the variable sits in, and
    // a repair that skipped the check would be asserting a fact it never read.
    const noEnds: GraphSchema = { ...SCHEMA, relationshipEnds: undefined };
    expect(
      relinkCypherLiterals("MATCH (a:Actor)-[:bornIn]->(c:Country) WHERE a.stageName = 'Mira Kestrel' RETURN c.name", noEnds, CINEMA),
    ).toBeUndefined();
  });

  it('refuses a label the schema does not declare, even if the index mentions it', () => {
    // The index is built from a store; the schema is what the pipeline promised to honour. A value
    // found under a label the schema never declared is a store the schema does not describe.
    expect(
      relinkCypherLiterals(
        "MATCH (a:Actor)-[:bornIn]->(c:Country) WHERE a.stageName = 'Mira Kestrel' RETURN c.name",
        SCHEMA,
        owners({ 'Mira Kestrel': [['Screenwriter', 'penName']] }),
      ),
    ).toBeUndefined();
  });

  it('names a column the way the index does, so a caller can mark exactly the scans it capped', () => {
    expect(columnKey('Actor', 'stageName')).toBe('Actor.stageName');
    expect(columnKey('Film', 'title')).toBe('Film.title');
  });
});

/**
 * The second half of the same fact: how the store spells it.
 *
 * A relink answers "the store holds this value somewhere else"; this answers "the store holds this
 * value, spelled differently". Round 314's reading is why it exists: 26 of the 92 `nba` questions
 * that did not pass bound a constant differing from the human query only in case
 * (`'Shooting Guard'` against `'shooting guard'`), and a query that compares a value the store does
 * not spell that way returns nothing — which the pipeline then refuses as an empty answer.
 */
describe('relinkCypherLiterals — the store\'s spelling of a constant it does hold', () => {
  const STORE = owners({
    'shooting guard': [['Position', 'name']],
    'power forward': [['Position', 'name']],
  });
  const POSITION: GraphSchema = {
    name: 'nba',
    labels: ['Player', 'Position'],
    relationshipTypes: ['playsPosition'],
    relationshipEnds: [{ type: 'playsPosition', from: 'Player', to: 'Position' }],
    properties: [
      { name: 'name', numeric: false, labels: ['Player', 'Position'] },
      { name: 'position', numeric: false, labels: ['Player'] },
    ],
  };

  it('rewrites the constant in the store\'s spelling and says which one it wrote', () => {
    const recased = relinkCypherLiterals(
      "MATCH (p:Player)-[:playsPosition]->(pos:Position) WHERE pos.name = 'Shooting Guard' RETURN p.name",
      POSITION,
      STORE,
    );
    expect(recased?.query).toBe(
      "MATCH (p:Player)-[:playsPosition]->(pos:Position) WHERE pos.name = 'shooting guard' RETURN p.name",
    );
    expect(recased?.recased).toEqual(["'Shooting Guard' to 'shooting guard' in Position.name"]);
    // Nothing moved, so nothing is reported as moved: the two claims stay separable.
    expect(recased?.relinked).toEqual([]);
  });

  it('keeps the statement\'s own quote style, because a statement is consistent within itself', () => {
    const recased = relinkCypherLiterals(
      'MATCH (p:Player)-[:playsPosition]->(pos:Position) WHERE pos.name = "Power Forward" RETURN p.name',
      POSITION,
      STORE,
    );
    expect(recased?.query).toContain('pos.name = "power forward"');
  });

  it('refuses two spellings under one fold, because those are two values', () => {
    // 'Apple' and 'apple' can both be in a column, and a repair that wrote one of them where the
    // question said the other would be choosing an answer rather than finding one.
    const ambiguous = owners({ Apple: [['Position', 'name']], apple: [['Position', 'name']] });
    expect(
      relinkCypherLiterals(
        "MATCH (p:Player)-[:playsPosition]->(pos:Position) WHERE pos.name = 'APPLE' RETURN p.name",
        POSITION,
        ambiguous,
      ),
    ).toBeUndefined();
  });

  it('refuses when the folded value lives in another column, because rewriting the text would change nothing', () => {
    // The constant is not in the column the statement compares it with. Recasing it there would be an
    // edit with no effect, and an edit with no effect is indistinguishable from a repair that failed.
    const elsewhere = owners({ 'shooting guard': [['Player', 'position']] });
    expect(
      relinkCypherLiterals(
        "MATCH (p:Player)-[:playsPosition]->(pos:Position) WHERE pos.name = 'Shooting Guard' RETURN p.name",
        POSITION,
        elsewhere,
      ),
    ).toBeUndefined();
  });

  it('leaves a value whose spelling is already the store\'s alone', () => {
    expect(
      relinkCypherLiterals(
        "MATCH (p:Player)-[:playsPosition]->(pos:Position) WHERE pos.name = 'shooting guard' RETURN p.name",
        POSITION,
        STORE,
      ),
    ).toBeUndefined();
  });

  it('refuses when any column was only partly read, for the same reason the relink does', () => {
    // A folded match found in a whole column can still be one of two spellings in a column nobody
    // finished reading.
    expect(
      relinkCypherLiterals(
        "MATCH (p:Player)-[:playsPosition]->(pos:Position) WHERE pos.name = 'Shooting Guard' RETURN p.name",
        POSITION,
        owners({ 'shooting guard': [['Position', 'name']] }, ['Player.position']),
      ),
    ).toBeUndefined();
  });

  it('compares the decoded text, so an escaped quote is the same constant rather than a different one', () => {
    // `L\'Équipe` and `L'Équipe` are one award. Before decoding, the index lookup failed and the
    // constant read as a value the store does not have — the wrong defect, and one that would have
    // sent a reader to the prompt's escaping instead of to the value.
    const awards = owners({ "L'Équipe Champion of Champions": [['Award', 'name']] });
    const schema: GraphSchema = {
      name: 'nba',
      labels: ['Player', 'Award'],
      relationshipTypes: ['receivesAward'],
      relationshipEnds: [{ type: 'receivesAward', from: 'Player', to: 'Award' }],
      properties: [{ name: 'name', numeric: false, labels: ['Player', 'Award'] }],
    };
    expect(
      relinkCypherLiterals(
        "MATCH (a:Award) WHERE a.name = 'L\\'Équipe Champion of Champions' RETURN a.name",
        schema,
        awards,
      ),
    ).toBeUndefined();
  });

  it('writes the store\'s spelling back escaped, in the statement\'s own quote style', () => {
    // Accents fold with case (`É` lowercases to `é`); a store value that drops the accent is a
    // different value, which is the boundary this test stays inside on purpose.
    const awards = owners({ "l'équipe": [['Award', 'name']] });
    const schema: GraphSchema = {
      name: 'nba',
      labels: ['Award'],
      relationshipTypes: [],
      properties: [{ name: 'name', numeric: false, labels: ['Award'] }],
    };
    const recased = relinkCypherLiterals("MATCH (a:Award) WHERE a.name = 'L\\'ÉQUIPE' RETURN a.name", schema, awards);
    expect(recased?.query).toBe("MATCH (a:Award) WHERE a.name = 'l\\'équipe' RETURN a.name");
  });

  it('rewrites a constant written inside the block that declares its variable', () => {
    // The shape eight of round 315's nine respelled constants have: the label and the value are both
    // inside the `EXISTS`, so the statement states everything needed to respell the value — and the
    // first version refused the whole statement because it opened a subquery.
    const recased = relinkCypherLiterals(
      "MATCH (p:Player) WHERE EXISTS { MATCH (p)-[:playsPosition]->(pos:Position) WHERE pos.name = 'Shooting Guard' } RETURN p.name",
      POSITION,
      STORE,
    );
    expect(recased?.query).toContain("pos.name = 'shooting guard'");
    expect(recased?.recased).toEqual(["'Shooting Guard' to 'shooting guard' in Position.name"]);
  });

  it('rewrites a constant written in a map pattern, whose label sits on the node beside it', () => {
    const recased = relinkCypherLiterals(
      "MATCH (p:Player) WHERE EXISTS { MATCH (p)-[:playsPosition]->(:Position {name: 'Power Forward'}) } RETURN p.name",
      POSITION,
      STORE,
    );
    expect(recased?.query).toContain("{name: 'power forward'}");
    // A map has no `variable.column =` text for the label half to rewrite.
    expect(recased?.relinked).toEqual([]);
  });

  it('leaves a map with no label alone, because the value has no column to be in', () => {
    expect(
      relinkCypherLiterals(
        "MATCH (p:Player) WHERE EXISTS { MATCH (p)-[:playsPosition]->({name: 'Power Forward'}) } RETURN p.name",
        POSITION,
        STORE,
      ),
    ).toBeUndefined();
  });

  it('leaves a containment test alone, because it does not name a value either', () => {
    expect(
      relinkCypherLiterals(
        "MATCH (p:Player)-[:playsPosition]->(pos:Position) WHERE pos.name CONTAINS 'Shooting Guard' RETURN p.name",
        POSITION,
        STORE,
      ),
    ).toBeUndefined();
  });
});
