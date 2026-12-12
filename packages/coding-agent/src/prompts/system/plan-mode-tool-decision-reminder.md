<system-reminder>
{% if debate %}
Debate plan mode needs another decision.

You MUST choose exactly one next action now:
1. Verify reviewer findings, revise the canonical plan, and resubmit changed bytes: {% if proposeIsCommand %}run `propose <slug>` with `{{bashToolName}}`{% else %}call the `propose` tool with `<slug>`{% endif %}, OR
2. Call `{{askToolName}}` when a blocking finding requires a user decision
{% else %}
Plan mode turn ended without a required tool call.

You MUST choose exactly one next action now:
1. Call `{{askToolName}}` to gather required clarification, OR
2. Submit the plan `<slug>`/title as plain text: {% if proposeIsCommand %}run `propose <slug>` with `{{bashToolName}}`{% else %}call the `propose` tool with `<slug>`{% endif %} (`<slug>` must match `local://<slug>-plan.md`) to finish planning and request approval
{% endif %}

You NEVER output plain text in this turn.
</system-reminder>
