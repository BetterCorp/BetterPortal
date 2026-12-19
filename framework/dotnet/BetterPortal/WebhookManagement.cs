using System.Text;
using Node = System.Collections.Generic.Dictionary<string, object?>;

namespace BetterPortal;

public sealed partial class Service
{
    internal ConfigApi WebhookAuthority => configApi;
    internal SnapshotState CurrentWebhookSnapshot => state is { } current && WebhookFresh(current)
        ? current : throw new RequestException(503, "Webhook settings unavailable");
}

public sealed partial class ServiceWebhooks
{
    public Service Publisher => service;
    private static readonly HttpClient Registration = new(new SocketsHttpHandler {
        AllowAutoRedirect = false, UseCookies = false, UseProxy = false
    }) { Timeout = TimeSpan.FromSeconds(10), MaxResponseContentBufferSize = 4 * 1024 * 1024 };

    /// <summary>Validate browser origins before reading request bodies or verifying credentials.
    /// Preflight announces the ticket header by name and never supplies its value.</summary>
    public Dictionary<string, string> CorsHeaders(string operation, IReadOnlyList<string> methods, string? appId,
        IReadOnlyDictionary<string, string> headers, bool preflight)
    {
        var origin = headers.GetValueOrDefault("origin");
        if (!preflight && origin is null) return new() { ["vary"] = "Origin" };
        var requested = headers.GetValueOrDefault("access-control-request-method");
        if (preflight && (requested is null || !methods.Contains(requested)))
            throw new CorsDeniedException("Webhook method is not allowed");
        var names = headers.GetValueOrDefault("access-control-request-headers");
        bool Requests(string name) => preflight && names?.Split(',', StringSplitOptions.TrimEntries)
            .Contains(name, StringComparer.OrdinalIgnoreCase) == true;
        Dictionary<string, string> result;
        if (headers.ContainsKey("x-bp-webhook-ticket") || Requests("x-bp-webhook-ticket"))
        {
            if (operation is not ("status" or "deliveries" or "test"))
                throw new CorsDeniedException("Ticket cannot manage subscriptions");
            result = service.ConfigHeaders(headers, preflight);
        }
        else
        {
            appId ??= headers.GetValueOrDefault("x-bp-app-id");
            if (appId is null && !Requests("x-bp-app-id"))
                throw new CorsDeniedException("Webhook app is required");
            var policy = service.CurrentWebhookSnapshot.Snapshot.WebhookOrigin(appId, origin)
                ?? throw new CorsDeniedException("Webhook origin is not allowed");
            var cors = new Cors(policy, methods);
            result = preflight ? cors.Preflight(origin, requested, names) : cors.Headers(origin);
        }
        if (preflight) result["access-control-allow-methods"] = string.Join(", ", methods.Append("OPTIONS"));
        result["access-control-allow-credentials"] = "true";
        result["cache-control"] = "private, no-store";
        return result;
    }

    /// <summary>Expose only the publisher's scoped owner operations and ticket-bound diagnostics.</summary>
    public async Task<(int Status, object? Value)> HandleAsync(string method, string operation, string? targetId,
        string? appId, string? serviceId, IReadOnlyDictionary<string, string> headers, object? body = null, int limit = 50,
        CancellationToken cancellation = default)
    {
        if (targetId is not null && !Guid.TryParseExact(targetId, "D", out _)) throw new RequestException(404, "Webhook unavailable");
        var diagnostics = operation is "status" or "deliveries" or "test";
        var allowed = operation switch {
            "events" => targetId is null && method == "GET",
            "targets" => targetId is null ? method is "GET" or "POST" : method is "PATCH" or "DELETE",
            "status" or "deliveries" => targetId is not null && method == "GET",
            "test" => targetId is not null && method == "POST",
            _ => false
        };
        if (!allowed) throw new RequestException(405, "Invalid webhook operation");
        var current = service.CurrentWebhookSnapshot;
        using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(service.Stopping, cancellation, current.Retirement.Token);
        var token = lifetime.Token;
        var target = diagnostics ? ClientContract.Items(current.Config, "webhookTargets").SingleOrDefault(t => Equals(t["id"], targetId)) : null;
        var authority = service.WebhookAuthority;
        if (headers.TryGetValue("x-bp-webhook-ticket", out var ticket))
        {
            if (headers.ContainsKey("origin")) _ = service.ConfigHeaders(headers);
            if (target is null) throw new RequestException(404, "Webhook unavailable");
            try
            {
                var claims = await authority.Authorize((string)target["serviceId"]!, new Dictionary<string, string> {
                    ["authorization"] = "Bearer " + ticket
                }, operation == "test" ? "webhook.test" : "webhook.read", token);
                if (!Equals(claims["tenantId"], target["tenantId"]) || !Equals(claims.GetValueOrDefault("bindingId"), targetId))
                    throw new TokenException("Wrong ticket scope");
            }
            catch (TokenException) { throw new RequestException(403, "Invalid webhook ticket"); }
        }
        else
        {
            appId ??= headers.GetValueOrDefault("x-bp-app-id");
            var app = ClientContract.Items(current.Config, "apps").SingleOrDefault(a => Equals(a["id"], appId));
            if (app is null || app["tenantId"] is not string tenantId || app.GetValueOrDefault("auth") is not Node policy
                || policy.GetValueOrDefault("serviceId") is not string authId || current.Snapshot.ById(tenantId, appId!) is not { } scope)
                throw new RequestException(404, "App authentication unavailable");
            // The snapshot may have changed since the host validated the request headers.
            if (headers.TryGetValue("origin", out var origin) && !scope.OriginPolicy.Allows(origin))
                throw new CorsDeniedException("Webhook origin is not allowed");
            service.WebhookSnapshot(tenantId);
            var identity = ((Node?)current.Config.GetValueOrDefault("serviceIdentity"))?.GetValueOrDefault("id");
            var candidates = ClientContract.Items(scope.Tenant, "services").Where(t => identity is not null && t["enabled"] is true
                && (Equals(t["id"], identity) || Equals(t.GetValueOrDefault("sharedServiceId"), identity))).Select(t => (string)t["id"]!).ToArray();
            if (serviceId is null && candidates.Length == 1) serviceId = candidates[0];
            if (serviceId is null || !candidates.Contains(serviceId)) throw new RequestException(404, "Publisher unavailable");
            Node user;
            string bearer;
            try
            {
                var address = TrustedKeys.SecureEndpoint((string)policy["jwksUri"]!, allowQuery: true).AbsoluteUri;
                if (headers.ContainsKey("x-bp-service-authorization") || headers.ContainsKey("x-bp-service-id")
                    || !current.Keys.TryGetValue(((string)policy["expectedIssuer"]!, address), out var keys))
                    throw new TokenException("User authentication required");
                bearer = RequestAuthorization.Bearer(headers.GetValueOrDefault("authorization")) ?? throw new TokenException("Missing user");
                user = await RequestAuthorization.AuthorizeUserAsync(bearer, new Node { ["required"] = true },
                    new AuthContext(tenantId, appId!, policy, keys.ResolveAsync), token);
            }
            catch (TokenException) { throw new RequestException(401, "Invalid user authorization"); }
            token.ThrowIfCancellationRequested();
            if (!ReferenceEquals(current, service.CurrentWebhookSnapshot)) throw new RequestException(503, "Configuration changed");
            if (!diagnostics)
            {
                if (authority.Issuer is null) throw new RequestException(503, "Registration store unavailable");
                var path = operation + (targetId is null ? "" : "/" + targetId);
                var url = authority.Issuer.TrimEnd('/') + "/.well-known/bp/manage/webhooks/" + path
                    + "?appId=" + Uri.EscapeDataString(appId!) + "&serviceId=" + Uri.EscapeDataString(serviceId);
                using var request = new HttpRequestMessage(new HttpMethod(method), url);
                request.Headers.Authorization = new("Bearer", bearer);
                if (method is "POST" or "PATCH")
                {
                    var bytes = Encoding.UTF8.GetBytes(Json.Write(body));
                    if (bytes.Length > 65536) throw new RequestException(413, "Request too large");
                    request.Content = new ByteArrayContent(bytes);
                    request.Content.Headers.ContentType = new("application/json");
                }
                using var response = await Registration.SendAsync(request, token);
                if ((int)response.StatusCode is >= 300 and < 400) throw new RequestException(503, "Registration store unavailable");
                var json = await response.Content.ReadAsStringAsync(token);
                return ((int)response.StatusCode, json.Length == 0 ? null : Json.Read(json));
            }
            if (target is null || !Equals(target.GetValueOrDefault("ownerId"), user["sub"])
                || !Equals(target.GetValueOrDefault("ownerAuthServiceId", authId), authId) || !Equals(target["tenantId"], tenantId)
                || !Equals(target.GetValueOrDefault("appId"), appId) || !Equals(target["serviceId"], serviceId))
                throw new RequestException(404, "Webhook unavailable");
            if (!Permissions.Grants(app, ((IEnumerable<object?>)user["roles"]!).Cast<string>(), serviceId).Contains("webhook"))
                throw new RequestException(403, "Webhook permission required");
        }

        if (!ReferenceEquals(service.WebhookSnapshot((string)target["tenantId"]!), current)) throw new RequestException(503, "Configuration changed");
        if (operation == "test")
        {
            var scope = new WebhookScope((string)target["tenantId"]!, (string?)target.GetValueOrDefault("appId"),
                (string)target["serviceId"]!, (string)target["eventId"]!);
            if (await Check(current, scope, target, token) is null) throw new RequestException(403, "Webhook disabled or unauthorized");
            var job = new Job(Guid.CreateVersion7().ToString(), scope, Fingerprint(target), default, 0, "", []);
            token.ThrowIfCancellationRequested();
            var status = await Send(current, target, job, new { test = true }, token);
            var ok = status is >= 200 and < 300;
            return (ok ? 202 : 502, new { ok, status });
        }
        var result = await StatusAsync(targetId!, token);
        token.ThrowIfCancellationRequested();
        var runs = result.Runs.Select(run => new { id = run.Id, state = run.State, attempt = run.Attempt, at = run.Time, httpStatus = run.HttpStatus });
        if (operation == "deliveries") return (200, runs.Take(Math.Clamp(limit, 0, 100)).ToArray());
        return (200, new { pending = result.Pending, nextAttemptAt = result.NextAttempt, lastAttempt = runs.FirstOrDefault(),
            enabled = target["enabled"], disabledReason = target.GetValueOrDefault("disabledReason") });
    }
}
