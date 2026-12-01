# BetterPortal BSB Integration

Thin Node.js integration package that connects BetterPortal core contracts to BSB observability and runtime primitives.

Control-plane URLs must use HTTPS. HTTP is allowed only for `localhost`, `127.0.0.1`, or `[::1]`; userinfo, query strings, and fragments are rejected. Credential-bearing control-plane requests do not follow redirects, so configure the final URL directly.

## Non-multipart request capacity

`betterportal.maxJsonBodyBytes` sets the host's encoded-byte bound for registered
non-multipart POST, PUT and PATCH bodies, including JSON and URL-encoded forms.
It defaults to 1 MiB. Configure it through the normal authorized BSB host
configuration, then restart the service:

```json
{ "betterportal": { "maxJsonBodyBytes": 67108864 } }
```

Only positive safe integers are accepted. The adapter validates and captures the
bound when routes register; request data and later configuration-object mutation
cannot select it. Nested `betterportal` configuration retains precedence over the
legacy flat configuration. This is a host setting, not tenant/app scoped service
configuration or a preview credential override.

The bound counts actual UTF-8 bytes, including base64 and JSON envelopes. It does
not change multipart, management/protocol endpoint, response or downstream client
limits. Owner validation and ingress limits still apply. For example, Cloud Run's
HTTP/1 request cap can reject a request that this host would accept. Verify the
complete production route before advertising larger owner capacity.
