# The 15 error codes

A failure this product raises is one object: a code from a closed set, a message, and optional
details. The code is what a caller branches on; the sentence is what a person reads. Both are already
in the library — `openui`'s `ERROR_MAP` is exhaustive over this set and a test refuses a code that
nobody translated — so this page is a projection of that map rather than a second copy of it. Editing
a sentence here has no effect; edit the map, then run `pnpm docs:knowledge`.

**Retry** answers one question: may the identical request succeed later? A timeout or an unreachable
endpoint may; a refused statement will not, and retrying it spends the caller's budget to learn
nothing.

| Code | What happened | What to do | Retry the same request? |
|---|---|---|---|
| `NL2C_E_GUARD_REJECTED` | The statement was refused before it ran. | Ask for a read-only question; a statement that writes, or that the guard cannot classify, is not accepted. | no |
| `NL2C_E_ENGINE_UNAVAILABLE` | The database is not reachable. | Report the outage; do not rewrite the question, because the question was never the problem. | yes |
| `NL2C_E_ENGINE_FAILED` | The database rejected the statement. | Read the engine message in the evidence and change the column or the shape it names. | no |
| `NL2C_E_LIMIT_EXCEEDED` | The request asked for more rows than the deployment allows. | Lower the limit or aggregate first; the cap is a permission, not a suggestion. | no |
| `NL2C_E_TIMEOUT` | The statement ran out of time. | Narrow the question or add a filter; resending the same statement will time out again. | no |
| `NL2C_E_INVALID_IR` | The chart description does not satisfy its schema. | Re-emit the chart call with the arguments the component signature lists. | no |
| `NL2C_E_INVALID_INPUT` | An argument is missing or has the wrong type. | Match the tool schema exactly; extra arguments are not ignored. | no |
| `NL2C_E_LLM_UNAVAILABLE` | The model endpoint is not reachable. | Report the outage; the answer cannot be repaired by editing the program. | yes |
| `NL2C_E_LLM_REJECTED` | The model endpoint refused the request. | Report the refusal with its detail; it is a deployment problem, not a prompt problem. | no |
| `NL2C_E_LLM_INVALID_RESPONSE` | The model replied with something that is not a program. | Resend with the response format restated; keep the question unchanged. | yes |
| `NL2C_E_LLM_TRUNCATED` | The model ran out of answer budget mid-program. | Ask for fewer components per reply, or raise the budget; the reply was cut, not refused. | yes |
| `NL2C_E_CONTRACT_VIOLATION` | A port or a program does not have the shape the contract froze. | Pass the value the contract describes; the adapter will not guess a missing member. | no |
| `NL2C_E_NOT_SUPPORTED` | The request asks for something this deployment does not do. | Stay inside the vocabulary the schema or the mark list offers. | no |
| `NL2C_E_EMPTY_RESULT` | The query ran and matched nothing. | Loosen the filter or check the value spelling; an empty result is not an answer. | no |
| `NL2C_E_UNSUPPORTED_QUESTION` | The question names nothing this deployment can answer. | Rephrase using the vocabulary the schema card lists. | no |

## Presentation codes

Three more codes exist only at the host boundary, where a program becomes a surface. They are in the
same namespace so a client can branch on one alphabet, and they are not product failures: the
pipeline succeeded and the projection did not.

| Code | What happened | What to do | Retry the same request? |
|---|---|---|---|
| `A2UI_SURFACE_INVALID` | The program cannot be projected as an A2UI surface. | Give every component a name and make exactly one of them the root. | no |
| `EMAIL_UNSAFE` | The rendered chart contains active content an email must not carry. | Remove the script, the event handler or the external reference; the sanitizer already tried. | no |
| `TOOL_ARGUMENT_DENIED` | A tool argument is on the deny list, or the value looks like SQL. | Send a question or a query reference; the tool does not accept statements. | no |
