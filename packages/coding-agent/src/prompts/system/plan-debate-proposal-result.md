{% if changesRequested %}
The independent reviewer requested changes in round {{round}}.

Summary: {{summary}}

Blocking findings:
{% for finding in findings %}
- `{{ finding.id }}` — {{ finding.title }}
  - Problem: {{ finding.problem }}
  - Required change: {{ finding.requiredChange }}
  - Evidence:
  {% for item in finding.evidence %}
    - `{{ item.path }}`{% if item.startLine %}:{{ item.startLine }}{% if item.endLine %}-{{ item.endLine }}{% endif %}{% endif %} — {{ item.explanation }}
  {% endfor %}
{% endfor %}

Verify each finding against the repository.
Revise the same canonical plan.
Submit the changed plan through `propose`.
{% endif %}
{% if reviewing %}
The independent reviewer is already reviewing a plan revision.
Do not request human approval.
Wait for the owning proposal result or use `ask` for a user decision.
{% endif %}
{% if failed %}
The independent plan review failed: {{error}}
Plan mode remains active.
Fix a relevant plan issue if one exists, then submit the plan again.
Use `ask` if the failure needs a user decision.
{% endif %}
