# Proposed staging TLS endpoint profile

No real operator-approved hostname, DNS result, root CA, fingerprint or permanent IP exists in this preparation. templates/staging-profile.json keeps those fields null and enabled=false. Local .test hosts/certificates are explicitly offline fixtures, not staging values.

## Bindings required before approval

| Setting | Required value | Current state |
|---|---|---|
| Project/instance/region | Independently verified separate staging resource | NOT CONFIGURED |
| Ingress host and allowlisted host | Same actual owner-approved DNS name | null |
| TLS SNI / certificate identity / HTTP Host | Exact full ingress hostname | Not supplied |
| HMAC audience | luminagrid-phase7-staging-v1 | Existing Phase7 contract |
| Root certificate / DER SHA-256 | Official or independently trusted for the selected chain | null |
| TLS version | TLS1.2 required by current ESP32 wrapper; server>=1.2 | Local source tested; cloud not verified |
| Public TCP route | Fresh operator-resolved IPv4 for one lab attempt | No stored IP |
| Service mode | Authenticated receipt-only; liveWritesEnabled=false | Preparation default |
| Recovery | All independent dispatch paused/quiescent | Requires operator evidence |
| Firebase runtime credentials | Absent for first receipt-only test | Required policy |

Production database host/aliases and project ID are excluded; an ingress service must not be the Firebase database hostname. A staging-looking name does not prove project ownership. Do not accept public synthetic fixture keys on a hosted service.

The audience is fixed by Phase7, not a hostname string. Map one approved host to that audience and isolated credentials; never invent a host-derived audience or share keys between independently trusted endpoints. Current P8::createLocalService also rejects mismatched HTTP Host before authentication/admission.

## Request and resource policy

POST /v1/device/telemetry only, exact Phase7 HMAC fields and canonical eight-field body; no query, redirect, public admin route, self-enrollment or unauthenticated telemetry writes. Body<=512bytes; request headers<=8192; application response budget15s; client bounded response2304bytes/body256. Use explicit Content-Length and application/json. An edge must preserve those limits and framing.

Phase8 defaults to4 concurrent processing jobs(max16 configurable) and has no admission wait queue. Hosting must additionally bound TLS-handshake/socket concurrency and rate. Do not put an ordinary proxy that injects forwarding headers in front of the current strict listener without a reviewed compatibility change.

No public bootstrap, supervisor or DNS configuration is enabled. TLS passthrough to Node is the recommended initial topology; a valid certificate must be issued only after owner-approved domain control, never by disabling trust or making the HTTP route public.

## ESP32 profile review

Current Phase8 sketch retains UART2RX16/TX17,9600baud, Serial115200, TinyGSM0.12.0, locally corrected ESP_SSLClient3.1.3, BearSSL CA/full-host/SNI, TLS1.2 and plain SIM800L TCP. Host limit253bytes fits the reviewed254-byte library buffer.

The sketch currently has an empty Endpoint, disabled networkCredentialProvisioned gate, hardcoded public synthetic identity/key and fixture sample. A separate reviewed provider integration must replace all those identity/key/scope/reporting uses; changing one boolean is insufficient. No firmware was edited in Phase9.

Previous combined build evidence remains484,776bytes flash and65,484bytes global RAM;47native checks and79Phase8checks remain evidence of local execution, not physical success. The100,000-byte pre-TLS free-heap guard,37,360-byte SSL object and33,178-byte TLS record buffers do not establish runtime peak heap/stack/fragmentation. No rebuild or physical test was needed/performed in this source-preserving preparation.

## Temporary laboratory IP and UTC

After separate deployment/provisioning/upload approval, resolve the exact approved hostname with trusted desktop DNS immediately before the run. Supply a fresh public IPv4 to the existing bounded operator input. That address is used only for TCP443; pass the real hostname to TLS SNI/validation and HTTP Host. Never validate a certificate against the numeric IP or store a permanent Firebase/service IP.

Supply fresh UTC Unix seconds from a known reliable independent clock under the documented laboratory procedure. This is operator-attested time, not autonomous secure time. Existing IP freshness120s before dial, TCP75s and TLS90s bounds may stop a slow run safely. No automatic retry or modem SSL fallback is permitted.

Autonomous DNS, trusted time, physical heap/stack, NVS power-cut behavior and long-running cellular recovery remain separate pilot blockers.
