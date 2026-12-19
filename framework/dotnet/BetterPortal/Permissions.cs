using AnyVali;
using System.Runtime.CompilerServices;
using System.Text.Json;
using Node = System.Collections.Generic.Dictionary<string, object?>;

namespace BetterPortal;

/// <summary>Named grants are local to the installed service. Protected fields are required
/// for producers unless explicitly optional, and optional in public documents.</summary>
public static class Permissions
{
    private sealed record Policy(Node? Document);
    private static readonly ConditionalWeakTable<Schema, Policy> Policies = new();
    private static readonly object Omit = new();
    internal static Node? Document(Schema schema) => Policies.GetValue(schema, value =>
    {
        var document = Operation.Export(value);
        return new Policy(Json.Write(document).Contains("\"bpPermission\"", StringComparison.Ordinal) ? document : null);
    }).Document;

    public static Schema Permission(string key, Schema value)
    {
        if (string.IsNullOrWhiteSpace(key) || key.Trim() != key) throw new ArgumentException("Expected a non-empty permission key");
        var document = Operation.Export(value);
        var root = (Node)document["root"]!;
        var metadata = (Node)(root.GetValueOrDefault("metadata") ?? new Node());
        metadata["bpPermission"] = key;
        root["metadata"] = metadata;
        var result = Contracts.Import(document);
        if (Key((Node)Operation.Export(result)["root"]!) != key)
            throw new InvalidOperationException("Schema failed to preserve permission metadata");
        return result;
    }

    private static Node Inner(Node node) => (Node)(node.GetValueOrDefault("inner") ?? node["schema"])!;
    private static string? Key(Node node)
    {
        if (node.GetValueOrDefault("metadata") is Node metadata && metadata.TryGetValue("bpPermission", out var key))
            return key is string id && !string.IsNullOrWhiteSpace(id) ? id : throw new ArgumentException("Invalid permission metadata");
        return node["kind"] is "optional" or "nullable" ? Key(Inner(node)) : null;
    }

    // A reference or variant can supply a default even after its referring property
    // becomes optional. Follow only nodes that describe the same value.
    private static HashSet<Node> Related(Node document, Node field, Action<Node, string>? redirect = null)
    {
        var seen = new HashSet<Node>();
        var pending = new Stack<Node>();
        pending.Push(field);
        while (pending.TryPop(out var node))
        {
            if (!seen.Add(node)) continue;
            switch (node["kind"])
            {
                case "optional": case "nullable": pending.Push(Inner(node)); break;
                case "ref":
                    var path = (string)node["ref"]!;
                    if (!path.StartsWith("#/definitions/", StringComparison.Ordinal)) throw new ArgumentException("Unknown permission reference");
                    var name = path["#/definitions/".Length..];
                    if (redirect is null) pending.Push((Node)((Node)document["definitions"]!)[name]!);
                    else redirect(node, name);
                    break;
                case "intersection": case "union":
                    foreach (var child in ((List<object?>)(node.GetValueOrDefault("allOf") ?? node["variants"])!).Cast<Node>())
                        pending.Push(child);
                    break;
            }
        }
        return seen;
    }

    public static Node Public(Schema schema) => Public(Operation.Export(schema));
    internal static Node Public(Node document)
    {
        if (!Json.Write(document).Contains("\"bpPermission\"", StringComparison.Ordinal)) return document;
        var result = (Node)Json.Read(Json.Write(document))!;
        var guarded = new List<Node>();
        void Visit(object? value)
        {
            if (value is List<object?> list) foreach (var item in list) Visit(item);
            if (value is not Node node) return;
            foreach (var item in node.Values.ToArray()) Visit(item);
            if (node.GetValueOrDefault("kind") is not "object" || node.GetValueOrDefault("properties") is not Node fields) return;
            foreach (var (name, field) in fields.ToArray())
            {
                if (field is not Node child) continue;
                var related = Related(result, child);
                if (!related.Any(item => Key(item) is not null)) continue;
                (node.GetValueOrDefault("required") as List<object?>)?.Remove(name);
                if (related.Any(item => item.ContainsKey("default"))) guarded.Add(child);
                if (child["kind"] is not "optional") fields[name] = new Node { ["kind"] = "optional", ["inner"] = child };
            }
        }
        Visit(result["root"]);
        Visit(result.GetValueOrDefault("definitions"));

        // Redirect only guarded uses. Finish projecting nested properties before copying
        // their enclosing definition, and reuse each alias even for recursive references.
        var aliases = new Dictionary<string, string>(StringComparer.Ordinal);
        var copies = new Queue<(string Source, string Alias)>();
        var definitions = (Node?)result.GetValueOrDefault("definitions") ?? new Node();
        void Redirect(Node reference, string name)
        {
            if (!aliases.TryGetValue(name, out var alias))
            {
                alias = name + "WithoutDefault";
                while (definitions.ContainsKey(alias) || aliases.ContainsKey(alias)) alias += "_";
                aliases[name] = aliases[alias] = alias;
                copies.Enqueue((name, alias));
            }
            reference["ref"] = "#/definitions/" + alias;
        }
        void StripDefaults(Node field)
        {
            foreach (var item in Related(result, field, Redirect)) item.Remove("default");
        }
        foreach (var field in guarded) StripDefaults(field);
        while (copies.TryDequeue(out var pair))
        {
            var copy = (Node)Json.Read(Json.Write(definitions[pair.Source]))!;
            definitions[pair.Alias] = copy;
            StripDefaults(copy);
        }
        return result;
    }

    public static IReadOnlySet<string> Grants(Node app, IEnumerable<string> roles, string? installation)
    {
        var ids = roles.ToHashSet(StringComparer.Ordinal);
        if (installation is null || app.GetValueOrDefault("auth") is not Node auth) return new HashSet<string>();
        return ClientContract.Items(auth, "roles").Where(role => ids.Contains((string)role["id"]!))
            .SelectMany(role => ClientContract.Items(role, "servicePermissions"))
            .Where(item => Equals(installation, item["serviceId"]))
            .SelectMany(item => ((List<object?>)item["permissions"]!).Cast<string>()).ToHashSet(StringComparer.Ordinal);
    }

    internal static object? Project(Schema schema, object? value, IPermissionContext? context) =>
        Document(schema) is { } document ? Filter(document, value, key => context?.Can(key) == true) : value;

    internal static T ProjectTyped<T>(Schema schema, T value, IPermissionContext? context)
    {
        if (Document(schema) is null) return value;
        var projected = Project(schema, value, context);
        return JsonSerializer.Deserialize<T>(Json.Write(projected), Json.Options)!;
    }

    /// <summary>Project an already validated value without mutating the producer object.</summary>
    public static object? Filter(Node document, object? value, Func<string, bool> can)
    {
        object? Visit(Node node, object? data, int depth)
        {
            if (depth > 256) throw new ArgumentException("Permission traversal depth exceeded");
            if (Key(node) is { } key && !can(key)) return Omit;
            if (data is null && Related(document, node).Any(item => Key(item) is { } permission && !can(permission))) return Omit;
            if (data is null || ReferenceEquals(data, Omit)) return data;
            switch (node["kind"])
            {
                case "optional": case "nullable": return Visit(Inner(node), data, depth + 1);
                case "ref":
                    var path = (string)node["ref"]!;
                    if (!path.StartsWith("#/definitions/", StringComparison.Ordinal)) throw new ArgumentException("Unknown permission reference");
                    return Visit((Node)((Node)document["definitions"]!)[path["#/definitions/".Length..]]!, data, depth + 1);
                case "intersection": case "union":
                    foreach (var variant in ((List<object?>)(node.GetValueOrDefault("allOf") ?? node["variants"])!).Cast<Node>())
                        data = Visit(variant, data, depth + 1);
                    break;
                case "object" or "record" when data is Node fields:
                    foreach (var (name, item) in fields.ToArray())
                    {
                        var field = node["kind"] is "object" ? ((Node)node["properties"]!).GetValueOrDefault(name)
                            : node.GetValueOrDefault("valueSchema") ?? node["values"];
                        if (field is not Node child) continue;
                        var filtered = Visit(child, item, depth + 1);
                        if (ReferenceEquals(filtered, Omit)) fields.Remove(name);
                        else fields[name] = filtered;
                    }
                    break;
                case "array" or "tuple" when data is List<object?> items:
                    var children = node.GetValueOrDefault("items") ?? node["elements"];
                    for (int i = 0; i < items.Count; i++)
                    {
                        var child = children as Node ?? (Node)((List<object?>)children!)[i]!;
                        items[i] = Visit(child, items[i], depth + 1);
                        if (ReferenceEquals(items[i], Omit)) throw new ArgumentException("Only object fields may be permission guarded");
                    }
                    break;
            }
            return data;
        }
        var result = Visit((Node)document["root"]!, Json.Read(Json.Write(value)), 0);
        if (ReferenceEquals(result, Omit)) throw new ArgumentException("Only object fields may be permission guarded");
        return result;
    }
}

public interface IPermissionContext
{
    bool Can(string permission);
}
