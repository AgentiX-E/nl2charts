# @agentix-e/nl2charts-chart

Deterministic chart selection, linting and ECharts option compilation. **No DOM and no model**:
given data and a chart intent, it produces an ECharts option object you render yourself.

```bash
npm install @agentix-e/nl2charts-chart echarts
```

`echarts` is a peer dependency. The compiler is a four-stage metric pipeline with a structural
regression baseline across the supported chart types, so an option shape cannot change silently.

`applyChartConstraints(draft, question, types)` applies the shipped closed-form chart constraints
(`SHIPPED_CHART_CONSTRAINTS = ['count-group-color']`) to a draft chart from a model without another
model call, and returns the repaired chart plus the ids that fired. The registry also carries two
priced-but-unshipped constraints (`filter-literal-coercion`, `mark-from-encoding`) for ablation.

Part of the [nl2charts](https://github.com/AgentiX-E/nl2charts) toolkit. Apache-2.0.
