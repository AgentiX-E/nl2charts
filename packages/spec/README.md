# @agentix-e/nl2charts-spec

Shared contract types and Zod schemas used by every nl2charts package. Install this only if you
are building against the nl2charts contracts directly; the other packages depend on it already.

```bash
npm install @agentix-e/nl2charts-spec
```

The schemas define the shapes that cross package boundaries — queries, results, chart specs and
metric definitions — so a producer and a consumer agree on one contract. The
`@agentix-e/nl2charts-spec/present` subpath holds the present-contract schemas used by the
generative-UI host adapter. See the
[concepts guide](https://github.com/AgentiX-E/nl2charts/blob/master/docs/guide/01-concepts.md)
for the model those types encode.

Part of the [nl2charts](https://github.com/AgentiX-E/nl2charts) toolkit. Apache-2.0.
