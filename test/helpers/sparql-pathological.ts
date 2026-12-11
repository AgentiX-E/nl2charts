/**
 * The one statement in the published corpus that a SPARQL engine cannot answer in time.
 *
 * `world_1` pair 764 asks for the average life expectancy of the countries where English is not the
 * official language. Its gold query is a `NOT EXISTS` whose correlation to the outer solution sits
 * *inside* the subquery, as `FILTER (?t1_name in (?t22_name))`. Oxigraph cannot push that predicate
 * into the subquery's plan, so it re-evaluates the inner join once per outer row.
 *
 * Measured on this shape: ten countries cost 117 ms, twenty cost 4.7 s, thirty cost 51.6 s. On the
 * benchmark's own graph — 38,148 triples, 239 countries, 984 languages — the statement ran for
 * sixteen minutes and forty seconds without returning, which is where `isolate.ts` came from.
 *
 * A generator rather than a fixture file, because the shape's cost is the point and the size is the
 * knob: a test that wants the cost to exceed a budget picks a size, and the file stays readable.
 */

/** `size` countries with `size` languages each: 4·size² + 3·size triples. */
export function denseGraph(size: number): string {
  const lines: string[] = [];
  for (let country = 0; country < size; country += 1) {
    const iri = `<http://valuenet/ontop/country/code=C${String(country)}>`;
    lines.push(`${iri} a <http://valuenet/ontop/country> .`);
    lines.push(`${iri} <http://valuenet/ontop/country#name> "Country ${String(country)}" .`);
    lines.push(
      `${iri} <http://valuenet/ontop/country#lifeexpectancy> "${String(50 + (country % 30))}.0"`
      + '^^<http://www.w3.org/2001/XMLSchema#double> .',
    );
    for (let language = 0; language < size; language += 1) {
      const lang = `<http://valuenet/ontop/countrylanguage/C${String(country)}L${String(language)}>`;
      lines.push(`${lang} a <http://valuenet/ontop/countrylanguage> .`);
      lines.push(`${lang} <http://valuenet/ontop/countrylanguage#ref-countrycode> ${iri} .`);
      lines.push(`${lang} <http://valuenet/ontop/countrylanguage#language> "Language ${String(language)}" .`);
      lines.push(
        `${lang} <http://valuenet/ontop/countrylanguage#isofficial> "${(country + language) % 7 === 0 ? 'T' : 'F'}" .`,
      );
    }
  }
  return lines.join('\n');
}

/**
 * The corpus's query, verbatim including the `\#` in the property names.
 *
 * The backslashes are `PN_LOCAL_ESC`: `:country\#name` is one prefixed name whose local part holds a
 * `#`. Removing them turns the `#` into a comment and the statement stops parsing, which is the
 * trap `test/text2sparql-run.test.ts` guards from the other side.
 */
export const CORRELATED_NOT_EXISTS = `PREFIX : <http://valuenet/ontop/>
select (avg( ?t1_lifeexpectancy) as ?agg ) where {
  ?t1 a :country .
  ?t1 :country\\#lifeexpectancy ?t1_lifeexpectancy .
  ?t1 :country\\#name ?t1_name .
  Filter not exists {
    { select ?t22_name where {
        ?t22 a :country .
        ?t23 a :countrylanguage .
        ?t23 :countrylanguage\\#ref-countrycode ?t22 .
        ?t22 :country\\#name ?t22_name .
        ?t23 :countrylanguage\\#language ?t23_language .
        ?t23 :countrylanguage\\#isofficial ?t23_isofficial .
        FILTER(?t23_language = 'English' && ?t23_isofficial = 'T') .
      }
    }
    FILTER (?t1_name in (?t22_name))
  }
}`;

/** A statement that the same graph answers in milliseconds. */
export const CHEAP_COUNT = 'PREFIX : <http://valuenet/ontop/> SELECT (COUNT(*) AS ?n) WHERE { ?s a :country }';
