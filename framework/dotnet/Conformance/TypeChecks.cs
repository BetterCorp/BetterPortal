using BetterPortal;
using BetterPortal.Generated;
using System.Text.Json;
using Json = BetterPortal.Json;

internal static class TypeChecks
{
    private static void Check(bool valid, string message) { if (!valid) throw new Exception(message); }
    internal static void Run()
    {
        var guarded = AnyVali.V.Object(new() {
            ["secret"] = Permissions.Permission("client.secret", AnyVali.V.String()), ["id"] = AnyVali.V.String()
        });
        Check(!guarded.SafeParse(Json.Read("""{"id":"one"}""")).Success, "Producer fields must remain required");
        var publicSchema = Permissions.Public(guarded);
        Check(Contracts.Import(publicSchema).SafeParse(Json.Read("""{"id":"one"}""")).Success, "Consumer fields must allow omission");
        var privateData = new { id = "one", secret = "secret" };
        Check(Json.Write(Permissions.Filter(publicSchema, privateData, _ => false)) == """{"id":"one"}""", "Unauthorized data retained");
        Check(Json.Write(Permissions.Filter(publicSchema, privateData, id => id == "client.secret")) == Json.Write(privateData), "Granted field omitted");
        var reference = Contracts.Import("""
            {"anyvaliVersion":"1.0","schemaVersion":"1.1","extensions":{},"definitions":{
                "amount":{"kind":"int","default":42},
                "amountWithoutDefault":{"kind":"string","default":"existing"},
                "private":{"kind":"string","metadata":{"bpPermission":"account.read"}}
            },"root":{"kind":"object","unknownKeys":"strip","required":["ordinary","credit","name","choice","both"],"properties":{
                "ordinary":{"kind":"ref","ref":"#/definitions/amount"},
                "optionalCredit":{"kind":"optional","inner":{"kind":"ref","ref":"#/definitions/amount","metadata":{"bpPermission":"account.read"}}},
                "credit":{"kind":"ref","ref":"#/definitions/amount","metadata":{"bpPermission":"account.read"}},
                "name":{"kind":"ref","ref":"#/definitions/private"},
                "choice":{"kind":"union","variants":[{"kind":"ref","ref":"#/definitions/private"},{"kind":"int"}]},
                "both":{"kind":"intersection","allOf":[{"kind":"ref","ref":"#/definitions/private"},{"kind":"string"}]}
            }}}
            """);
        var before = Json.Write(AnyVali.V.Export(reference));
        var projected = Permissions.Public(reference);
        var consumer = Contracts.Import(projected);
        Check(Json.Write(Contracts.Parse(consumer, new { ordinary = 7 })) == """{"ordinary":7}""", "Referenced default or protected variant restored");
        Check(!consumer.SafeParse(Json.Read("{}")).Success, "An ordinary required reference became optional");
        using var shared = JsonDocument.Parse(Json.Write(projected));
        var sharedDefinitions = shared.RootElement.GetProperty("definitions");
        var fields = shared.RootElement.GetProperty("root").GetProperty("properties");
        var alias = fields.GetProperty("credit").GetProperty("inner").GetProperty("ref").GetString()!.Split('/').Last();
        Check(fields.GetProperty("ordinary").GetProperty("ref").GetString() == "#/definitions/amount"
            && sharedDefinitions.GetProperty("amount").GetProperty("default").GetInt32() == 42
            && sharedDefinitions.GetProperty("amountWithoutDefault").GetProperty("default").GetString() == "existing"
            && !sharedDefinitions.GetProperty(alias).TryGetProperty("default", out _), "Shared default leaked or was lost");
        var optionalCredit = fields.GetProperty("optionalCredit");
        while (optionalCredit.TryGetProperty("inner", out var inner)) optionalCredit = inner;
        Check(optionalCredit.GetProperty("ref").GetString() == "#/definitions/" + alias, "Optional reference did not reuse the guarded alias");
        Check(Json.Write(AnyVali.V.Export(reference)) == before && before.Contains("42"), "Producer schema was mutated");
        var empty = new ApiAuthRequirementInput();
        Check(Json.Write(empty) == "{}", "Missing input defaults must remain omitted");
        var auth = Contracts.Parse<ApiAuthRequirement>("ApiAuthRequirementSchema", empty);
        Check(!auth.Required && auth.Callers.SequenceEqual([ApiCallerMode.User]) && auth.Permissions.Count == 0, "AnyVali must materialize output defaults");
        Check(Json.Write(new ApiAuthRequirementInput { Required = false }) == "{\"required\":false}", "Present false must not become missing");
        var write = new ServiceConfigWriteRequestInput { TenantId = "tenant", Values = new JsonObjectInput(new Dictionary<string, System.Text.Json.Nodes.JsonNode?>()) };
        var absent = (Dictionary<string, object?>)Json.Read(Json.Write(write))!;
        Check(!absent.ContainsKey("appId"), "Omitted app ID must not become null");
        var present = (Dictionary<string, object?>)Json.Read(Json.Write(write with { AppId = new Optional<string>(null!) }))!;
        Check(present.ContainsKey("appId") && present["appId"] is null, "Explicit null must remain present");
        Check(!Contracts.Get("ServiceConfigWriteRequestSchema").SafeParse(present).Success, "AnyVali must reject a non-nullable null");
        var recursive = Contracts.Parse<JsonValue>("JsonValueSchema", new { items = new object?[] { null, true, 2, new { text = "value" } } });
        Check(recursive.Value!["items"]![3]!["text"]!.GetValue<string>() == "value", "Recursive JSON must use the native DOM");
        Check(Json.Write(Contracts.Parse<JsonValue>("JsonValueSchema", null)) == "null", "Root null must survive typed decoding");
        var defaults = Contracts.Parse<AppAuthProviderConfig>("AppAuthProviderConfigSchema", new { kind = "betterportal.default" });
        Check(defaults.Value.Match(value => value.Kind == DefaultAuthProviderConfigKind.BetterportalDefault, _ => false), "First union branch must decode");
        var external = Contracts.Parse<AppAuthProviderConfig>("AppAuthProviderConfigSchema", new { kind = "authress.io" });
        Check(external.Value.Match(_ => false, value => value.RoleClaimPath == "roles" && value.SubjectClaimPath == "sub"), "Second union branch must decode with defaults");
        var scalar = Contracts.Parse<ObservabilityValue>("ObservabilityValueSchema", true);
        Check(Json.Write(scalar) == "true", "Nested scalar union must remain a JSON boolean");
        var resource = Contracts.Parse<BetterPortalResource>("BetterPortalResourceSchema", new { serviceName = "service", customCounter = 2 });
        Check(Json.Read(Json.Write(resource)) is Dictionary<string, object?> value && Equals(value["customCounter"], 2L), "Open intersection must retain extra keys");
        var nullChoice = JsonSerializer.Deserialize<Variant<string, JsonNull>>("null", Json.Options);
        Check(nullChoice.Match(_ => false, _ => true), "A null union must select the explicit null branch");
        var child = Contracts.Document("JsonValueSchema");
        var composed = Contracts.ObjectDocument(new Dictionary<string, Dictionary<string, object?>> { ["first"] = child, ["second"] = child }, "reject");
        Check(Contracts.Import(composed).SafeParse(Json.Read("{\"first\":[null],\"second\":{\"x\":true}}")).Success, "Portable composition must retain shared definitions");
        var conflicting = Contracts.Document("JsonValueSchema");
        var definitions = (Dictionary<string, object?>)conflicting["definitions"]!;
        definitions[definitions.Keys.First()] = new Dictionary<string, object?> { ["kind"] = "bool" };
        try
        {
            Contracts.ObjectDocument(new Dictionary<string, Dictionary<string, object?>> { ["first"] = child, ["second"] = conflicting });
            throw new Exception("Conflicting definitions were accepted");
        }
        catch (ArgumentException error) when (error.Message.StartsWith("Conflicting definitions", StringComparison.Ordinal)) { }
        ((Dictionary<string, object?>)composed["definitions"]!).Clear();
        Check(((Dictionary<string, object?>)child["definitions"]!).Count > 0, "Composition must not mutate its inputs");
        var handler = new Handler<object?, ApiAuthRequirement, object?, object?, TokenLifetimeConfig>(Contracts.Get("TokenLifetimeConfigSchema"),
            context => ValueTask.FromResult(new TokenLifetimeConfig { AccessTokenSeconds = context.Query.Required ? 300 : 900, RefreshTokenSeconds = 604800 }),
            query: Contracts.Get("ApiAuthRequirementSchema"));
        var tenantId = Guid.CreateVersion7().ToString(); var appId = Guid.CreateVersion7().ToString();
        var config = new ScopedConfig(new { managementOrigins = Array.Empty<string>(), tenants = new[] { new { id = tenantId, slug = "tenant", title = "Tenant", services = Array.Empty<object>() } },
            apps = new[] { new { id = appId, tenantId, slug = "app", title = "App", hostnames = new[] { "example.test" } } } });
        var context = new RequestContext(config.ById(tenantId, appId)!, new(), "GET", "/");
        var inputs = new Dictionary<string, object?>();
        Check(handler.Invoke(context, inputs).AsTask().GetAwaiter().GetResult() is TokenLifetimeConfig { AccessTokenSeconds: 900 }, "Typed handler input/output defaults changed");
        var prepared = handler.Prepare(context, inputs);
        var payload = new { @params = prepared.Params, query = prepared.Query, headers = prepared.Headers, request = prepared.Request };
        Check(Json.Write(Contracts.Parse(Contracts.Import(handler.InputDocument), payload)) == Json.Write(payload), "Handler type document differs from parsed inputs");
        foreach (var menu in new[] { false, true })
        {
            var registry = new Registry([new BetterPortal.Route("menu", "/menu", [new Operation(handler,
                new OperationDeclarationInput { OperationId = "menu.get", Method = HttpMethodInput.GET,
                    Title = "Menu", Description = "Menu", Auth = new ApiAuthRequirementInput(), Menu = menu })])]);
            var manifest = registry.Manifest(new ManifestDeclarationInput { PluginId = "org.example.menu", Title = "Menu", Description = "Menu", Version = "1.0.0" });
            var submission = ControlPlaneSync.BuildSubmission(manifest);
            using var operation = JsonDocument.Parse(Json.Write(submission.ViewIndex["menu"].Operations[0]));
            Check(operation.RootElement.GetProperty("menu").GetBoolean() == menu, "Menu policy must survive native manifest submission");
        }
        CheckWebhooks(guarded, tenantId, appId).GetAwaiter().GetResult();
        Console.WriteLine("Native C# generated types: defaults, presence, recursion, unions, open mappings, permissions and webhooks passed");
    }

    private static async Task CheckWebhooks(AnyVali.Schema schema, string tenantId, string appId)
    {
        var path = Directory.CreateTempSubdirectory("bp-webhook-");
        try
        {
            var serviceId = Guid.CreateVersion7().ToString();
            var targetId = Guid.CreateVersion7().ToString();
            var createdAt = DateTime.UtcNow.ToString("O");
            var declaration = Contracts.Parse<ManifestDeclarationInput>("ManifestDeclarationSchema", new {
                pluginId = "org.example.clients", version = "1.0.0", title = "Clients", description = "Client events",
                webhooks = new[] { new { id = "changed", title = "Changed", payloadSchema = AnyVali.V.Export(schema) } }
            });
            object Snapshot(bool enabled, string revision = "first", int maxAttempts = 10) => new {
                serviceIdentity = new { id = serviceId },
                tenants = new[] { new { id = tenantId, slug = "tenant", title = "Tenant", webhooksEnabled = enabled,
                    services = new[] { new { id = serviceId, hostname = "https://clients.example.test", createdAt } } } },
                apps = new[] { new { id = appId, tenantId, slug = "app", title = "App", hostnames = new[] { "example.test" } } },
                managementOrigins = Array.Empty<string>(),
                webhookTargets = new[] { new { id = targetId, tenantId, appId, serviceId, revision, maxAttempts, eventId = "changed",
                    url = "https://127.0.0.1/", secret = "sample-signing-value", createdAt, permissions = Array.Empty<string>() } }
            };
            await using var service = new Service(new Registry([]), declaration, new ScopedConfig(Snapshot(true)));
            Check(service.Manifest.M2mRequests.Any(r => r.Id == "auth.users.check"), "Missing user check declaration");
            var hooks = service.OpenWebhooks(path.FullName);
            var other = service.OpenWebhooks(path.FullName);
            var scope = new WebhookScope(tenantId, appId, serviceId, "changed");
            var payload = new { id = "one", secret = "private-field" };
            Check((await hooks.EmitAsync(scope with { AppId = "unknown" }, payload, "one")).Count == 0, "Cross-app delivery was accepted");
            var ids = await Task.WhenAll(hooks.EmitAsync(scope, payload, "one"), other.EmitAsync(scope, payload, "one"));
            Check(ids[0].Single() == ids[1].Single() && (await hooks.StatusAsync(targetId)).Pending == 1, "Replica enqueue duplicated a delivery");
            var stored = await File.ReadAllTextAsync(Path.Combine(path.FullName, targetId + ".json"));
            Check(!stored.Contains("private-field") && !stored.Contains("sample-signing-value"), "Unauthorized data persisted in webhook queue");
            var broken = Path.Combine(path.FullName, Guid.CreateVersion7() + ".json");
            await File.WriteAllTextAsync(broken, "{");
            await File.WriteAllBytesAsync(broken + ".pending", []);
            await Task.WhenAll(hooks.DrainAsync(), other.DrainAsync());
            Check(await File.ReadAllTextAsync(broken) == "{" && File.GetLastWriteTimeUtc(broken + ".pending") > DateTime.UtcNow.AddMinutes(4),
                "Unreadable queue was discarded or scheduled for immediate retry");
            var status = await hooks.StatusAsync(targetId);
            Check(status.Runs.Single() is { State: "retrying", Attempt: 1, HttpStatus: null } && status.NextAttempt > DateTimeOffset.UtcNow, "Expected private IP failure and one retry");
            // Simulate a due retry after a disable. Revoked queues must drain without sending.
            var queueFile = Path.Combine(path.FullName, targetId + ".json");
            var document = (Dictionary<string, object?>)Json.Read(await File.ReadAllTextAsync(queueFile))!;
            document["Next"] = null;
            await File.WriteAllTextAsync(queueFile, Json.Write(document));
            File.SetLastWriteTimeUtc(queueFile + ".pending", DateTime.UtcNow.AddMinutes(-1));
            await service.ApplySnapshot(Snapshot(true, "second"));
            await hooks.DrainAsync();
            var rotated = await hooks.StatusAsync(targetId);
            Check(rotated.Pending == 0 && rotated.Runs[0].State == "cancelled", "An old revision could retry");
            Check((await hooks.EmitAsync(scope, payload, "next")).Count == 1, "New revision could not enqueue");
            await service.ApplySnapshot(Snapshot(false, "second"));
            await hooks.DrainAsync();
            var disabled = await hooks.StatusAsync(targetId);
            Check(disabled.Pending == 0 && disabled.Runs[0].State == "cancelled" && !File.Exists(queueFile + ".pending"), "A disabled webhook could retry");
            Check((await hooks.EmitAsync(scope, payload, "two")).Count == 0, "Master webhook switch was ignored");

            // The configured cap can be lower than ten. It cannot extend the backoff schedule.
            foreach (var (configured, previous, expected) in new[] { (20, 9, 10), (2, 1, 2), (1, 1, 1) })
            {
                await service.ApplySnapshot(Snapshot(true, maxAttempts: configured));
                var pending = System.Text.Json.Nodes.JsonNode.Parse(stored)!;
                pending["Jobs"]![0]!["Attempts"] = previous;
                await File.WriteAllTextAsync(queueFile, pending.ToJsonString());
                await File.WriteAllBytesAsync(queueFile + ".pending", []);
                File.SetLastWriteTimeUtc(queueFile + ".pending", DateTime.UtcNow.AddMinutes(-1));
                await hooks.DrainAsync();
                var result = await hooks.StatusAsync(targetId);
                Check(result.Pending == 0 && result.Runs.Single().State == "failed" && result.Runs[0].Attempt == expected,
                    "Delivery attempt limit ignored");
            }

            // Restore a persisted owner job to exercise authorization without a network dependency.
            var authId = Guid.CreateVersion7().ToString();
            var ownerSnapshot = System.Text.Json.Nodes.JsonNode.Parse(Json.Write(Snapshot(true, maxAttempts: 1)))!;
            ownerSnapshot["apps"]![0]!["auth"] = JsonSerializer.SerializeToNode(new {
                serviceId = authId, expectedIssuer = "https://auth.example.test", expectedAudience = "test",
                jwksUri = "https://auth.example.test/jwks", roles = Array.Empty<string>()
            });
            ownerSnapshot["webhookTargets"]![0]!["ownerId"] = "subscriber";
            ownerSnapshot["webhookTargets"]![0]!["ownerAuthServiceId"] = authId;
            ownerSnapshot["m2m"] = JsonSerializer.SerializeToNode(new {
                localServiceIds = new[] { serviceId }, services = Array.Empty<object>(), grants = Array.Empty<object>(),
                bindings = new[] { new { id = Guid.CreateVersion7().ToString(), tenantId, appId, createdAt, sourceServiceId = serviceId,
                    targetServiceId = authId, requestId = "auth.users.check", contractId = "auth.users.check", targetViewId = "check" } }
            });
            await service.ApplySnapshot(ownerSnapshot);
            var fingerprint = Json.Write(new object[] { tenantId, appId, serviceId, "changed", "https://127.0.0.1/",
                "sample-signing-value", "first", "subscriber", authId, Array.Empty<string>() });
            var restored = System.Text.Json.Nodes.JsonNode.Parse(stored)!;
            restored["Jobs"]![0]!["Fingerprint"] = Convert.ToHexStringLower(
                System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(fingerprint)));
            async Task Restore()
            {
                restored["Next"] = null;
                await File.WriteAllTextAsync(queueFile, restored.ToJsonString());
                await File.WriteAllBytesAsync(queueFile + ".pending", []);
                File.SetLastWriteTimeUtc(queueFile + ".pending", DateTime.UtcNow.AddMinutes(-1));
            }
            await Restore();
            var offline = service.OpenWebhooks(path.FullName, _ => throw new ClientException(503, "Offline"));
            await offline.DrainAsync();
            var paused = await offline.StatusAsync(targetId);
            Check(paused.Pending == 1 && paused.Runs.Single() is { State: "paused", Attempt: 0 }, "Authorization outage consumed a delivery attempt");
            restored["Jobs"]![0]!["Pauses"] = 9;
            await Restore();
            await offline.DrainAsync();
            Check((await offline.StatusAsync(targetId)).Runs.Single().State == "failed", "Authorization budget did not stop retries");
            ownerSnapshot["m2m"]!["bindings"] = new System.Text.Json.Nodes.JsonArray();
            await service.ApplySnapshot(ownerSnapshot);
            await Restore();
            await offline.DrainAsync();
            Check((await offline.StatusAsync(targetId)).Runs.Single().State == "cancelled", "Removed binding did not cancel delivery");
        }
        finally { path.Delete(true); }
    }
}
