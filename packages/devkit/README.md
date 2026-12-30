# @agentix-e/nl2charts-devkit

Contract tests and benchmark helpers for contributors. **Never a production dependency** — it
exists so the eleven packages can be checked against one shared contract in CI.

```bash
npm install --save-dev @agentix-e/nl2charts-devkit
```

If you are consuming nl2charts, you do not need this package. If you are developing against it,
the helpers let your tests assert the same invariants the toolkit's own gates enforce.

Part of the [nl2charts](https://github.com/AgentiX-E/nl2charts) toolkit. Apache-2.0.
