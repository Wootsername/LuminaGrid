# Public HTTPS endpoint approval checklist

No hostname, IPv4 address, certificate or public exposure has been approved or created. These are review and validation instructions for the later designated endpoint. The first Node 1 test requires a separately approved public ingress window.

## Ownership and issuance

1. Choose one owner-controlled delegated subdomain. Record which operator controls its DNS, renewal and emergency withdrawal. Confirm it is independent of Firebase and production endpoints. Use the same lowercase DNS name in Phase 12 profile and signed approval, certificate SAN, ESP32 host allowlist, TLS SNI and exact HTTP Host. The HTTP Host has no appended port.
2. Verify the assigned public IPv4 belongs to the approved VM. Publish and independently verify an A record from trusted external resolvers and the authoritative DNS. Ensure no unreviewed CNAME, proxy, wildcard, dangling AAAA or second IPv4 can route the client to a different service. The carrier presently needs a working IPv4 route. Leave the origin listener at 127.0.0.1:8443.
3. Recommend automated ACME DNS-01 under a separate operator or narrow certificate-renewal identity. Authorize TXT updates only for the selected validation scope, using a narrowly delegated challenge zone if supported. Keep ACME and DNS credentials outside the receipt process. DNS-01 avoids an HTTP listener. Check CAA and certificate account policy before authorized issuance, and verify actual certificate chain choice. [Let's Encrypt challenge types](https://letsencrypt.org/docs/challenge-types/)
4. Select a SAN leaf and chain compatible with the reviewed ESP32 BearSSL build. An RSA leaf with TLS 1.2 ECDHE-RSA-AES128-GCM-SHA256 is one candidate supported by the inspected client and suitable for the desktop check. Confirm the actual leaf type/cipher at the end-to-end test. Pin exactly one independently obtained CA root PEM and its lowercase DER SHA-256 in both trusted profiles. The served chain should contain leaf then required intermediates. An unauthenticated peer-provided certificate alone cannot establish the trust anchor.
5. Keep the private TLS key on the approved host with the protected permissions defined in Phase 12. Verify validity interval, SAN, leaf/key pairing, chain and root fingerprint with trusted UTC. No ADC, Firebase tokens, key dumps or insecure trust substitutions participate.

## Public relay requirements

Use a supervised HAProxy TCP-mode relay from the explicitly approved IPv4 TCP 443 to 127.0.0.1:8443 after authorization. Preserve bytes and keep TLS termination in Phase 10. Do not add a PROXY header, forward or rewrite application headers, intercept certificates, add plain HTTP or expose origin 8443. Only the public relay holds public bind authority. The probe and receipt app receive no relay-admin or ACME authority. [HAProxy TCP relay mode](https://www.haproxy.com/documentation/haproxy-configuration-tutorials/protocol-support/tcp/)

Set an explicit connection cap, short bounded queue and conservative connection/rate budget at the edge. Start with no more than the origin template's eight concurrent sockets and account for its four active app jobs. All relayed requests appear to originate from loopback to Node. Enforce any source rate limit at the edge without inserting forwarding headers. Keep private addresses and connection details out of shareable logs. Permit public inbound TCP 443 only during the authorized test window, with any approved source restrictions that still allow the SIM's carrier NAT. Administrative access has its own restricted path. Do not expose dashboards or other services on this endpoint.

The current profile has a 10-second maximum Node TLS handshake setting and the HTTP parser uses bounded timeouts. The ESP32's longer modem/TLS deadlines are only upper limits. Determine whether the real cellular path fits the server budget. Treat expiry as a failed test with timing evidence rather than changing timeouts or trust policy during the run.

## Later operator validation commands

Set the variables to the independently approved host, confirmed public IPv4 and trusted local certificate files. Use a current OpenSSL 3 build and a known clean external network. Run remote endpoint checks only after that route and test window have been explicitly authorized. These commands send no HMAC key, signature or telemetry.

~~~sh
dig +short A "$APPROVED_HOST"
dig +short AAAA "$APPROVED_HOST"
openssl x509 -in "$ROOT_CA" -noout -fingerprint -sha256
openssl x509 -in "$LEAF" -noout -ext subjectAltName -dates
openssl verify -purpose sslserver -verify_hostname "$APPROVED_HOST" \
  -CAfile "$ROOT_CA" -no-CApath -no-CAstore -untrusted "$INTERMEDIATES" "$LEAF"
openssl s_client -connect "${APPROVED_IPV4}:443" -servername "$APPROVED_HOST" \
  -verify_hostname "$APPROVED_HOST" -verify_return_error -CAfile "$ROOT_CA" \
  -no-CApath -no-CAstore -tls1_2 -cipher ECDHE-RSA-AES128-GCM-SHA256 \
  -alpn http/1.1 -brief </dev/null
curl --noproxy '*' --cacert "$ROOT_CA" --tlsv1.2 --tls-max 1.2 \
  --resolve "$APPROVED_HOST:443:$APPROVED_IPV4" --max-time 15 \
  -sS -w '\nHTTP %{http_code}\n' "https://$APPROVED_HOST/v1/device/telemetry"
~~~

In this example the unsigned GET returns a contract 404. It is an endpoint/proxy check, not evidence of device authentication. A separate exact-SNI TLS request with a wrong HTTP Host must return 421. A deliberately wrong SNI or unrelated trust root must not establish a verified application session. Check that public port 80 and public origin 8443 remain closed, and that only the approved IPv4 accepts test TCP 443. Capture verified TLS 1.2, cipher, hostname, issuer and validity status privately. Desktop TLS compatibility alone leaves cellular/BearSSL behavior unverified. [OpenSSL client verification options](https://docs.openssl.org/3.6/man1/openssl-s_client/)

After validating the name, freshly resolve its public IPv4 immediately before providing the transit address to the board. Use the number for TCP routing alone. Keep SNI, certificate verification and Host bound to the full approved name. Do not use a permanent embedded IP, trust an arbitrary manually guessed route, enable modem-managed SSL or bypass validation if the real handshake fails.

## Renewal and rollback

Assign a renewal owner and expiration alert. Renew through the isolated DNS-01 authority and stage the new chain/key in private regular files. Independently verify SAN, CA and root fingerprint, key match, TLS 1.2 and approved ESP32 compatibility before a controlled drain and restart. A changed root, hostname or key trust profile needs explicit review, corresponding firmware trust update if required, and revalidation. Never use HTTP fallback or revert to an expired or untrusted certificate. Restrict ingress again after the hardware window and retain only redacted evidence.
