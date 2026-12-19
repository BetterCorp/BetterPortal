using BetterPortal;
using BetterPortal.AspNetCore;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Node = System.Collections.Generic.Dictionary<string, object?>;

internal static class HealthChecks
{
    private const string Tenant = "01952200-0000-7000-8000-000000000001";
    private const string App = "01952200-0000-7000-8000-000000000002";
    private const string Other = "01952200-0000-7000-8000-000000000003";
    private const string Issuer = "https://auth.example";
    private const string Audience = "management";
    private sealed class Gate
    {
        internal TaskCompletionSource Started = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal TaskCompletionSource Release = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }
    /// <summary>Fail the suite when a protocol or authorization invariant does not hold.</summary>
    private static void Require(bool condition, string message)
    {
        if (!condition) throw new Exception(message);
    }
    /// <summary>Assert that anonymous or rejected callers receive only current readiness.</summary>
    private static void Public(Node value, bool ready = true) =>
        Require(value.Count == 1 && Equals(value.GetValueOrDefault("ok"), ready), "Unexpected public health: " + Json.Write(value));
    /// <summary>Create a quiet, disposable Kestrel host on an available loopback port.</summary>
    private static WebApplication Host()
    {
        var builder = WebApplication.CreateBuilder();
        builder.Logging.ClearProviders(); builder.WebHost.UseUrls("http://127.0.0.1:0");
        return builder.Build();
    }
    /// <summary>Read the bound loopback address after the test host starts.</summary>
    private static string Address(WebApplication app) => app.Services.GetRequiredService<IServer>()
        .Features.Get<IServerAddressesFeature>()!.Addresses.Single();
    /// <summary>Normalize and own JSON containers so policy mutations cannot alter shared fixtures.</summary>
    private static Node Copy(Node value) => (Node)Json.Read(Json.Write(value))!;
    /// <summary>Build a single active management scope trusting only the test JWKS endpoint.</summary>
    private static Node Snapshot(string jwks) => new()
    {
        ["managementOrigins"] = Array.Empty<object>(),
        ["configManagement"] = new Node { ["adminTenantId"] = Tenant, ["managementAppId"] = App },
        ["tenants"] = new[] { new Node { ["id"] = Tenant, ["slug"] = "tenant", ["title"] = "Tenant", ["active"] = true, ["services"] = Array.Empty<object>() } },
        ["apps"] = new[] { new Node { ["id"] = App, ["tenantId"] = Tenant, ["slug"] = "management", ["title"] = "Management",
            ["hostnames"] = new[] { "app.test" }, ["auth"] = new Node { ["serviceId"] = Other, ["expectedIssuer"] = Issuer,
                ["expectedAudience"] = Audience, ["jwksUri"] = jwks, ["roles"] = Array.Empty<object>() } } }
    };
    /// <summary>Locate a normalized tenant or app fixture for a targeted policy mutation.</summary>
    private static Node First(Node value, string key) => ((List<object?>)value[key]!)[0] as Node ?? throw new Exception("Missing " + key);
    /// <summary>Create current access claims whose scope and purpose can be independently varied.</summary>
    private static Node Claims() => new()
    {
        ["iss"] = Issuer, ["aud"] = Audience, ["sub"] = "management-user", ["realm"] = "runtime",
        ["tenantId"] = Tenant, ["appId"] = App, ["roles"] = Array.Empty<string>(), ["jti"] = Guid.NewGuid().ToString(),
        ["iat"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds(), ["exp"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds() + 600, ["tokenType"] = "access"
    };
    private sealed class ManualClock : TimeProvider
    {
        private long ticks;
        private int reads;
        public int Reads => Volatile.Read(ref reads);
        public override long TimestampFrequency => TimeSpan.TicksPerSecond;
        public override long GetTimestamp()
        {
            var value = Interlocked.Read(ref ticks);
            Interlocked.Increment(ref reads);
            return value;
        }
        public void Advance(int seconds) => Interlocked.Add(ref ticks, TimeSpan.FromSeconds(seconds).Ticks);
    }

    private static async Task WebhookFreshnessChecks()
    {
        var path = Directory.CreateTempSubdirectory("bp-webhook-freshness-");
        try
        {
            var clock = new ManualClock();
            var serviceId = Guid.CreateVersion7().ToString();
            var targetId = Guid.CreateVersion7().ToString();
            var createdAt = DateTime.UtcNow.ToString("O");
            var snapshot = new {
                serviceIdentity = new { id = serviceId },
                tenants = new[] { new { id = Tenant, slug = "tenant", title = "Tenant",
                    services = new[] { new { id = serviceId, hostname = "https://clients.example.test", createdAt } } } },
                apps = new[] { new { id = App, tenantId = Tenant, slug = "app", title = "App", hostnames = new[] { "example.test" } } },
                managementOrigins = Array.Empty<string>(),
                webhookTargets = new[] { new { id = targetId, tenantId = Tenant, appId = App, serviceId, eventId = "changed", maxAttempts = 1,
                    url = "https://127.0.0.1/", secret = "sample-signing-value", createdAt, permissions = Array.Empty<string>() } }
            };
            var declaration = Contracts.Parse<BetterPortal.Generated.ManifestDeclarationInput>("ManifestDeclarationSchema", new {
                pluginId = "org.example.clients", version = "1.0.0", title = "Clients", description = "Client events",
                webhooks = new[] { new { id = "changed", title = "Changed", payloadSchema = AnyVali.V.Export(AnyVali.V.String()) } }
            });
            var gate = new Gate();
            var polls = 0;
            var events = System.Threading.Channels.Channel.CreateUnbounded<string>();
            await using var control = Host();
            control.MapPost("/.well-known/bp/sync/poll", async (HttpContext ctx) =>
            {
                if (Interlocked.Increment(ref polls) > 1)
                {
                    gate.Started.TrySetResult();
                    await gate.Release.Task.WaitAsync(ctx.RequestAborted);
                }
                return Results.Json(snapshot);
            });
            control.MapGet("/.well-known/bp/sync", async (HttpContext ctx) =>
            {
                ctx.Response.ContentType = "text/event-stream";
                await ctx.Response.StartAsync();
                await ctx.Response.Body.FlushAsync(ctx.RequestAborted);
                await foreach (var frame in events.Reader.ReadAllAsync(ctx.RequestAborted))
                {
                    await ctx.Response.WriteAsync(frame, ctx.RequestAborted);
                    await ctx.Response.Body.FlushAsync(ctx.RequestAborted);
                }
            });
            await control.StartAsync();
            await using var service = new Service(new Registry([]), declaration, managed: true, timeProvider: clock);
            await using var sync = new ControlPlaneSync(service, Address(control), "fixture", retryDelay: TimeSpan.FromMilliseconds(20));
            var hooks = service.OpenWebhooks(path.FullName);
            var scope = new WebhookScope(Tenant, App, serviceId, "changed");
            async Task Until(Func<bool> ready)
            {
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                while (!ready()) await Task.Delay(5, timeout.Token);
            }
            Require(!service.WebhooksReady && await sync.StartAsync() && service.WebhooksReady, "Poll did not confirm webhook settings");
            await Until(() => sync.Status.Phase == "connected");
            clock.Advance(50);
            var reads = clock.Reads;
            const string heartbeat = "event: heartbeat\ndata: keepalive\n\n";
            await events.Writer.WriteAsync(heartbeat + heartbeat);
            await Until(() => clock.Reads >= reads + 3);
            clock.Advance(20);
            Require(service.WebhooksReady && polls == 1, "Healthy idle stream expired");
            Require((await hooks.EmitAsync(scope, "queued", "one")).Count == 1, "Fresh publisher did not queue");
            try
            {
                await hooks.EmitAsync(scope, "late", "two", (_, data, _) => { clock.Advance(40); return Task.FromResult(data); });
                throw new Exception("Stale preparation published");
            }
            catch (AggregateException error) when (error.InnerException is ClientException { Status: 503 }) { }
            Require(service.Ready && !service.WebhooksReady, "Webhook expiry affected unrelated request readiness");
            try { await hooks.EmitAsync(scope, "stale", "three"); throw new Exception("Stale publication allowed"); }
            catch (ClientException error) when (error.Status == 503) { }
            try
            {
                await hooks.HandleAsync("POST", "test", targetId, null, null, new Dictionary<string, string> { ["x-bp-webhook-ticket"] = "unused" });
                throw new Exception("Stale test request allowed");
            }
            catch (RequestException error) when (error.Status == 503) { }
            await hooks.DrainAsync();
            Require(await hooks.StatusAsync(targetId) is { Pending: 1, Runs.Count: 0 }, "Stale queue was attempted");
            await events.Writer.WriteAsync(heartbeat);
            await gate.Started.Task.WaitAsync(TimeSpan.FromSeconds(5));
            Require(!service.WebhooksReady, "Late heartbeat reactivated stale configuration");
            // Keep the retired HTTP response from consuming frames for the new connection.
            events.Writer.TryComplete();
            events = System.Threading.Channels.Channel.CreateUnbounded<string>();
            gate.Release.TrySetResult();
            await Until(() => service.WebhooksReady && sync.Status.Phase == "connected");
            await hooks.DrainAsync();
            var status = await hooks.StatusAsync(targetId);
            Require(status.Pending == 0 && status.Runs.Single() is { State: "failed", Attempt: 1 }, "Reconnection or target attempt limit failed");
            gate = new Gate();
            events.Writer.TryComplete();
            await gate.Started.Task.WaitAsync(TimeSpan.FromSeconds(5));
            clock.Advance(61);
            Require(service.Ready && !service.WebhooksReady, "Disconnected publisher kept running");
            events = System.Threading.Channels.Channel.CreateUnbounded<string>();
            gate.Release.TrySetResult();
            await Until(() => service.WebhooksReady && sync.Status.Phase == "connected");
            await events.Writer.WriteAsync("event: config\ndata: {}\n\n");
            await Until(() => sync.Status.LastError == "invalid_update");
            Require(!service.WebhooksReady, "Invalid update left webhook policy usable");
        }
        finally { path.Delete(true); }
    }

    private static async Task WebhookAccess()
    {
        var path = Directory.CreateTempSubdirectory("bp-webhook-mgmt-");
        try
        {
            var key = KeyPair.Generate();
            var serviceId = Guid.CreateVersion7().ToString();
            var targetId = Guid.CreateVersion7().ToString();
            var createdAt = DateTime.UtcNow.ToString("O");
            await using var control = Host();
            control.MapGet("/jwks", () => Results.Json(new { keys = new[] { key.PublicJwk() } }));
            control.MapGet("/.well-known/bp/manage/webhooks/targets", (HttpContext ctx) =>
                ctx.Request.Query["appId"] == App && ctx.Request.Query["serviceId"] == serviceId && ctx.Request.Headers.Authorization.Count == 1
                    ? Results.Json(Array.Empty<object>()) : Results.BadRequest());
            await control.StartAsync();
            var origin = Address(control);
            var snapshot = Copy(Snapshot(origin + "/jwks"));
            snapshot["managementOrigins"] = new[] { "https://admin.example.test" };
            snapshot["serviceIdentity"] = new { id = serviceId };
            First(snapshot, "tenants")["services"] = new[] { new { id = serviceId, createdAt, hostname = "https://clients.example.test" } };
            ((Node)First(snapshot, "apps")["auth"]!)["roles"] = new[] { new { id = "member", title = "Member",
                servicePermissions = new[] { new { serviceId, permissions = new[] { "webhook" } } } } };
            snapshot["webhookTargets"] = new[] { new { id = targetId, serviceId, tenantId = Tenant, appId = App,
                ownerId = "member", ownerAuthServiceId = Other, createdAt, enabled = false,
                eventId = "changed", url = "https://sink.example.test", secret = "sample-signing-value" } };
            var declaration = new BetterPortal.Generated.ManifestDeclarationInput {
                PluginId = "org.example.clients", Title = "Clients", Description = "Client events", Version = "1.0.0" };
            await using var service = new Service(new Registry([]), declaration, new ScopedConfig(snapshot),
                configApi: new ConfigApi(issuer: origin, jwksUri: origin + "/jwks"));
            await using var host = Host();
            host.MapBetterPortal(service, webhooks: service.OpenWebhooks(path.FullName));
            await host.StartAsync();
            using var client = new HttpClient(new SocketsHttpHandler { UseProxy = false }) { BaseAddress = new Uri(Address(host)) };
            string Owner(string id)
            {
                var claims = Claims();
                claims["sub"] = id;
                claims["roles"] = new[] { "member" };
                return "Bearer " + Tokens.Sign(key, claims, TokenPurpose.Access);
            }
            string Ticket(string bindingId, string action) => Tokens.Sign(key, new Node {
                ["iss"] = origin, ["aud"] = Tokens.ConfigTicketAudience, ["sub"] = "operator", ["realm"] = "control-plane",
                ["tenantId"] = Tenant, ["serviceId"] = serviceId, ["bindingId"] = bindingId, ["actions"] = new[] { action },
                ["jti"] = Guid.CreateVersion7().ToString(), ["iat"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds(),
                ["exp"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds() + 60
            }, TokenPurpose.ConfigTicket);
            async Task Probe(int status, string? user = null, string? ticket = null, bool list = false)
            {
                var route = "/.well-known/bp/webhooks/targets" + (list ? "" : "/" + targetId + "/status") + "?appId=" + App;
                using var request = new HttpRequestMessage(HttpMethod.Get, route);
                if (ticket is not null) request.Headers.Add("X-BP-Webhook-Ticket", ticket);
                if (user is not null) request.Headers.Add("Authorization", Owner(user));
                using var response = await client.SendAsync(request);
                var body = await response.Content.ReadAsStringAsync();
                Require((int)response.StatusCode == status && response.Headers.CacheControl?.NoStore == true &&
                    !body.Contains("sample-signing-value"), $"Unexpected webhook management response {response.StatusCode} for expected {status}");
            }
            async Task Browser(int status, string caller, string route, string? method = null,
                string? credential = null, string? requested = null, string? selectedApp = null, bool allow = true)
            {
                var query = selectedApp is null ? "" : "?appId=" + selectedApp;
                using var request = new HttpRequestMessage(method is null ? HttpMethod.Get : HttpMethod.Options,
                    "/.well-known/bp/webhooks/" + route + query);
                request.Headers.Add("Origin", caller);
                if (method is not null)
                {
                    request.Headers.Add("Access-Control-Request-Method", method);
                    request.Headers.Add("Access-Control-Request-Headers", requested ?? "authorization, content-type");
                }
                if (credential == "user") request.Headers.Add("Authorization", Owner("member"));
                if (credential == "header") { request.Headers.Add("Authorization", Owner("member")); request.Headers.Add("X-BP-App-Id", App); }
                if (credential == "ticket") request.Headers.Add("X-BP-Webhook-Ticket", Ticket(targetId, "webhook.read"));
                using var response = await client.SendAsync(request);
                Require((int)response.StatusCode == status && response.Headers.CacheControl?.NoStore == true &&
                    response.Headers.Vary.Contains("Origin"), $"Webhook CORS {route} {method}: {response.StatusCode}, expected {status}");
                Require(response.Headers.TryGetValues("Access-Control-Allow-Origin", out var origins) == allow &&
                    (!allow || origins!.Single() == caller), "Incorrect webhook CORS origin");
                if (!allow) return;
                Require(response.Headers.GetValues("Access-Control-Allow-Credentials").Single() == "true", "Webhook CORS credentials");
                if (method is null) return;
                Require((await response.Content.ReadAsByteArrayAsync()).Length == 0 &&
                    response.Headers.Vary.Contains("Access-Control-Request-Headers") &&
                    response.Headers.GetValues("Access-Control-Allow-Methods").Single().Split(", ").Contains(method) &&
                    response.Headers.GetValues("Access-Control-Allow-Headers").Single().Contains((requested ?? "authorization").ToLowerInvariant()),
                    "Incorrect webhook preflight headers");
            }
            const string appOrigin = "https://app.test";
            const string adminOrigin = "https://admin.example.test";
            const string ticketHeader = "X-BP-Webhook-Ticket";
            var statusRoute = "targets/" + targetId + "/status";
            await Browser(204, adminOrigin, statusRoute, "GET", requested: ticketHeader);
            await Browser(204, adminOrigin, "targets/" + targetId + "/test", "POST", requested: ticketHeader);
            await Browser(403, appOrigin, statusRoute, "GET", requested: ticketHeader, selectedApp: App, allow: false);
            await Browser(403, adminOrigin, "targets", "GET", requested: ticketHeader, allow: false);
            await Browser(403, adminOrigin, statusRoute, "POST", requested: ticketHeader, allow: false);
            await Browser(200, adminOrigin, statusRoute, credential: "ticket");
            await Browser(403, appOrigin, statusRoute, credential: "ticket", selectedApp: App, allow: false);
            await Browser(204, appOrigin, "targets", "POST", selectedApp: App);
            await Browser(204, appOrigin, "targets/" + targetId, "PATCH", selectedApp: App);
            await Browser(204, appOrigin, "targets/" + targetId, "DELETE", selectedApp: App);
            await Browser(204, appOrigin, "events", "GET", requested: "X-BP-App-Id");
            await Browser(403, appOrigin, statusRoute, "POST", selectedApp: App, allow: false);
            await Browser(403, adminOrigin, statusRoute, "GET", selectedApp: App, allow: false);
            await Browser(403, appOrigin, statusRoute, "GET", selectedApp: Other, allow: false);
            await Browser(200, appOrigin, statusRoute, credential: "header");
            await Browser(200, appOrigin, "targets", credential: "user", selectedApp: App);
            await Browser(401, appOrigin, statusRoute, selectedApp: App);
            await Browser(403, adminOrigin, statusRoute, credential: "user", selectedApp: App, allow: false);
            await Probe(401);
            await Probe(404, "different");
            await Probe(200, "member");
            await Probe(200, "member", list: true);
            await Probe(403, ticket: Ticket(targetId, "webhook.test"));
            await Probe(403, ticket: Ticket(Other, "webhook.read"));
            await Probe(200, ticket: Ticket(targetId, "webhook.read"));
            await Probe(404, ticket: Ticket(targetId, "webhook.read"), list: true);
        }
        finally { path.Delete(true); }
    }

    private sealed record RequiredOutput
    {
        public required string Id { get; init; }
        [System.Text.Json.Serialization.JsonRequired]
        public string Private { get; init; } = "fallback";
    }

    private sealed record Subscriber(bool Allowed) : IPermissionContext
    {
        public bool Can(string permission) => Allowed && permission == "details";
    }

    private static async Task ProjectedOutputs()
    {
        var schema = AnyVali.V.Object(new()
        {
            ["Id"] = AnyVali.V.String(),
            ["Private"] = Permissions.Permission("details", AnyVali.V.String())
        });
        static RequiredOutput Produce(string value) => new() { Id = value, Private = "restricted" };
        var handler = new Handler<object?, object?, object?, object?, RequiredOutput>(schema,
            _ => ValueTask.FromResult(Produce("handler")), renderers: [
                new Renderer<Node>(new() { Renderer = "bootstrap5" }, (value, _) => Json.Write(value))
            ]);
        var scope = new ScopedConfig(Snapshot(Issuer + "/jwks")).ById(Tenant, App)!;
        var request = new RequestContext(scope, new(), "GET", "/");
        var output = await handler.Invoke(request, new Node());
        Require(Json.Write(output) == """{"Id":"handler"}""", "Handler restored a withheld field");
        var presentation = RenderContext.Create(request, "guarded", "/", "bootstrap5", "page", "page", null, 200, new Node(), new Node());
        Require(await handler.Renderers.Single().RenderUntyped(output, presentation) == Json.Write(output), "Renderer restored a withheld field");

        static async IAsyncEnumerable<StreamValue<RequiredOutput, RequiredOutput>> Rows(
            HandlerContext<object?, object?, object?, object?> context,
            [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken cancellation)
        {
            await Task.CompletedTask;
            yield return StreamValue<RequiredOutput, RequiredOutput>.Item(Produce("item"));
            yield return StreamValue<RequiredOutput, RequiredOutput>.Summary(Produce("summary"));
        }
        var finite = new FiniteHandler<object?, object?, object?, object?, RequiredOutput, RequiredOutput>(
            schema, Rows, summary: schema, streamRenderers: [new StreamRenderers<Node, Node>("bootstrap5",
                (_, _) => ValueTask.FromResult("shell"), (item, _) => ValueTask.FromResult(Json.Write(item)),
                (summary, _) => ValueTask.FromResult(Json.Write(summary)))]);
        scope.App["shell"] = new Node { ["renderer"] = "bootstrap5" };
        await using var response = finite.OpenStream(request, new Node(), true, (_, _, _) => presentation);
        var frames = new List<string>();
        await foreach (var chunk in response.BodyChunks!) frames.Add(System.Text.Encoding.UTF8.GetString(chunk));
        Require(frames.Count == 3 && frames[0].Contains("""{"Id":"item"}""") && frames[1].Contains("""{"Id":"summary"}"""),
            "Finite SSE renderer did not receive projected item and summary");

        await using var transport = new LocalEvents();
        var route = new SseRoute<string, RequiredOutput, Subscriber>("guarded", AnyVali.V.String(), schema,
            (value, _, _) => ValueTask.FromResult(Produce(value)), transport);
        var address = new EventScope(Tenant, App);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await using var limited = await route.Subscribe(address, new(false));
        await using var granted = await route.Subscribe(address, new(true));
        await using var redacted = limited.Read(timeout.Token).GetAsyncEnumerator();
        await using var full = granted.Read(timeout.Token).GetAsyncEnumerator();
        await using var wire = route.Wire(address, new(false), cancellation: timeout.Token).GetAsyncEnumerator();
        await using var rendered = route.Wire(address, new(false),
            (value, _) => ValueTask.FromResult(Json.Write(value)), cancellation: timeout.Token).GetAsyncEnumerator();
        foreach (var id in new[] { "first", "second" })
        {
            var next = wire.MoveNextAsync();
            var nextRendered = rendered.MoveNextAsync();
            await route.Publish(address, id);
            var expected = Json.Write(new { Id = id });
            Require(await redacted.MoveNextAsync() && Json.Write(redacted.Current) == expected, "Limited subscriber output changed");
            Require(await full.MoveNextAsync() && Json.Write(full.Current) == Json.Write(Produce(id)), "Granted subscriber output changed");
            Require(await next && System.Text.Encoding.UTF8.GetString(wire.Current) == "data: " + expected + "\n\n", "Wire restored a withheld field");
            Require(await nextRendered && rendered.Current.SequenceEqual(wire.Current), "Custom SSE renderer received a producer DTO");
        }
    }

    /// <summary>Exercise health authorization, wire policy and lifecycle races against real ASP.NET and JWKS servers.</summary>
    internal static async Task Run()
    {
        await ProjectedOutputs();
        await WebhookFreshnessChecks();
        await WebhookAccess();
        var key = KeyPair.Generate(); var requests = 0; Gate? gate = null;
        await using var peer = Host();
        peer.MapGet("/jwks", async (HttpContext context) =>
        {
            Interlocked.Increment(ref requests);
            var current = gate;
            if (current is not null)
            {
                current.Started.TrySetResult();
                await current.Release.Task.WaitAsync(context.RequestAborted);
            }
            return Results.Json(new { keys = new[] { key.PublicJwk() } });
        });
        peer.MapPost("/.well-known/bp/sync/poll", () => Results.Unauthorized());
        peer.MapGet("/unavailable", () => Results.StatusCode(503));
        await peer.StartAsync();
        var snapshot = Copy(Snapshot(Address(peer) + "/jwks"));
        var declaration = new BetterPortal.Generated.ManifestDeclarationInput
            { PluginId = "com.example.health", Title = "Health", Description = "Health checks", Version = "1.0.0" };
        await using var service = new Service(new Registry([]), declaration, new ScopedConfig(snapshot));
        await using var host = Host();
        host.MapBetterPortal(service);
        await host.StartAsync();
        using var client = new HttpClient(new SocketsHttpHandler { UseProxy = false })
            { BaseAddress = new Uri(Address(host)), Timeout = TimeSpan.FromSeconds(8) };
        var checks = 0;
        /// <summary>Sign a fixture token, optionally varying claims, purpose or signing identity.</summary>
        string Token(Node? overrides = null, KeyPair? signer = null, TokenPurpose purpose = TokenPurpose.Access)
        {
            var claims = Claims();
            if (overrides is not null) foreach (var (name, value) in overrides) claims[name] = value;
            return Tokens.Sign(signer ?? key, claims, purpose);
        }
        /// <summary>Format a bearer credential for direct framework policy checks.</summary>
        Dictionary<string, string> Bearer(string token) => new() { ["authorization"] = "Bearer " + token };
        /// <summary>Issue a health HTTP request and verify status, cache policy and body suppression before inspecting its data.</summary>
        async Task<Node> Probe(string? credential = null, string method = "GET", int status = 200, Dictionary<string, string>? extra = null)
        {
            using var request = new HttpRequestMessage(new HttpMethod(method), "/.well-known/bp/health");
            if (credential is not null) request.Headers.TryAddWithoutValidation("Authorization", credential);
            if (extra is not null) foreach (var (name, value) in extra) request.Headers.TryAddWithoutValidation(name, value);
            using var response = await client.SendAsync(request);
            Require((int)response.StatusCode == status, $"Health {method}: {response.StatusCode} instead of {status}");
            Require(response.Headers.CacheControl is { Private: true, NoStore: true }, "Health cache policy");
            Require(string.Join(", ", response.Headers.GetValues("vary")) == "Authorization", "Health cache variation");
            var body = await response.Content.ReadAsStringAsync();
            checks++;
            if (method == "HEAD" || status == 204) { Require(body.Length == 0, "Health HEAD/preflight has a body"); return new(); }
            return (Node)Json.Read(body)!;
        }
        /// <summary>Assert the bounded operator projection and its expected readiness and manifest-sync state.</summary>
        void Diagnostic(Node value, bool ready = true, string sync = "local")
        {
            Require(value.Count == 6 && Equals(value["ok"], ready) && Equals(value["ready"], ready)
                && Equals(value["pluginId"], "com.example.health") && Equals(value["version"], "1.0.0"), "Diagnostic projection");
            var config = (Node)value["config"]!;
            Require(config.Count == 4 && Convert.ToInt32(config["tenants"]) == 1 && Convert.ToInt32(config["apps"]) == 1, "Diagnostic config projection");
            Require(Equals(((Node)value["manifestSync"]!)["state"], sync), "Diagnostic sync state");
        }
        try
        {
            Public(await Probe());
            foreach (var credential in new[] { "Bearer invalid", "Basic invalid", "Bearer a.b.c", "Bearer " }) Public(await Probe(credential));
            await Probe(method: "HEAD");
            await Probe("Bearer " + Token(), "OPTIONS", 204, new() { ["origin"] = "https://management.test", ["access-control-request-method"] = "GET",
                ["access-control-request-headers"] = "Authorization" });
            Require(requests == 0, "Public/preflight probes attempted authentication network I/O");
            Diagnostic(await Probe("Bearer " + Token()));
            Diagnostic(await Probe("Bearer " + Token(), extra: new() { ["host"] = "unrelated.test", ["x-bp-tenant-id"] = Other, ["x-bp-app-id"] = Other }));
            foreach (var overrides in new[] { new Node { ["appId"] = Other }, new Node { ["tenantId"] = Other },
                new Node { ["iss"] = "https://untrusted.test" }, new Node { ["aud"] = "ordinary-app" },
                new Node { ["iat"] = 1, ["exp"] = 2 }, new Node { ["iat"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds() + 600,
                    ["exp"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds() + 1200 } }) Public(await Probe("Bearer " + Token(overrides)));
            Public(await Probe("Bearer " + Token(new() { ["tokenType"] = "refresh" }, purpose: TokenPurpose.Refresh)));
            Public(await Probe("Bearer " + Token(signer: KeyPair.Generate(key.Kid))));
            Public(await Probe("Bearer " + Token(), extra: new() { ["x-bp-service-id"] = Other }));
            Public(await Probe("Bearer " + Token(), extra: new() { ["x-bp-service-authorization"] = "Bearer invalid" }));
            await Probe("Bearer " + Token(), "HEAD");
            await Probe(method: "POST", status: 405);
            await Probe(method: "GET", status: 400, extra: new() { ["bp-protocol-version"] = "invalid" });
            using (var preflight = new HttpRequestMessage(HttpMethod.Options, "/.well-known/bp/health"))
            {
                preflight.Headers.Add("access-control-request-method", "HEAD");
                using var response = await client.SendAsync(preflight);
                Require(response.StatusCode == System.Net.HttpStatusCode.NoContent
                    && response.Headers.GetValues("access-control-allow-headers").Single().Contains("Authorization"), "Health bearer preflight"); checks++;
            }
            // Replacing live policy revokes an otherwise valid access token.
            foreach (var change in new Action<Node>[] {
                value => ((Node)value["configManagement"]!)["managementAppId"] = Other,
                value => ((Node)value["configManagement"]!)["adminTenantId"] = Other,
                value => First(value, "tenants")["active"] = false,
                value => First(value, "apps").Remove("auth"),
                value => value.Remove("configManagement"),
                value => ((Node)First(value, "apps")["auth"]!)["jwksUri"] = Address(peer) + "/unavailable" })
            {
                var changed = Copy(snapshot); change(changed);
                await service.ApplySnapshot(changed);
                Public(await Probe("Bearer " + Token()));
            }
            await service.ApplySnapshot(snapshot);
            Diagnostic(await Probe("Bearer " + Token()));
            // Readiness and authentication are independent: authorized operators can diagnose an unready managed cache.
            await using (var managed = new Service(new Registry([]), declaration, new ScopedConfig(snapshot), managed: true))
            {
                Public(await managed.HealthAsync(new Dictionary<string, string>()), false);
                Diagnostic(await managed.HealthAsync(Bearer(Token())), false, "awaiting-sync");
                await managed.ApplySnapshot(snapshot, manifestSubmitted: true);
                var diagnostic = await managed.HealthAsync(Bearer(Token())); Diagnostic(diagnostic, sync: "synced");
                Require(((Node)diagnostic["config"]!)["synced"] is true && ((Node)diagnostic["config"]!)["localConfig"] is false, "Managed config projection");
                checks += 3;
                // CP denial suspends readiness without replacing the snapshot while health is verifying its user.
                await managed.ApplySnapshot(snapshot, manifestSubmitted: true); gate = new();
                var pendingHealth = managed.HealthAsync(Bearer(Token()));
                await gate.Started.Task.WaitAsync(TimeSpan.FromSeconds(3));
                await using var denied = new ControlPlaneSync(managed, Address(peer), "health-test-credential");
                Require(!await denied.StartAsync(), "Denied CP synchronization succeeded");
                gate.Release.TrySetResult(); gate = null;
                var suspended = await pendingHealth.WaitAsync(TimeSpan.FromSeconds(2));
                Diagnostic(suspended, false, "awaiting-sync");
                Require(((Node)suspended["config"]!)["synced"] is false, "Suspended sync reported a synchronized config"); checks++;
            }
            foreach (var invalid in new[] {
                new Dictionary<string, string> { ["bp-protocol-version"] = "unsupported" },
                new Dictionary<string, string> { ["authorization"] = "Bearer invalid", ["Authorization"] = "Bearer invalid" } })
            {
                try { await service.HealthAsync(invalid); throw new Exception("Invalid custom-host headers became a readiness response"); }
                catch (RequestException error) when (error.Status == 400) { checks++; }
            }
            await using (var empty = new Service(new Registry([]), declaration))
            {
                Public(await empty.HealthAsync(Bearer(Token())), false); checks++;
                try { await empty.HealthAsync(new Dictionary<string, string> { ["bp-protocol-version"] = "unsupported" });
                    throw new Exception("Unready custom host ignored an invalid protocol version"); }
                catch (RequestException error) when (error.Status == 400) { checks++; }
            }
            using (var cancelled = new CancellationTokenSource())
            {
                cancelled.Cancel();
                try { await service.HealthAsync(Bearer(Token()), cancelled.Token); throw new Exception("Pre-cancelled health did not cancel"); }
                catch (OperationCanceledException) when (cancelled.IsCancellationRequested) { checks++; }
            }
            // Cancellation releases this caller while JWKS retrieval may still serve other waiters.
            await service.ApplySnapshot(snapshot); gate = new();
            using (var cancellation = new CancellationTokenSource())
            {
                var pending = service.HealthAsync(Bearer(Token()), cancellation.Token);
                await gate.Started.Task.WaitAsync(TimeSpan.FromSeconds(3)); cancellation.Cancel();
                try { await pending.WaitAsync(TimeSpan.FromSeconds(2)); throw new Exception("Health verification ignored cancellation"); }
                catch (OperationCanceledException) when (cancellation.IsCancellationRequested) { checks++; }
                gate.Release.TrySetResult(); gate = null;
            }
            // Policy changes during JWKS I/O must retire the old authorization result.
            await service.ApplySnapshot(snapshot); gate = new();
            var stale = service.HealthAsync(Bearer(Token()));
            await gate.Started.Task.WaitAsync(TimeSpan.FromSeconds(3));
            var revoked = Copy(snapshot); ((Node)revoked["configManagement"]!)["managementAppId"] = Other;
            await service.ApplySnapshot(revoked);
            Public(await stale.WaitAsync(TimeSpan.FromSeconds(2))); checks++;
            gate.Release.TrySetResult(); gate = null;
            await service.ApplySnapshot(snapshot); gate = new();
            var closing = service.HealthAsync(Bearer(Token()));
            await gate.Started.Task.WaitAsync(TimeSpan.FromSeconds(3));
            await service.DisposeAsync();
            Public(await closing.WaitAsync(TimeSpan.FromSeconds(2)), false); checks++;
            gate.Release.TrySetResult(); gate = null;
            Public(await Probe("Bearer " + Token(), status: 503), false);
            using (var trailing = await client.GetAsync("/.well-known/bp/health/"))
            {
                Require((int)trailing.StatusCode == 503 && trailing.Headers.CacheControl is { Private: true, NoStore: true }
                    && trailing.Headers.Vary.Contains("Authorization"), "Trailing-slash unready health cache policy"); checks++;
            }
            // Stopping a mapped host must cancel verification even without AddBetterPortal owning the service.
            await using var stoppingService = new Service(new Registry([]), declaration, new ScopedConfig(snapshot));
            await using var stoppingHost = Host(); stoppingHost.MapBetterPortal(stoppingService); await stoppingHost.StartAsync();
            using var stoppingClient = new HttpClient(new SocketsHttpHandler { UseProxy = false }) { BaseAddress = new Uri(Address(stoppingHost)) };
            using var request = new HttpRequestMessage(HttpMethod.Get, "/.well-known/bp/health");
            request.Headers.Add("Authorization", "Bearer " + Token()); gate = new();
            var disconnected = stoppingClient.SendAsync(request);
            await gate.Started.Task.WaitAsync(TimeSpan.FromSeconds(3));
            await stoppingHost.StopAsync().WaitAsync(TimeSpan.FromSeconds(3));
            try { using var response = await disconnected.WaitAsync(TimeSpan.FromSeconds(2)); throw new Exception("Stopped host returned a health response"); }
            catch (HttpRequestException) { checks++; }
            gate.Release.TrySetResult(); gate = null;
        }
        finally { gate?.Release.TrySetResult(); await host.StopAsync(); await peer.StopAsync(); }
        Console.WriteLine($".NET health: {checks} authorization, HTTP/cache, readiness, revocation and cancellation checks passed");
    }
}
