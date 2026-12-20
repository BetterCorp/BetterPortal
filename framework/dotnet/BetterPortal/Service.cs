using Node = System.Collections.Generic.Dictionary<string, object?>;

namespace BetterPortal;

public sealed class RequestException(int status, string message, IReadOnlyDictionary<string, string>? headers = null, ScopedContext? scope = null) : Exception(message)
{
    public int Status { get; } = status;
    public IReadOnlyDictionary<string, string> Headers { get; } = headers ?? new Dictionary<string, string>();
    public ScopedContext? Scope { get; } = scope;
}
public sealed record PreparedRequest(RequestContext Context, IReadOnlyDictionary<string, string> Headers);

/// <summary>Standalone BP request policy, independent of ASP.NET Core.</summary>
public sealed partial class Service : IAsyncDisposable
{
    public Registry Registry { get; }
    private readonly Generated.BpSchemaOutput schema;
    private volatile bool closed;
    public Service(Registry registry, Generated.ManifestDeclarationInput declaration, ScopedConfig? snapshot = null,
        IStateStore? stateStore = null, bool managed = false, string? previewKey = null, ConfigApi? configApi = null, KeyPair? signingKey = null,
        TimeProvider? timeProvider = null)
    {
        clock = timeProvider ?? TimeProvider.System;
        Registry = registry; schema = registry.Schema(declaration);
        webhookEvents = ClientContract.Items((Node)Contracts.Parse("ManifestDeclarationSchema", declaration)!, "webhooks")
            .ToDictionary(item => (string)item["id"]!, StringComparer.Ordinal);
        SigningKey = signingKey; clients = new(() => new ServiceClients(this));
        this.configApi = configApi ?? new ConfigApi(); configSchema = this.configApi.Schema(schema.Manifest.PluginId, schema.Manifest.ConfigSchemas);
        provisionable = managed && configApi is null && snapshot is null;
        store = stateStore; this.managed = managed; this.previewKey = previewKey;
        state = snapshot is null ? null : Build(snapshot);
    }
    public bool Ready => state is not null && !closed && configApi.Ready && (!managed || submitted);
    public bool Managed => managed;
    /// <summary>Cancelled when service shutdown begins. Does not own caller transports.</summary>
    public CancellationToken Stopping => shutdown.Token;
    internal void SuspendSync() => submitted = false;
    public Generated.PluginManifest Manifest => Contracts.Parse<Generated.PluginManifest>("PluginManifestSchema", schema.Manifest);
    public Generated.BpSchemaOutput Schema() => Contracts.Parse<Generated.BpSchemaOutput>("BpSchemaOutputSchema", schema);
    public static void ValidateProtocolVersion(string version)
    {
        if (version != "2") throw new RequestException(400, "unsupported_protocol_version");
    }
    private static Dictionary<string, string> Headers(IReadOnlyDictionary<string, string> headers)
    {
        var normalized = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (key, value) in headers) if (!normalized.TryAdd(key, value)) throw new RequestException(400, "Duplicate request headers");
        ValidateProtocolVersion(normalized.GetValueOrDefault("bp-protocol-version", "2"));
        return normalized;
    }
    private ScopedContext Resolve(SnapshotState? current, IReadOnlyDictionary<string, string> headers, string scheme, string mode, IEnumerable<string>? trustedAddresses, bool preflight = false)
    {
        if (!Ready || current is null) throw new RequestException(503, "Service is not ready");
        var machine = !preflight && RequestAuthorization.IsMachineRequest(headers);
        var snapshot = current.Snapshot;
        var scope = machine ? snapshot.ById(headers.GetValueOrDefault("x-bp-tenant-id", ""), headers.GetValueOrDefault("x-bp-app-id", ""))
            : snapshot.Resolve(headers, scheme, mode, trustedAddresses);
        if (scope is null) throw new RequestException(machine ? 401 : 400, "BetterPortal tenant/app context required");
        if (installedTenantLock is not null && scope.TenantId != installedTenantLock) throw new RequestException(426, "Service is locked to another tenant");
        return scope;
    }
    public IReadOnlyDictionary<string, string> Preflight(Route route, IReadOnlyDictionary<string, string> headers, string? matchedPath = null, string? fragment = null,
        string scheme = "https", string mode = "service", IEnumerable<string>? trustedAddresses = null)
    {
        var current = state;
        var normalized = Headers(headers); var scope = Resolve(current, normalized, scheme, mode, trustedAddresses, preflight: true);
        var access = new AppAccess(scope, current!.Snapshot.LocalServiceIds);
        var methods = route.Operations.Where(operation => access.AllowsPreflight(route, operation.Method, matchedPath, fragment)).Select(operation => operation.Method);
        return new Cors(scope.OriginPolicy, methods).Preflight(normalized.GetValueOrDefault("origin"), normalized.GetValueOrDefault("access-control-request-method"), normalized.GetValueOrDefault("access-control-request-headers"));
    }
    public async Task<PreparedRequest> PrepareAsync(Route route, string method, string path, IReadOnlyDictionary<string, string> headers,
        string? matchedPath = null, string? fragment = null, string scheme = "https", string mode = "service", IEnumerable<string>? trustedAddresses = null,
        CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var current = state;
        var normalized = Headers(headers); var scope = Resolve(current, normalized, scheme, mode, trustedAddresses);
        var responseHeaders = new Cors(scope.OriginPolicy, route.Operations.Select(operation => operation.Method)).Headers(normalized.GetValueOrDefault("origin"));
        responseHeaders["vary"] += ", Accept";
        responseHeaders["cache-control"] = "no-store";
        var access = new AppAccess(scope, current!.Snapshot.LocalServiceIds);
        if (!access.Allows(route, method, matchedPath, fragment)) throw new RequestException(404, "Route not found", responseHeaders, scope);
        var operation = route.Operations.Single(item => item.Method == method);
        var appAuth = (Node?)scope.App.GetValueOrDefault("auth");
        var client = appAuth is null ? null : current.Keys.GetValueOrDefault(((string)appAuth["expectedIssuer"]!, TrustedKeys.SecureEndpoint((string)appAuth["jwksUri"]!, allowQuery: true).AbsoluteUri));
        var config = current.Config;
        var management = (Node)config.GetValueOrDefault("configManagement", new Node())!;
        (string, string)? root = management.ContainsKey("adminTenantId") && management.ContainsKey("managementAppId")
            ? ((string)management["adminTenantId"]!, (string)management["managementAppId"]!) : null;
        var permissionAliases = access.PermissionAliases(route, method, matchedPath, fragment);
        var owner = (string?)((Node)config.GetValueOrDefault("serviceIdentity", new Node())!).GetValueOrDefault("id");
        var wellKnown = (matchedPath ?? route.Paths[0]).StartsWith("/.well-known/", StringComparison.Ordinal);
        if (owner is not null && !wellKnown && !permissionAliases.ContainsKey(owner))
        {
            var activations = ((List<object?>)scope.Tenant["services"]!).Cast<Node>()
                .Where(service => Equals(service.GetValueOrDefault("sharedServiceId"), owner) && permissionAliases.ContainsKey((string)service["id"]!))
                .Select(service => (string)service["id"]!).ToArray();
            if (activations.Length != 1) throw new RequestException(404, "Route not found", responseHeaders, scope);
            owner = activations[0];
        }
        if (owner is null && wellKnown && current.Snapshot.LocalServiceIds.Count == 1)
            owner = current.Snapshot.LocalServiceIds.Single();
        if (owner is null && !wellKnown && permissionAliases.Count == 1) owner = permissionAliases.Keys.Single();
        var auth = new AuthContext(scope.TenantId, scope.AppId, appAuth, client is null ? null : client.ResolveAsync,
            (Node?)config.GetValueOrDefault("m2m"), access.AdditionalPermissionAliases(), root);
        try
        {
            var caller = await RequestAuthorization.AuthorizeAsync(normalized, (Node)Contracts.Parse("ApiAuthRequirementSchema", operation.Declaration.Auth)!, auth, route.ViewId, method, cancellationToken, owner ?? "", wellKnown);
            if (!ReferenceEquals(state, current) || !Ready) throw new RequestException(503, "Configuration changed during authentication");
            if (caller.Service is not null && (!(matchedPath ?? route.Paths[0]).StartsWith("/.well-known/", StringComparison.Ordinal) && !Equals(caller.Service["aud"], owner) || !access.Allows(route, method, matchedPath, fragment, (string)caller.Service["aud"]!))) throw new RequestException(403, "Access denied", responseHeaders, scope);
            var values = current.PreviewScope == (scope.TenantId, scope.AppId) ? (Node)Json.Read(Json.Write(current.Preview))! : new Node();
            if (configApi.Settings is { } settings)
            {
                var stored = settings.Read(scope.TenantId);
                var tenant = (Node)stored["tenant"]!; var app = (Node)((Node)stored["app"]!).GetValueOrDefault(scope.AppId, new Node())!;
                if (current.PreviewScope == (scope.TenantId, scope.AppId))
                {
                    foreach (var (key, value) in (Node)current.PreviewValues["tenant"]!) tenant[key] = value;
                    foreach (var (key, value) in (Node)current.PreviewValues["app"]!) app[key] = value;
                }
                try { values = settings.Schema.Effective(tenant, app); }
                catch (Exception) { throw new RequestException(503, "Service settings are incomplete", responseHeaders, scope); }
            }
            var hints = operation.Declaration.CacheHints;
            if (hints.TtlSeconds > 0)
            {
                responseHeaders["cache-control"] = "private, max-age=" + hints.TtlSeconds.ToString(System.Globalization.CultureInfo.InvariantCulture);
                responseHeaders["vary"] += ", Referer, Authority, Alt-Used, Authorization, Cookie, X-BP-Tenant-Id, X-BP-App-Id, X-BP-Service-Id, X-BP-Service-Authorization";
            }
            if (hints.VaryBy.Count > 0) responseHeaders["vary"] += ", " + string.Join(", ", hints.VaryBy);
            return new(new RequestContext(scope, caller, method, path, values) { Urls = BuildUrls(current, scope, path, normalized, scheme),
                Grants = Permissions.Grants(scope.App, (caller.User?.GetValueOrDefault("roles") as List<object?> ?? []).Cast<string>(), owner),
                SnapshotRetired = current.Retirement.Token,
                ClientContext = new(Clients, scope.TenantId, scope.AppId, current, caller.User is not null ? RequestAuthorization.Bearer(normalized.GetValueOrDefault("authorization")) : null, cancellationToken) }, responseHeaders);
        }
        catch (Exception error) when ((error is not OperationCanceledException || !cancellationToken.IsCancellationRequested) && (!ReferenceEquals(state, current) || !Ready))
        { throw new RequestException(503, "Configuration changed during authentication"); }
        catch (ElevationRequiredException error)
        {
            foreach (var (key, value) in error.Headers) responseHeaders[key] = value;
            throw new RequestException(401, error.Message, responseHeaders, scope);
        }
        catch (TokenException error)
        {
            var message = error.Status switch { 401 => "Authentication required or invalid", 403 => "Access denied", 503 => "Authentication unavailable", _ => "Authentication failed" };
            throw new RequestException(error.Status, message, responseHeaders, scope);
        }
    }
    public Urls Urls(ScopedContext scope, string path, IReadOnlyDictionary<string, string>? headers = null, string scheme = "https")
        => BuildUrls(state, scope, path, headers, scheme);
    private Urls BuildUrls(SnapshotState? current, ScopedContext scope, string path, IReadOnlyDictionary<string, string>? headers, string scheme)
    {
        headers ??= new Dictionary<string, string>();
        var config = current?.Config ?? new Node();
        var identifier = (string?)((Node)config.GetValueOrDefault("serviceIdentity", new Node())!).GetValueOrDefault("id") ?? schema.Manifest.PluginId;
        return new(scope, Registry, identifier, path, [headers.GetValueOrDefault("origin", ""), headers.GetValueOrDefault("referer", ""), scheme + "://" + headers.GetValueOrDefault("host", "")]);
    }
    public static Node Metadata(Route route, Operation operation, string matchedPath)
    {
        var declaration = operation.Declaration;
        var primary = route.Operations.FirstOrDefault(item => item.Method == "GET")?.Declaration ?? route.Operations[0].Declaration;
        return new() { ["viewId"] = route.ViewId, ["title"] = route.Title ?? primary.Title, ["description"] = route.Description ?? primary.Description, ["path"] = matchedPath,
            ["operationId"] = declaration.OperationId, ["method"] = operation.Method, ["auth"] = declaration.Auth, ["cacheHints"] = declaration.CacheHints };
    }
    public async ValueTask DisposeAsync()
    {
        closed = true;
        await shutdown.CancelAsync();
        if (clients.IsValueCreated) await clients.Value.DisposeAsync();
        await updates.WaitAsync();
        try
        {
            if (state is not null) await state.Close();
            Task[] pending; lock (cleanup) pending = cleanup.ToArray();
            await Task.WhenAll(pending);
            await configApi.DisposeAsync();
        }
        finally { updates.Release(); }
    }
}
