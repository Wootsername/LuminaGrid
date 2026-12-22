# LuminaGrid Phase 7: implementation and offline validation

The current physical test unit is owner-confirmed Node 1, intended node001 / string sid "1" / numeric ID 1. The historical node003/"3"/3 configuration remains in production source after legitimate reuse. No second physical Node 3 or cryptographic attestation is inferred.

Implemented separately under backend/ingestion-phase7: authenticated HTTPS ingestion, versioned per-device HMAC, trusted server-side mapping, durable SQLite replay/outbox/receipts, restricted Firebase REST adapter, synthetic Node1/Node3 isolation, local emulator Rules and an isolated ESP32 signing prototype. Existing production and verified transport files remain unchanged.

Read these deliverables:

- [Architecture and security boundaries](ADR-007.md)
- [Protocol, provisioning, rotation and recovery](PROTOCOL_AND_PROVISIONING.md)
- [Prepared first staging write; not executed](STAGING_WRITE_RUNBOOK.md)
- [Full implementation and validation report](IMPLEMENTATION_REPORT.md)
- [Exact changed-file and preservation report](CHANGED_FILES.md)
- [Code and reproducible local commands](../../../backend/ingestion-phase7/README.md)

The ADR and runbook distinguish local implementation from cloud/physical readiness. DEPLOYED FIREBASE RULES: NOT VERIFIED. No real credentials were issued; no deployment, flashing, live Firebase access or production data write occurred.
