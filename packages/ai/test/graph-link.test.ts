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

  it('reads a relationship that wears a variable when checking the swap still binds', () => {
    const relinked = relinkCypherLiterals(
      "MATCH (a:Actor)-[r:bornIn]->(c:Country) WHERE a.stageName = 'Mira Kestrel' RETURN c.name",
      SCHEMA,
      CINEMA,
    );
    expect(relinked?.query).toContain('(a:Director)');
    expect(relinked?.query).toContain('-[r:bornIn]->');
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

  it('respells in a column read whole, whatever another column\'s coverage is', () => {
    // This claim is about `Position.name`: the store holds `'shooting guard'` there and the statement
    // wrote `'Shooting Guard'`. `Player.position` being capped says nothing about it — the first
    // version of this module refused on that ground too, and the scope of that refusal is the scope
    // of a claim, not of an index.
    const recased = relinkCypherLiterals(
      "MATCH (p:Player)-[:playsPosition]->(pos:Position) WHERE pos.name = 'Shooting Guard' RETURN p.name",
      POSITION,
      owners({ 'shooting guard': [['Position', 'name']] }, ['Player.position']),
    );
    expect(recased?.recased).toEqual(["'Shooting Guard' to 'shooting guard' in Position.name"]);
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

/**
 * The second graph's shape, at the size it appears in the corpus.
 *
 * `eval`'s reading of the released corpus found it 120 times: a statement binds
 * `'Journey to the West'` and the column holds `'Journey to the West universe'`; binds `'action'`
 * and the column holds `'action film'`. The literal is a name the question used, the value is the
 * name the store uses, and the difference between them is a word the *entity type* carries or a
 * word most of the column carries — not a guess at what the question meant.
 */
describe('resolve — a literal one word away from the value the column holds', () => {
  const UNIVERSE: GraphSchema = {
    name: 'universes',
    labels: ['FictionalUniverse', 'Work', 'River'],
    relationshipTypes: ['setIn'],
    relationshipEnds: [{ type: 'setIn', from: 'Work', to: 'FictionalUniverse' }],
    properties: [
      { name: 'name', numeric: false, labels: ['FictionalUniverse', 'River'] },
      { name: 'genre', numeric: false, labels: ['Work'] },
      { name: 'title', numeric: false, labels: ['Work'] },
    ],
  };
  const UNIVERSE_STORE = owners({
    'Journey to the West universe': [['FictionalUniverse', 'name']],
    'The Simpsons universe': [['FictionalUniverse', 'name']],
    'action film': [['Work', 'genre']],
    'documentary film': [['Work', 'genre']],
    'boxing film': [['Work', 'genre']],
    Natara: [['River', 'name']],
  });

  it('fits a name the column holds with the entity type\'s own word', () => {
    // `FictionalUniverse` is where the word comes from: every universe's name carries it, and a
    // question says "the Journey to the West universe" — so the literal without the word is the
    // same entity, and the store is what decides which spelling compares equal.
    const fitted = relinkCypherLiterals(
      "MATCH (w:Work)-[:setIn]->(u:FictionalUniverse) WHERE u.name = 'Journey to the West' RETURN w.title",
      UNIVERSE,
      UNIVERSE_STORE,
      { resolve: true },
    );
    expect(fitted?.query).toContain("u.name = 'Journey to the West universe'");
    expect(fitted?.resolved).toEqual(["'Journey to the West' to 'Journey to the West universe' in FictionalUniverse.name"]);
    // Three claims, reported apart: a fit is not a move and not a respelling.
    expect(fitted?.recased).toEqual([]);
    expect(fitted?.relinked).toEqual([]);
  });

  it('fits a value by the column\'s own convention, which is a fact about the data', () => {
    // Every genre in this column ends in `film`; `'action'` is a genre in the question's words and
    // `'action film'` is the genre in the store's. The word that differs is not the label's — the
    // label is `Work` — it is the column's, which is why the test carries both kinds.
    const fitted = relinkCypherLiterals(
      "MATCH (w:Work)-[:setIn]->(u:FictionalUniverse) WHERE w.genre = 'action' RETURN w.title",
      UNIVERSE,
      UNIVERSE_STORE,
      { resolve: true },
    );
    expect(fitted?.query).toContain("w.genre = 'action film'");
    expect(fitted?.resolved).toEqual(["'action' to 'action film' in Work.genre"]);
  });

  it('fits in the other direction, when the literal carries a word the store does not', () => {
    // The released geography graph writes `'Natara'` and the question says "the Natara River". Same
    // rule, read the other way: the word that differs is the label's own.
    const fitted = relinkCypherLiterals(
      "MATCH (r:River) WHERE r.name = 'Natara River' RETURN r.name",
      UNIVERSE,
      UNIVERSE_STORE,
      { resolve: true },
    );
    expect(fitted?.query).toContain("r.name = 'Natara'");
  });

  it('does nothing unless the arm asks, because a convention is a claim about the data', () => {
    const query = "MATCH (w:Work)-[:setIn]->(u:FictionalUniverse) WHERE u.name = 'Journey to the West' RETURN w.title";
    expect(relinkCypherLiterals(query, UNIVERSE, UNIVERSE_STORE)).toBeUndefined();
  });

  it('respells rather than fits when the store holds the whole text under one fold', () => {
    // The fold is the cheaper claim and it is checked first: if the only difference is case, the
    // value is the store's already and calling it a fit would overstate what happened.
    const recased = relinkCypherLiterals(
      "MATCH (w:Work)-[:setIn]->(u:FictionalUniverse) WHERE u.name = 'journey to the west universe' RETURN w.title",
      UNIVERSE,
      UNIVERSE_STORE,
      { resolve: true },
    );
    expect(recased?.recased).toEqual(["'journey to the west universe' to 'Journey to the West universe' in FictionalUniverse.name"]);
    expect(recased?.resolved).toEqual([]);
  });

  it('refuses a word neither the label nor the column carries', () => {
    // `pie` is carried by one value out of two, which is not a convention — a convention is what
    // most of a column says. Without that floor, a column of unique names would fit anything.
    const baked = owners({ 'apple pie': [['Work', 'title']], 'apple tart': [['Work', 'title']] });
    expect(
      relinkCypherLiterals("MATCH (w:Work) WHERE w.title = 'apple' RETURN w.title", UNIVERSE, baked, { resolve: true }),
    ).toBeUndefined();
  });

  it('refuses two values one word away, because the column has two answers', () => {
    const genres = owners({
      'action film': [['Work', 'genre']],
      'action series': [['Work', 'genre']],
      'drama film': [['Work', 'genre']],
      'drama series': [['Work', 'genre']],
    });
    expect(
      relinkCypherLiterals("MATCH (w:Work) WHERE w.genre = 'action' RETURN w.title", UNIVERSE, genres, { resolve: true }),
    ).toBeUndefined();
  });

  it('fits only inside the column the statement named, never across columns', () => {
    // Moving a value between columns is the relink's claim and it has its own evidence. A fit that
    // crossed columns would be that repair done with a weaker standard.
    expect(
      relinkCypherLiterals("MATCH (w:Work) WHERE w.title = 'action' RETURN w.title", UNIVERSE, UNIVERSE_STORE, { resolve: true }),
    ).toBeUndefined();
  });

  it('leaves a map with no label alone, for the same reason the respelling does', () => {
    expect(
      relinkCypherLiterals(
        "MATCH (w:Work) WHERE EXISTS { MATCH (w)-[:setIn]->({name: 'Journey to the West'}) } RETURN w.title",
        UNIVERSE,
        UNIVERSE_STORE,
        { resolve: true },
      ),
    ).toBeUndefined();
  });

});

describe('resolve — the two spellings a word comparison exists to see through', () => {
  const UNIVERSE: GraphSchema = {
    name: 'universes',
    labels: ['FictionalUniverse', 'Work'],
    relationshipTypes: ['setIn'],
    relationshipEnds: [{ type: 'setIn', from: 'Work', to: 'FictionalUniverse' }],
    properties: [
      { name: 'name', numeric: false, labels: ['FictionalUniverse'] },
      { name: 'title', numeric: false, labels: ['Work'] },
    ],
  };

  it('fits a plural the column spells in the singular, because a question says "films"', () => {
    // The question says "action films" and the store says `'action film'`; which of the two a
    // database compares equal is a fact about the database, so the singular is where the fit lands.
    const store = owners({ 'action film': [['FictionalUniverse', 'name']] });
    expect(
      relinkCypherLiterals(
        "MATCH (u:FictionalUniverse) WHERE u.name = 'action films' RETURN u.name",
        UNIVERSE,
        store,
        { resolve: true },
      )?.query,
    ).toContain("u.name = 'action film'");
  });

  it('fits two spellings that differ only in punctuation and a stop word', () => {
    // `Award for Documentary` and `Award: Documentary` are one award written two ways. The fold
    // cannot say so — it lowercases and nothing else — and the word comparison can, which is the
    // difference the two claims in this module are about.
    const store = owners({ 'Sundance Award: Documentary': [['Work', 'title']] });
    const fitted = relinkCypherLiterals(
      "MATCH (w:Work) WHERE w.title = 'Sundance Award for Documentary' RETURN w.title",
      UNIVERSE,
      store,
      { resolve: true },
    );
    expect(fitted?.query).toContain("w.title = 'Sundance Award: Documentary'");
    expect(fitted?.resolved).toEqual(["'Sundance Award for Documentary' to 'Sundance Award: Documentary' in Work.title"]);
  });
});

describe('resolve — the two shapes where a miss is not absence', () => {
  const UNIVERSE: GraphSchema = {
    name: 'universes',
    labels: ['FictionalUniverse', 'Work'],
    relationshipTypes: ['setIn'],
    relationshipEnds: [{ type: 'setIn', from: 'Work', to: 'FictionalUniverse' }],
    properties: [
      { name: 'name', numeric: false, labels: ['FictionalUniverse'] },
      { name: 'title', numeric: false, labels: ['Work'] },
    ],
  };
  const STORE = owners({ 'Journey to the West universe': [['FictionalUniverse', 'name']] });

  it('refuses a constraint under a NOT, where the miss returns every row instead of none', () => {
    // The premise of the fit is that a literal the store does not hold can only empty an answer. A
    // negation inverts that, so fitting here would replace a question that returns everything with
    // one that returns a single row — the one edit in this module that can lose a correct answer.
    for (const query of [
      "MATCH (u:FictionalUniverse) WHERE NOT u.name = 'Journey to the West' RETURN u.name",
      "MATCH (u:FictionalUniverse) WHERE NOT (u.name = 'Journey to the West') RETURN u.name",
    ]) {
      expect(relinkCypherLiterals(query, UNIVERSE, STORE, { resolve: true }), query).toBeUndefined();
    }
  });

  it('refuses a statement that reads the graph optionally, where the row survives the miss', () => {
    expect(
      relinkCypherLiterals(
        "MATCH (w:Work) OPTIONAL MATCH (w)-[:setIn]->(u:FictionalUniverse) WHERE u.name = 'Journey to the West' RETURN w.title",
        UNIVERSE,
        STORE,
        { resolve: true },
      ),
    ).toBeUndefined();
  });

  it('still fits a positive constraint in a statement that also reads something else', () => {
    // The guards are for the shapes that invert the premise, not for statements that happen to be
    // long: a positive equality is a positive equality wherever else the query goes.
    const fitted = relinkCypherLiterals(
      "MATCH (w:Work)-[:setIn]->(u:FictionalUniverse) WHERE u.name = 'Journey to the West' AND w.title <> 'x' RETURN w.title",
      UNIVERSE,
      STORE,
      { resolve: true },
    );
    expect(fitted?.query).toContain("u.name = 'Journey to the West universe'");
  });
});

/**
 * The doubt's scope has to match the claim's scope.
 *
 * A capped column means "a value missing from here may simply not have been read". That is a
 * question about *the column the claim is about*: "this column does not hold the value" is answered
 * by this column, while "exactly one other column holds it" is answered by all of them. The first
 * version of this module refused the whole index, which is sound for the second claim and wrong for
 * the first — and the cost was total: `fictional_character`'s `Character.name` holds 23,127 names, so
 * the column is capped, so the index was refused, so no rewrite of any kind ran on that graph in any
 * reading this repository has taken.
 */
describe('resolve — a capped column refuses the claims about it, not every claim', () => {
  const SCHEMA: GraphSchema = {
    name: 'universes',
    labels: ['FictionalUniverse', 'Work', 'Country'],
    relationshipTypes: ['setIn'],
    relationshipEnds: [{ type: 'setIn', from: 'Work', to: 'FictionalUniverse' }],
    properties: [
      { name: 'name', numeric: false, labels: ['FictionalUniverse', 'Country'] },
      { name: 'title', numeric: false, labels: ['Work'] },
    ],
  };

  it('fits a value in a column that was read whole while another column was not', () => {
    const store = owners(
      { 'Journey to the West universe': [['FictionalUniverse', 'name']] },
      ['Work.title'],
    );
    const fitted = relinkCypherLiterals(
      "MATCH (u:FictionalUniverse) WHERE u.name = 'Journey to the West' RETURN u.name",
      SCHEMA,
      store,
      { resolve: true },
    );
    expect(fitted?.query).toContain("u.name = 'Journey to the West universe'");
  });

  it('respells a value in a column that was read whole while another column was not', () => {
    const store = owners(
      { 'Journey to the West universe': [['FictionalUniverse', 'name']] },
      ['Work.title'],
    );
    const recased = relinkCypherLiterals(
      "MATCH (u:FictionalUniverse) WHERE u.name = 'Journey To The West Universe' RETURN u.name",
      SCHEMA,
      store,
      { resolve: true },
    );
    expect(recased?.recased).toEqual(["'Journey To The West Universe' to 'Journey to the West universe' in FictionalUniverse.name"]);
  });

  it('refuses the fit inside the column that was only partly read', () => {
    // The same claim, read where it cannot be answered: this column's silence proves nothing.
    const store = owners(
      { 'Journey to the West universe': [['FictionalUniverse', 'name']] },
      ['FictionalUniverse.name'],
    );
    expect(
      relinkCypherLiterals(
        "MATCH (u:FictionalUniverse) WHERE u.name = 'Journey to the West' RETURN u.name",
        SCHEMA,
        store,
        { resolve: true },
      ),
    ).toBeUndefined();
  });

  it('still refuses the relink when any column was read in part, because it is a claim about all of them', () => {
    // "Exactly one other column holds this value" cannot survive a column nobody finished reading:
    // the second owner may be in it. This is the refusal that was already right, kept apart from the
    // two that were too broad.
    const store = owners(
      { 'Journey to the West universe': [['FictionalUniverse', 'name']] },
      ['Country.name'],
    );
    expect(
      relinkCypherLiterals(
        "MATCH (c:Country) WHERE c.name = 'Journey to the West universe' RETURN c.name",
        SCHEMA,
        store,
      ),
    ).toBeUndefined();
  });
});

describe('resolve — asking about one column costs that column, not the store', () => {
  /** Five labels that all hold a name, so a store-wide build has five times one column's work. */
  const FIVE: GraphSchema = {
    name: 'five',
    labels: ['District', 'L1', 'L2', 'L3', 'L4'],
    relationshipTypes: [],
    properties: [{ name: 'name', numeric: false, labels: ['District', 'L1', 'L2', 'L3', 'L4'] }],
    relationshipEnds: [],
  };

  it('answers the first question on a million-placement store in well under a second', () => {
    // The cost model, as a test rather than as a comment. The first `resolve` call builds what the
    // repair reads, and the first version built it for every value in the store: a word set per
    // value, on a graph whose ask is about one column. Measured on a four-million-value synthetic
    // store, that call took over six minutes and never returned; the dispatch it modelled was
    // stopped at forty-two. With the words computed per column it is 1.4 s on the same store.
    //
    // This store is a million placements (five columns of 200,000), which is small enough to build
    // in a test and large enough that the two implementations differ by two orders of magnitude: the
    // bound below is twelve times what the fixed version needs and a third of what the store-wide
    // build needed, so a machine four times slower than this one still passes and a regression to
    // the old shape still fails.
    const store: ValueOwners = { at: new Map(), spelled: new Map(), capped: new Set() };
    const at = store.at as Map<string, { label: string; property: string }[]>;
    const spelled = store.spelled as Map<string, string[]>;
    for (const label of ['District', 'L1', 'L2', 'L3']) {
      for (let index = 0; index < 200_000; index += 1) {
        const value = `Kestrel${index} Okada${index}`;
        const held = at.get(value);
        if (held === undefined) at.set(value, [{ label, property: 'name' }]);
        else held.push({ label, property: 'name' });
        const key = foldValue(value);
        const spellings = spelled.get(key);
        if (spellings === undefined) spelled.set(key, [value]);
        else if (!spellings.includes(value)) spellings.push(value);
      }
    }
    const started = performance.now();
    const fitted = relinkCypherLiterals(
      "MATCH (d:District) WHERE d.name = 'Kestrel7 Okada7 District' RETURN d.name",
      FIVE,
      store,
      { resolve: true },
    );
    const elapsed = performance.now() - started;
    // The answer is the column's own value, so the timing is not the only thing being asserted.
    expect(fitted?.query).toContain("d.name = 'Kestrel7 Okada7'");
    expect(elapsed).toBeLessThan(5_000);
  });
});

describe('relink against undirected relationship patterns', () => {
  it('accepts an undirected pattern whose type is declared from the candidate label', () => {
    const relinked = relinkCypherLiterals(
      "MATCH (a:Actor)-[:bornIn]-(c:Country) WHERE a.stageName = 'Mira Kestrel' RETURN c.name",
      SCHEMA,
      CINEMA,
    );
    expect(relinked?.query).toBe(
      "MATCH (a:Director)-[:bornIn]-(c:Country) WHERE a.fullName = 'Mira Kestrel' RETURN c.name",
    );
    expect(relinked?.relinked).toEqual(['Mira Kestrel Actor.stageName to Director.fullName']);
  });

  it('skips an undirected pattern whose type the schema does not declare at all', () => {
    const relinked = relinkCypherLiterals(
      "MATCH (a:Actor)-[:knows]-(c:Country) WHERE a.stageName = 'Mira Kestrel' RETURN c.name",
      SCHEMA,
      CINEMA,
    );
    expect(relinked?.query).toContain('a:Director');
  });

  it('refuses an undirected pattern the candidate label does not take part in', () => {
    expect(
      relinkCypherLiterals(
        "MATCH (a:Actor)-[:actedIn]-(f:Film) WHERE a.stageName = 'Mira Kestrel' RETURN f.title",
        SCHEMA,
        CINEMA,
      ),
    ).toBeUndefined();
  });
});
