# @agentix-e/nl2charts-mcp

A Model Context Protocol server that exposes nl2charts' guarded SQL execution as MCP tools. Point
an MCP client at it to give an agent read-only, guard-checked access to your data.

```bash
npm install @agentix-e/nl2charts-mcp
```

The server speaks metrics: tool results carry the same contract types as the rest of the toolkit.
Configure your data source and credentials in the client environment; no secret is baked into
the package. See the [production guide](https://github.com/AgentiX-E/nl2charts/blob/master/docs/guide/07-production.md).

Part of the [nl2charts](https://github.com/AgentiX-E/nl2charts) toolkit. Apache-2.0.
