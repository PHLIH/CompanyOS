# Artifact latency fixture

Quality is a pass gate, not the latency score. `tests/check.py` checks the saved
private artifact and the delivered link. It does not require browser work in
the agent path. The lexical content check is a smoke check, not proof of good
design or correct route semantics: inspect those independently before accepting
latency results. Run oracle and nop first; oracle must pass and nop must fail.

Measure baseline/refactor using the same request, factual context, model,
settings and access, with alternating paired attempts. Record at least three
pairs and stratify cold/warm starts. Do not mix infrastructure or model changes
with an instruction change. Use an authorized stack serving each revision;
`--ref` selects task source and does NOT select the deployed MyKortix prompt.

Primary wall clock is request acceptance to usable link delivery in the parent
chat, including mandatory handoff, child startup, creation, checks, persistence
and parent relay. Also record first usable artifact and final delivery to expose
unsolicited polish. Keep failures/timeouts visible. Report sample count, median
and range; do not invent an absolute seconds threshold before baseline.

The trial API exposes environment_setup, agent_execution and verifier timings.
Use them as phase diagnostics. Whole-trial duration includes the verifier;
agent_execution alone excludes parent provisioning. Neither is automatically
the primary metric. Read timestamped parent/child traces and artifact versions
for the delivery endpoints. If these are missing, report timing unavailable,
not zero. Offline quality/browser review is outside the user path and is timed
separately. Tool counts explain latency but do not replace it.

No baseline/refactor agent runs have yet been performed for this fixture.
