{% if consensus %}
The independent reviewer accepted the implementation in round {{round}}.
The review contract is settled.
Report completion to the user.
{% endif %}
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
Fix the code.
Resubmit the implementation through `propose`.
{% endif %}
{% if deadlocked %}
The implementation review escalated to the user after {{round}} rounds.

Summary: {{summary}}

Unresolved findings:
{% for finding in findings %}
- `{{ finding.id }}` — {{ finding.title }}
  - Problem: {{ finding.problem }}
  - Required change: {{ finding.requiredChange }}
  - Evidence:
  {% for item in finding.evidence %}
    - `{{ item.path }}`{% if item.startLine %}:{{ item.startLine }}{% if item.endLine %}-{{ item.endLine }}{% endif %}{% endif %} — {{ item.explanation }}
  {% endfor %}
{% endfor %}

Report the unresolved findings and your own assessment to the user.
Never resubmit.
{% endif %}
{% if reviewing %}
The independent reviewer is already reviewing this implementation.
Wait for the owning proposal result or use `ask` for a user decision.
{% endif %}
{% if failed %}
The implementation review failed: {{error}}
Fix a relevant issue if one exists, then resubmit through `propose`.
Use `ask` if the failure needs a user decision.
{% endif %}
{% if planMismatch %}
The approved plan at `{{planFilePath}}` changed or is missing.
The review only ever runs against the approved plan bytes.
Restore the exact approved plan at `{{planFilePath}}`, then resubmit through `propose`.
{% endif %}
