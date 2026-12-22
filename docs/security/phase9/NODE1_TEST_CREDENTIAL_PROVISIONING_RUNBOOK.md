# Node1 test-only credential provisioning proposal

NOT EXECUTED. No real key, identity or service token was issued. Review this procedure first; provisioning, deployment and hardware upload require distinct explicit authorizations.

1. Inventory the actual ESP32/SIM800L board as owner-confirmed physical Node1. Intended mapping is node001 / Firebase string key"1" / numeric streetlight_id1. Keep chip/MAC identifiers in a private inventory, not logs; they are not cryptographic credentials.
2. Preserve the existing production sketch's legitimate reused node003/"3"/3 values. Do not delete Node3 records or assume another physical Node3 already exists.
3. Approve the isolated staging project/host/audience, custody roles, test window and compromise recovery plan. Generate a new opaque device handle and key identifier only during the later authorized ceremony.
4. Use a trusted provisioning workstation CSPRNG to generate a fresh32-byte test-only HMAC secret. Never reuse fixture11/33 byte patterns, derive it from SIM/chip ID, or paste it into chat/source/Serial/shell arguments. Record only a protected secret reference and non-secret key version in review evidence.
5. Through the existing trusted Ledger.provision API in a separate administrative process, bind that device immutably to node001/sid"1"/version1. This is not an HTTPS enrollment route. Place key bytes in an access-controlled provider outside SQLite/source; no Firebase Admin JSON or service token goes to ESP32.
6. Review and implement an actual firmware provider: replace synthetic-device-a, synthetic-key-a, fixed key bytes, operationScope assumptions and credential-source reporting consistently. Keep canonicalization/signature bytes and endpoint/CA/TLS controls unchanged. No such replacement is performed by this task.
7. Provision the board through a controlled physical channel. Approve storage encryption/secure boot and recovery before any irreversible eFuse setting; this plan performs none. Verify no debug dumps expose credentials, signatures, nonces/request IDs or stored telemetry bodies.
8. Review the existing one-operation journal state before first use. Preserve a pending operation's body/timestamp/IDs across reboot. Do not erase it to fix uncertainty, reuse an old sample as fresh, or automatically replace a queued operation after failed acknowledgment.
9. Independently check server registry mapping and protected secret-provider reference. Validate new-key proof locally and old/public-fixture rejection without a live write. Synthetic Node3 tests establish logical isolation only.
10. Freeze unrelated recovery/dispatch before the first authenticated receipt-only hardware test. Start the reviewed read-only registry composition without Firebase credentials. A successful authenticated404 must not create a nonce, outbox, telemetry or heartbeat.
11. Capture only approved non-secret evidence: operator confirmation, firmware artifact hash, registry version/binding, endpoint/CA proof, safe status fields and an independently reviewed before/after no-write check. Never include actual secret material.
12. After the test, retain or revoke the test credential according to the approved window. Revocation/rotation is a trusted operation: stop/drain dispatch, Ledger.revoke, remove provider access, reconcile pending effects and, if authorized, recover the SAME sid with a strictly newer key version. Do not reassign Node1 to sid3 or delete Node3 to resolve an issue.

A copied key authenticates possession, not sensor truth or physical attestation. Public synthetic IDs/keys must not be accepted as real hosted credentials. Runtime service Firebase token issuance is a separate process described in TOKEN_ISSUER_AND_REFRESH_DESIGN.md.

Continuous four-node deployment additionally requires per-board independent custody, tested journal wear/capacity/recovery, autonomous DNS/time and measured cellular timing. The one-operation prototype is not a production queue.
