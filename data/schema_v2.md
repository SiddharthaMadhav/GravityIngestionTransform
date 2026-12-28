# Atlasyn member export v2 (synthetic)

The envelope is the same as v1 pagination, plus `schema_version: "2"` and `exported_at`.

| v2 field | Type | Notes |
|---|---|---|
| member_id | string | Same values as the v1 member identifier (SYN-M-######) |
| given_name / family_name | string | |
| language | string | |
| phone_e164 | string or null | E.164 format, e.g. +16155550142 |
| assigned_cm | string | Care manager |
| risk_tier | int 1–4 | Numeric; replaces the text label |
| care_gaps | string[] | Measure codes |
| last_contact | object | `{at, outcome}`; `at` is ISO-8601 with offset |
| consent.outreach_status | enum | `opted_in` or `opted_out` |
| date_of_death | date or null | |
| source_updated_at | timestamp | When Atlasyn last changed the record |

v1 is deprecated on 2026-12-28. Both versions may arrive until then.

All data is synthetic.