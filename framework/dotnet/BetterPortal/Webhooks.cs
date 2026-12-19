using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Node = System.Collections.Generic.Dictionary<string, object?>;

namespace BetterPortal;

public sealed partial class Service
{
    private readonly Dictionary<string, Node> webhookEvents;

    /// <summary>Use a persistent private directory shared by all replicas of the service.
    /// The caller owns the worker lifetime. Use RunAsync or call DrainAsync on a timer.</summary>
    public ServiceWebhooks OpenWebhooks(string directory, Func<string, ClientContract>? authContract = null)
        => new(this, directory, webhookEvents, authContract);

    private static readonly TimeSpan WebhookFreshness = TimeSpan.FromMinutes(1);

    // General request readiness can survive a disconnected control plane. Outbound
    // webhook delivery must stop until the publisher can confirm current policy.
    public bool WebhooksReady => state is { } current && WebhookFresh(current);
    internal bool WebhookFresh(SnapshotState current)
    {
        if (!ReferenceEquals(current, state) || !Ready) return false;
        if (!managed) return true;
        var last = Volatile.Read(ref current.ConfirmedAt);
        return last != long.MinValue && clock.GetElapsedTime(last) < WebhookFreshness;
    }

    internal bool ConfirmWebhookSync()
    {
        if (state is not { } current || !WebhookFresh(current)) return false;
        Volatile.Write(ref current.ConfirmedAt, clock.GetTimestamp());
        return true;
    }

    internal void InvalidateWebhookSync()
    {
        if (state is { } current) Volatile.Write(ref current.ConfirmedAt, long.MinValue);
    }

    internal SnapshotState WebhookSnapshot(string tenantId)
    {
        if (state is not { } current || !WebhookFresh(current)) throw new ClientException(503, "Webhook configuration unavailable");
        if (installedTenantLock is not null && installedTenantLock != tenantId)
            throw new ClientException(403, "Webhook tenant unavailable");
        return current;
    }
}

public sealed record WebhookRun(string Id, string State, int Attempt, DateTimeOffset Time, int? HttpStatus);
public sealed record WebhookStatus(int Pending, DateTimeOffset? NextAttempt, IReadOnlyList<WebhookRun> Runs);
public sealed record WebhookScope(string TenantId, string? AppId, string ServiceId, string EventId);
public sealed record WebhookSubscriber(WebhookScope Scope, string? OwnerId, IReadOnlySet<string> Grants) : IPermissionContext
{
    public bool Can(string permission) => Grants.Contains(permission);
}

/// <summary>At-least-once delivery. Each target has a bounded FIFO and an independently locked
/// retry clock. All replicas must share a volume supporting file locks and atomic rename.</summary>
public sealed partial class ServiceWebhooks
{
    private readonly Service service;
    private readonly string directory;
    private readonly Dictionary<string, Node> events;
    private readonly Func<string, ClientContract>? provider;
    private readonly record struct Job(string Id, WebhookScope Scope, string Fingerprint, JsonElement Payload, int Attempts, string Policy, string[] PreparedGrants, int Pauses = 0);
    private sealed class Queue
    {
        public List<Job> Jobs { get; set; } = [];
        public List<WebhookRun> History { get; set; } = [];
        public DateTimeOffset? Next { get; set; }
        public List<string> Completed { get; set; } = [];
    }
    private static readonly int[] BackoffMinutes = [1, 5, 10, 15, 30, 60, 360, 720, 1440];

    internal ServiceWebhooks(Service service, string directory, Dictionary<string, Node> events, Func<string, ClientContract>? provider)
    {
        this.service = service;
        this.directory = Path.GetFullPath(directory);
        Directory.CreateDirectory(this.directory);
        this.events = events;
        this.provider = provider;
    }

    private static string Digest(object value) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(Json.Write(value))));
    // A changed recipient must never inherit an earlier subscription's queued data.
    private static string Fingerprint(Node target) => Digest(new object?[] {
        target["tenantId"], target.GetValueOrDefault("appId"), target["serviceId"], target["eventId"],
        target["url"], target["secret"], target.GetValueOrDefault("revision"), target.GetValueOrDefault("ownerId"),
        target.GetValueOrDefault("ownerAuthServiceId"), target.GetValueOrDefault("permissions")
    });
    private static string Policy(Node descriptor) => Digest(new object?[] { descriptor["payloadSchema"], descriptor.GetValueOrDefault("permissions") });
    private static HashSet<string> Grants(Node value) => ((List<object?>?)value.GetValueOrDefault("permissions") ?? []).Cast<string>().ToHashSet(StringComparer.Ordinal);

    private async Task<WebhookSubscriber?> Check(Service.SnapshotState current, WebhookScope scope, Node target, CancellationToken token)
    {
        var tenant = ClientContract.Items(current.Config, "tenants").SingleOrDefault(item => Equals(item["id"], scope.TenantId));
        if (tenant is null || tenant["active"] is not true || tenant.GetValueOrDefault("webhooksEnabled") is false
            || !events.TryGetValue(scope.EventId, out var descriptor) || target["enabled"] is not true
            || !Equals(target["tenantId"], scope.TenantId) || !Equals(target["serviceId"], scope.ServiceId)
            || !Equals(target["eventId"], scope.EventId) || !Equals(target.GetValueOrDefault("appId", scope.AppId), scope.AppId)) return null;
        var local = current.Snapshot.LocalServiceIds;
        var installation = ClientContract.Items(tenant, "services").SingleOrDefault(item => Equals(item["id"], scope.ServiceId));
        if (installation is null || installation["enabled"] is not true || !(local.Contains(scope.ServiceId)
            || installation.GetValueOrDefault("sharedServiceId") is string shared && local.Contains(shared))) return null;
        var app = scope.AppId is null ? null : current.Snapshot.ById(scope.TenantId, scope.AppId)?.App;
        if (scope.AppId is not null && app is null) return null;
        var owner = (string?)target.GetValueOrDefault("ownerId");
        var grants = Grants(target);
        if (owner is not null)
        {
            if (app is null || !target.ContainsKey("appId") || app.GetValueOrDefault("userWebhooksEnabled") is false
                || app.GetValueOrDefault("auth") is not Node auth || auth.GetValueOrDefault("serviceId") is not string authId
                || !Equals(target.GetValueOrDefault("ownerAuthServiceId", authId), authId)) return null;
            var allowed = await Lookup(current, scope, authId, owner, token);
            if (!allowed.Contains("webhook")) return null;
            grants.IntersectWith(allowed);
        }
        return Grants(descriptor).IsSubsetOf(grants) ? new(scope, owner, grants) : null;
    }

    private readonly Dictionary<(WebhookScope, string), (CancellationToken Revision, DateTimeOffset Until, HashSet<string> Grants)> cache = [];
    private async Task<HashSet<string>> Lookup(Service.SnapshotState current, WebhookScope scope, string authId, string owner, CancellationToken token)
    {
        const string id = "auth.users.check";
        var now = DateTimeOffset.UtcNow;
        lock (cache)
        {
            if (cache.TryGetValue((scope, owner), out var entry) && entry.Revision == current.Retirement.Token && entry.Until > now)
                return entry.Grants;
        }
        var policy = (Node)current.Config.GetValueOrDefault("m2m", new Node())!;
        var binding = ClientContract.Items(policy, "bindings").SingleOrDefault(b => b["enabled"] is true && Equals(b["requestId"], id)
            && Equals(b["mode"], "service") && Equals(b["tenantId"], scope.TenantId) && Equals(b.GetValueOrDefault("appId", scope.AppId), scope.AppId)
            && Equals(b["contractId"], id) && Equals(b["sourceServiceId"], scope.ServiceId) && Equals(b["targetServiceId"], authId));
        if (binding is null) return [];
        var contract = provider?.Invoke(authId) ?? throw new ClientException(503, "Missing auth service contract");
        var view = ClientContract.Items((Node)contract.Document["manifest"]!, "views").Single(v => Equals(v["viewId"], binding["targetViewId"]));
        var operation = ClientContract.Items(view, "operations").Single(op => Equals(op["method"], "POST") && ClientContract.Items(op, "apiContracts").Any(c => Equals(c["id"], id)));
        var client = new RequestClients(service.Clients, scope.TenantId, scope.AppId!, current).M2m(id, contract);
        var result = (Node)(await client.RequestAsync((string)operation["operationId"]!, new { body = new { userId = owner } }, token))!;
        if (result["active"] is not true) return [];
        var granted = Grants(result);
        var until = now.AddSeconds(Math.Clamp(Convert.ToInt64(result.GetValueOrDefault("maxAge", 1800)), 0, 1800));
        lock (cache)
        {
            if (cache.Count >= 1024) cache.Clear();
            cache[(scope, owner)] = (current.Retirement.Token, until, granted);
        }
        return granted;
    }

    private FileStateStore Store(string targetId)
    {
        if (!Guid.TryParseExact(targetId, "D", out _)) throw new ArgumentException("Expected a target ID");
        return new FileStateStore(Path.Combine(directory, targetId + ".json"));
    }

    private static async Task<Queue> Load(FileStateStore store, CancellationToken token)
    {
        if (await store.Load(token) is not { } data) return new();
        return JsonSerializer.Deserialize<Queue>(data, Json.Options) is { Jobs: not null, History: not null, Completed: not null } queue
            ? queue : throw new InvalidDataException("Malformed webhook queue");
    }

    private static async Task<FileStream?> Claim(FileStateStore store, bool wait, CancellationToken token, string suffix = ".lock")
    {
        for (var attempt = 0; ; attempt++)
        {
            token.ThrowIfCancellationRequested();
            try { return new FileStream(store.Path + suffix, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None); }
            catch (IOException) when (!wait) { return null; }
            catch (IOException) when (attempt < 500) { await Task.Delay(50, token); }
        }
    }

    public async Task<WebhookStatus> StatusAsync(string targetId, CancellationToken cancellation = default)
    {
        var queue = await Load(Store(targetId), cancellation);
        return new(queue.Jobs.Count, queue.Next, queue.History);
    }

    public async Task<IReadOnlyList<string>> EmitAsync(WebhookScope scope, object? payload, string idempotencyKey,
        Func<WebhookSubscriber, object?, CancellationToken, Task<object?>>? prepare = null, CancellationToken cancellation = default)
    {
        if (string.IsNullOrWhiteSpace(idempotencyKey)) throw new ArgumentException("Expected an idempotency key");
        if (!events.TryGetValue(scope.EventId, out var descriptor)) throw new ArgumentException("Unknown webhook event");
        var schema = (Node)descriptor["payloadSchema"]!;
        var compiled = Contracts.Import(schema);
        var value = Contracts.Parse(compiled, payload);
        var current = service.WebhookSnapshot(scope.TenantId);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(service.Stopping, current.Retirement.Token, cancellation);
        var token = linked.Token;
        var ids = new List<string>();
        var errors = new List<Exception>();
        foreach (var target in ClientContract.Items(current.Config, "webhookTargets").Where(t => Equals(t["eventId"], scope.EventId)))
        {
            try
            {
                var subscriber = await Check(current, scope, target, token);
                if (subscriber is null) continue;
                var data = value;
                var preparedGrants = prepare is null ? [] : subscriber.Grants.ToArray();
                if (prepare is not null)
                {
                    data = await prepare(subscriber, Json.Read(Json.Write(value)), token);
                    if (data is null) continue;
                    data = Contracts.Parse(compiled, data);
                    subscriber = await Check(current, scope, target, token);
                    if (subscriber is null || !preparedGrants.All(subscriber.Can)) continue;
                }
                var projected = Permissions.Filter(schema, data, subscriber.Can);
                var targetId = (string)target["id"]!;
                var id = Digest(new[] { targetId, scope.TenantId, scope.AppId, scope.ServiceId, scope.EventId, idempotencyKey });
                var store = Store(targetId);
                await using var claim = await Claim(store, true, token);
                var queue = await Load(store, token);
                if (!queue.Completed.Contains(id) && !queue.Jobs.Any(job => job.Id == id))
                {
                    if (queue.Jobs.Count >= 1000) throw new IOException("Webhook queue capacity exceeded");
                    queue.Jobs.Add(new(id, scope, Fingerprint(target), JsonSerializer.SerializeToElement(projected, Json.Options), 0, Policy(descriptor), preparedGrants));
                    var encoded = JsonSerializer.SerializeToUtf8Bytes(queue, Json.Options);
                    if (encoded.Length > store.MaxBytes - 1024 * 1024) throw new IOException("Webhook queue capacity exceeded");
                    if (!service.WebhookFresh(current)) throw new ClientException(503, "Webhook configuration expired");
                    // Publish the wakeup before committing. A crash may leave a redundant wakeup,
                    // but a committed job can never be missed on restart.
                    if (queue.Jobs.Count == 1) File.WriteAllBytes(store.Path + ".pending", []);
                    await store.Save(encoded, token);
                }
                ids.Add(id);
            }
            catch (Exception exception) when (exception is not OperationCanceledException) { errors.Add(exception); }
        }
        if (errors.Count != 0) throw new AggregateException("Webhook enqueue failed", errors);
        return ids;
    }

    /// <summary>Send at most one due attempt for each target, with bounded parallelism.</summary>
    public Task DrainAsync(CancellationToken cancellation = default) =>
        Parallel.ForEachAsync(Directory.EnumerateFiles(directory, "*.json.pending")
            .Where(file => File.GetLastWriteTimeUtc(file) <= DateTime.UtcNow)
            .Select(file => Path.GetFileNameWithoutExtension(Path.GetFileNameWithoutExtension(file)))
            .Where(name => Guid.TryParseExact(name, "D", out _)),
            new ParallelOptions { CancellationToken = cancellation, MaxDegreeOfParallelism = 8 },
            async (name, token) =>
            {
                try { await Attempt(name!, token); }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException or InvalidDataException)
                {
                    // Preserve damaged data and the deduplication index for operator recovery.
                    // Avoid retrying unreadable queues every second.
                    try { File.SetLastWriteTimeUtc(Store(name!).Path + ".pending", DateTime.UtcNow.AddMinutes(5)); }
                    catch (Exception io) when (io is IOException or UnauthorizedAccessException) { }
                    System.Diagnostics.Trace.TraceError("Webhook queue {0} unavailable ({1})", name, ex.GetType().Name);
                }
            });

    public async Task RunAsync(CancellationToken cancellation = default)
    {
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(service.Stopping, cancellation);
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1));
        while (await timer.WaitForNextTickAsync(linked.Token)) await DrainAsync(linked.Token);
    }

    private async ValueTask Attempt(string targetId, CancellationToken token)
    {
        var store = Store(targetId);
        // Keep a separate claim during network I/O so producers can still append.
        await using var claim = await Claim(store, false, token, ".attempt");
        if (claim is null || !service.WebhooksReady) return;
        var marker = store.Path + ".pending";
        Job job;
        await using (var read = await Claim(store, true, token))
        {
            var pending = await Load(store, token);
            if (pending.Jobs.Count == 0) { File.Delete(marker); return; }
            if (pending.Next > DateTimeOffset.UtcNow) return;
            job = pending.Jobs[0];
        }
        var original = job;
        var state = "cancelled";
        var maxAttempts = BackoffMinutes.Length + 1;
        int? status = null;
        CancellationToken retirement = default;
        try
        {
            var current = service.WebhookSnapshot(job.Scope.TenantId);
            retirement = current.Retirement.Token;
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(service.Stopping, current.Retirement.Token, token);
            var target = ClientContract.Items(current.Config, "webhookTargets").SingleOrDefault(t => Equals(t["id"], targetId));
            if (target is not null) maxAttempts = Math.Min(maxAttempts, Convert.ToInt32(target["maxAttempts"]));
            if (job.Attempts >= maxAttempts) state = "failed";
            else if (target is not null && Fingerprint(target) == job.Fingerprint
                && events.TryGetValue(job.Scope.EventId, out var descriptor) && job.Policy == Policy(descriptor)
                && await Check(current, job.Scope, target, linked.Token) is { } subscriber && job.PreparedGrants.All(subscriber.Can))
            {
                var document = (Node)events[job.Scope.EventId]["payloadSchema"]!;
                var projected = Permissions.Filter(document, job.Payload, subscriber.Can);
                // Validate compatibility without reintroducing defaults into a queued payload.
                _ = Contracts.Parse(Contracts.Import(Permissions.Public(document)), projected);
                if (!service.WebhookFresh(current)) return;
                linked.Token.ThrowIfCancellationRequested();
                job = job with { Attempts = job.Attempts + 1 };
                status = await Send(current, target, job, projected, linked.Token);
                state = status is >= 200 and < 300 ? "delivered" : job.Attempts >= maxAttempts ? "failed" : "retrying";
            }
        }
        catch (Exception) when (retirement.IsCancellationRequested || !service.WebhooksReady)
        {
            // Re-evaluate the pending job against the replacement policy on the next tick.
            return;
        }
        catch (Exception) when (job.Attempts > original.Attempts && !token.IsCancellationRequested && !service.Stopping.IsCancellationRequested)
        {
            state = job.Attempts >= maxAttempts ? "failed" : "retrying";
        }
        catch (AnyVali.ValidationError) { state = "failed"; }
        catch (Exception) when (!token.IsCancellationRequested && !service.Stopping.IsCancellationRequested)
        {
            // Bound authorization outages separately from actual HTTP delivery attempts.
            job = original with { Pauses = original.Pauses + 1 };
            state = job.Pauses > BackoffMinutes.Length ? "failed" : "paused";
        }
        await using var write = await Claim(store, true, token);
        var queue = await Load(store, token);
        if (queue.Jobs.Count == 0 || queue.Jobs[0].Id != job.Id) throw new IOException("Webhook claim lost");
        var now = DateTimeOffset.UtcNow;
        queue.History.Insert(0, new(job.Id, state, job.Attempts, now, status));
        if (queue.History.Count > 100) queue.History.RemoveAt(100);
        if (state is "retrying" or "paused")
        {
            queue.Jobs[0] = job;
            queue.Next = now.AddMinutes(BackoffMinutes[(state == "paused" ? job.Pauses : job.Attempts) - 1]);
        }
        else
        {
            queue.Jobs.RemoveAt(0);
            queue.Next = null;
            queue.Completed.Add(job.Id);
            if (queue.Completed.Count > 4096) queue.Completed.RemoveAt(0);
        }
        await store.Save(JsonSerializer.SerializeToUtf8Bytes(queue, Json.Options), token);
        if (queue.Jobs.Count == 0) File.Delete(marker);
        else File.SetLastWriteTimeUtc(marker, (queue.Next ?? now).UtcDateTime);
    }

    private static readonly IPNetwork[] Blocked = new[] {
        "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
        "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24",
        "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4", "2001::/32", "2001:10::/28", "2001:db8::/32",
        "2002::/16", "3fff::/20"
    }.Select(IPNetwork.Parse).ToArray();
    private static readonly IPNetwork GlobalIPv6 = IPNetwork.Parse("2000::/3");

    private static async ValueTask<Stream> Connect(SocketsHttpConnectionContext context, CancellationToken cancellation)
    {
        var endpoint = context.DnsEndPoint;
        var addresses = await Dns.GetHostAddressesAsync(endpoint.Host, cancellation);
        if (addresses.Length == 0 || addresses.Any(ip => Blocked.Any(network => network.Contains(ip))
            || (ip.AddressFamily != AddressFamily.InterNetwork && !GlobalIPv6.Contains(ip))))
            throw new HttpRequestException("Expected public webhook destination");
        var socket = new Socket(SocketType.Stream, ProtocolType.Tcp);
        try
        {
            await socket.ConnectAsync(addresses, endpoint.Port, cancellation);
            return new NetworkStream(socket, ownsSocket: true);
        }
        catch { socket.Dispose(); throw; }
    }

    private async Task<int?> Send(Service.SnapshotState current, Node target, Job job, object? payload, CancellationToken token)
    {
        if (!Uri.TryCreate((string)target["url"]!, UriKind.Absolute, out var url) || url.Scheme != Uri.UriSchemeHttps || url.UserInfo.Length != 0)
            return null;
        var envelope = new Node { ["id"] = job.Id, ["tenantId"] = job.Scope.TenantId, ["serviceId"] = job.Scope.ServiceId,
            ["eventId"] = job.Scope.EventId, ["payload"] = payload };
        if (job.Scope.AppId is not null) envelope["appId"] = job.Scope.AppId;
        var body = Json.Write(envelope);
        var timestamp = DateTimeOffset.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture);
        var secret = Encoding.UTF8.GetBytes((string)target["secret"]!);
        string Sign(string text) => "sha256=" + Convert.ToHexStringLower(HMACSHA256.HashData(secret, Encoding.UTF8.GetBytes(timestamp + "." + text)));
        using var client = new HttpClient(new SocketsHttpHandler {
            AllowAutoRedirect = false, UseCookies = false, UseProxy = false, ConnectCallback = Connect
        }) { Timeout = TimeSpan.FromSeconds(10) };
        using var request = new HttpRequestMessage(HttpMethod.Post, url) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
        request.Headers.Add("Idempotency-Key", job.Id);
        request.Headers.Add("X-BP-Webhook-Id", job.Id);
        request.Headers.Add("X-BP-Webhook-Event", job.Scope.EventId);
        request.Headers.Add("X-BP-Webhook-Timestamp", timestamp);
        request.Headers.Add("X-BP-Webhook-Signature", Sign(job.Id + "." + job.Scope.EventId + "." + Json.Write(payload)));
        request.Headers.Add("X-BP-Webhook-Envelope-Signature", Sign(body));
        try
        {
            // Shared final gate for queued deliveries and administrator/owner test sends.
            if (!service.WebhookFresh(current)) throw new ClientException(503, "Webhook configuration expired");
            using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, token);
            return (int)response.StatusCode;
        }
        catch (HttpRequestException) { return null; }
        catch (OperationCanceledException) when (!token.IsCancellationRequested) { return null; }
    }
}
