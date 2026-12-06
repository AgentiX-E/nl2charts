/**
 * A process that uses the Cypher engine and then exits.
 *
 * Run by `test/graph-engine-exit.test.ts`. It exists because the defect it guards is invisible
 * from inside the test process: an unreleased Kuzu result set is freed a second time during
 * teardown, and the *process* dies with SIGSEGV after every assertion has already passed. Only a
 * separate exit code can report that, so the exit code is the measurement.
 *
 * `argv[2] === 'collide'` loads a fixture whose identifiers collide, so the refusal path is
 * measured the same way: a load that fails must still leave the process able to exit.
 */
import { createCypherEngine } from '../../packages/node/src/graph-engines.js';

const fixture = {
  nodes: [
    { id: 'bj', labels: ['City'], props: { name: 'Beijing', population: 2154 } },
    { id: 'sh', labels: ['City'], props: { name: 'Shanghai', population: 2424 } },
  ],
  edges: [{ from: 'bj', to: 'sh', type: 'NEAR', props: { km: 1_067 } }],
};

if (process.argv[2] === 'collide') {
  try {
    await createCypherEngine({
      nodes: [...fixture.nodes, { id: 'bj', labels: ['City'], props: { name: 'Beijing again' } }],
      edges: [],
    });
    process.stdout.write('loaded a fixture it should have refused');
  } catch (error) {
    process.stdout.write(String((error as { code?: string }).code));
  }
} else {
  const engine = await createCypherEngine(fixture);
  const counted = await engine.run('MATCH (c:City) RETURN count(c) AS n');
  const traversed = await engine.run('MATCH (a:City)-[r:NEAR]->(b:City) RETURN r.km AS km, b.name AS name');
  await engine.close();
  process.stdout.write(JSON.stringify({ counted: counted.rows, traversed: traversed.rows }));
}
