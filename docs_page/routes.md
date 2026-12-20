# Connection routes

<p class="open-rfc-lead">Route selection is explicit. A parameter that changes authentication, transport, serialization, or identity may not disappear during normalization.</p>

| Route | Support in a published 0.x beta |
|---|---|
| Direct application server | Supported for the documented classic RFC/password API and representative one-run paths. MYSAPSSO2 ticket logon is an offline-tested preview, not part of this live-qualified claim. Project tests do not yet cover dedicated large-data, disposition, metadata, recovery, principal-isolation, transaction, value, and contention cases on both selected SAP releases. |
| Message server | Unsupported preview. Implemented and tested offline, but unsupported by this release. The classic route is unencrypted and trusts the configured message server to select the application server. |
| SAProuter | Unsupported preview. Implemented and tested offline, but unsupported by this release. Routing alone does not add encryption or peer authentication. |
| Cloud Connector TCP/SOCKS5 | Unsupported preview for direct explicit-user classic RFC. Implemented with an explicit TCP mapping; Cloud Connector cannot enforce RFC function-module resources on this opaque route. |
| Cloud Connector RFC proxy / principal propagation | Unsupported. The RFC-proxy endpoint is a different protocol; upgrade, propagated identity, and RFC-proxy business invocation remain outside the boundary. |
| WebSocket RFC | Unsupported preview. The first beta fails closed before business I/O; WebSocket business invocation is outside the supported boundary. |
| MYSAPSSO2 ticket | Unsupported preview. Implemented for classic routes and tested through a scripted CPIC peer, but not yet qualified with a disposable ticket on both documented live beta systems. |
| SNC, other SSO mechanisms, X.509 | Unsupported; parameters must be rejected before network I/O. |

## Direct parameters

```js
{
  ashost: "app.example.invalid",
  sysnr: "00",
  client: "001",
  user: process.env.SAP_USER,
  passwd: process.env.SAP_PASSWD,
  lang: "EN"
}
```

For the MYSAPSSO2 preview, keep `user` and replace `passwd` with
`mysapsso2: process.env.SAP_MYSAPSSO2`. Exactly one credential is allowed. The
connector canonicalizes percent escapes and SAP's cookie `!` substitution,
sends CPIC ticket field `0x0670`, and omits the password field. This changes
authentication only; it does not encrypt or authenticate the network peer.

## Non-Unicode partners (preview)

The gateway reports the partner's SAP code page during the handshake, and
open-rfc selects the matching text encoding. There is nothing to configure.

| Partner | Code pages | Status |
|---|---|---|
| Unicode, little-endian | 4103 | Supported |
| Non-Unicode, Western European (ISO 8859-1) | 1100 | Preview; tried on live SAP_BASIS 7.00 (kernel 7.00) and 7.02 (kernel 7.22) systems |
| Non-Unicode, other single-byte | 1160, 1401, 1404, 1500, 1504, 1610, 1614, 1700, 1704, 1800, 1804, 1900, 1904, 8600, 8604, 8700, 8704 | Preview; character tables tested offline only |
| Non-Unicode, double-byte (for example Japanese, Chinese, Korean) | 8000, 8300, 8400, 8500 and others | Rejected before logon |
| Unicode, big-endian | 4102 | Rejected before logon |
| MDMP | Depends on the logon language | Unsupported |

On a non-Unicode partner:

- `CHAR`-like values can hold only characters of the partner's code page. A
  value that does not fit, such as `€` on code page 1100, is refused with a
  `RangeError` before the call is sent. It is never replaced or truncated.
- `STRING` and recursive xRFC values travel as UTF-8, so open-rfc sends them
  unchanged. The partner converts them to its own code page and may replace
  characters it does not have; open-rfc cannot detect that.
- A logon reply that names another code page than the gateway is rejected, to
  avoid decoding text with the wrong characters.
- Text stored under another code page, as on an MDMP system, decodes to wrong
  characters, as it does with the SAP NW RFC SDK. open-rfc cannot recognize an
  MDMP system that reports one matching code page.
- Raw [callback](api.md#client-and-call-options) values must use the partner's encoding. Read
  `connectionInfo.partnerCodepage` and `connectionInfo.partnerBytesPerChar`.
- Requests above 28,000 bytes use CPIC streaming by default, as on any
  direct route. Large replies need no setting.
- SAP_BASIS 7.00 is recognized by its logon reply. It has no
  `RFC_METADATA_GET`, so functions with nested types use
  `DDIF_FIELDINFO_GET` and `RFC_GET_NAMETAB` instead. The first call of such a
  function needs several lookups. A Unicode 7.00 system has not been tried.

## Message-server parameters (unsupported preview)

```js
{
  mshost: "message.example.invalid",
  msserv: "3600",
  r3name: "SYS",
  group: "PUBLIC",
  client: "001",
  user: process.env.SAP_USER,
  passwd: process.env.SAP_PASSWD,
  lang: "EN"
}
```

These parameters select the implemented preview route. The connector chooses a
backend from the requested logon group and then opens ordinary classic RFC to
that server. Neither leg supplies transport encryption or peer authentication.
The same `user` plus `mysapsso2` substitution is implemented for this route.
The route is outside this release's beta support. Do not use a successful
preview connection as proof that a deployment is supported; consult the
status page shipped with a later exact version before assuming this changed.

## Cloud Connector TCP/SOCKS5 (unsupported preview)

This route tunnels the existing direct CPIC/NI transport through the BTP
Connectivity service's documented SOCKS5 endpoint. It requires a Cloud
Connector TCP system mapping whose virtual host and port target the on-premise
SAP gateway (`33NN`). It does not use `onpremise_proxy_rfc_port`.

```js
{
  ashost: process.env.SAP_ASHOST,
  gwhost: process.env.CC_VIRTUAL_HOST,
  gwserv: process.env.CC_VIRTUAL_PORT,
  client: process.env.SAP_CLIENT,
  user: process.env.SAP_USER,
  passwd: process.env.SAP_PASSWD,
  connectivity_socks5_proxy_host: process.env.CONNECTIVITY_PROXY_HOST,
  connectivity_socks5_proxy_port: process.env.CONNECTIVITY_SOCKS5_PROXY_PORT,
  connectivity_socks5_access_token: process.env.CONNECTIVITY_ACCESS_TOKEN,
  connectivity_socks5_location_id: process.env.CONNECTIVITY_LOCATION_ID,
}
```

The caller obtains the raw, short-lived access token from the Connectivity
service binding and must recreate the client or pool before it expires. Do not
prefix the token with `Bearer `. Host, SOCKS5 port, and token are required
together; the location ID is optional.

The route rejects RFC-proxy parameters, principal propagation, SAProuter,
message-server, and WebSocket combinations before socket I/O. Because a TCP
mapping is opaque, enforce the exact RFM allowlist with the named user's
`S_RFC` role. On Cloud Foundry the tunnel is scoped to the connected
subaccount; Cloud Connector's Trusted Applications allowlist is Neo-only.
Isolate production subaccounts and spaces, restrict Connectivity
service-binding access, and expose only the exact virtual host and gateway port.
See [Configuration](configuration.md#btp-connectivity-socks5-preview) for the
complete mapping and credential checklist.
