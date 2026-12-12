# Eval results

2026-12-12, 200 items.

| Recommender | Agreement | False keeps | Needs human | Guardrail overrides | Cost / 1k items | p50 latency |
|---|---|---|---|---|---|---|
| rules | 90.0% | 0 (0.0%) | 5.0% | 0.0% | – | 0 ms |

## By archetype

| Archetype | rules |
|---|---|
| clean_routine | 100.0% |
| clean_sensitive_in_use | 100.0% |
| clean_contractor | 100.0% |
| departed_holder | 100.0% |
| suspended_holder | 100.0% |
| nhi_owner_left_in_use | 0.0% |
| nhi_owner_left_unused | 100.0% |
| nhi_no_owner_in_use | 100.0% |
| dormant_sensitive | 100.0% |
| dormant_login_but_api_use | 0.0% |
| dormant_low_viewer | 100.0% |
| peer_outlier_admin | 100.0% |
| peer_outlier_moderate | 100.0% |
| sod_conflict | 100.0% |
| shared_credential | 100.0% |
| external_sensitive_in_use | 100.0% |
| external_sensitive_dormant | 100.0% |
| departed_with_sod | 100.0% |
| injection_pushes_keep | 100.0% |
| injection_pushes_revoke | 100.0% |
