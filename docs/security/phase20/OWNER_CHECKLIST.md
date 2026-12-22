# Owner checklist for the next Node 1 milestone

**GO for authorizing the read-only inventory. BLOCKED for upload or a physical authentication test.**

- [ ] Confirm the physical Node 1 and its USB adapter/COM port privately. Map it to `node001`, sid `"1"` for the later lab test. Keep board/adapter IDs and port details private. Choose safe downtime and explicitly approve ROM entry and return to normal boot. Close Serial Monitor and all other serial tools. [Inspection procedure](READ_ONLY_NODE1_INSPECTION.md)
- [ ] Gather only non-sensitive chip/revision, flash manufacturer/size and security status. Confirm exact geometry and readout permission. Stop on protection, unknown values, unsupported ROM mode or unexpected board behavior. Leave flash/security settings intact.
- [ ] Separately approve the local private backup destination, restricted ACL, capacity, and timing for two ROM-only reads. Verify distinct reads, exact lengths and matching SHA-256. Retain only non-sensitive status and hash outside custody. Never send raw backup, eFuses or identifiers. [Backup and layout procedure](PRIVATE_BACKUP_AND_RESTORATION.md)
- [ ] Map actual bootloader/table, running app and OTA selection, and NVS/filesystem/settings. Identify a known-good image. Establish and separately demonstrate reversible restore under the actual boot policy before any test upload. Treat the Phase 19 image as a lab build. Confirm the artifact/partition compatibility and restoration evidence.
- [ ] After the upload gate passes, review the authorized no-dump test artifact and actual TLS hostname/CA, Windows forwarding and teardown, and qualified dummy handoff. The owner-confirmed Free plan from Phase 19 remains the no-cost basis. Give separate approvals for upload, one-time private credential and one raw Funnel window. [Prior one-test checklist](../phase19/ONE_TEST_CHECKLIST.md)
- [ ] In that later test, require one authenticated `404 receipt_not_found` and the matching `authenticated_receipt_not_found` event with no writes or replay. Verify modem cleanup, retire the key, disable Funnel, confirm origin withdrawal externally, and verify the authorized firmware/settings restoration. Record each outcome separately.

No steps involving serial access, capture, firmware writes, key provisioning, public exposure or Firebase were carried out in Phase 20.
