"""Operation registration and manifests derived from native AnyVali contracts."""
from __future__ import annotations

from copy import deepcopy
import re
from types import MappingProxyType
from typing import Any, Iterable, Mapping, cast

from .permissions import public_fields, filtered
from .contracts import contract, export, parse
from .generated_types import OperationDeclarationInput, OperationDeclaration, ManifestDeclarationInput, PluginManifest, BpSchemaOutput, ViewRenderError
from .handler import Handler, RequestContext, Invocation
from .finite import FiniteHandler
from .feeds import SseFeed
from .response import RawHandler, RawResponse
from .rendering import Renderer, RenderContext, html_metadata, content_type, renderers as unique_renderers


class Operation:
    def __init__(self, handler: Handler[Any, Any, Any, Any, Any] | RawHandler[Any, Any, Any, Any], declaration: OperationDeclarationInput, *, error_renderers: Iterable[Renderer[ViewRenderError]] = ()):
        self.handler = handler
        self._declaration = parse("OperationDeclarationSchema", declaration)
        if isinstance(handler, FiniteHandler) and self.method != "GET":
            raise ValueError("Finite streams require a GET operation")
        self.error_renderers = unique_renderers(error_renderers)
        if any(item.identity[3] < 400 for item in self.error_renderers): raise ValueError("Error renderers require an error status")

    @property
    def declaration(self) -> OperationDeclaration:
        return cast(OperationDeclaration, deepcopy(self._declaration))

    @property
    def id(self) -> str: return self._declaration["operationId"]

    @property
    def method(self) -> str: return self._declaration["method"]

    async def invoke(self, context: RequestContext, values: Mapping[str, Any]) -> Any:
        return (await self.execute(context, values)).value

    async def execute(self, context: RequestContext, values: Mapping[str, Any]) -> Invocation[Any]:
        if context.method != self.method:
            raise ValueError("Operation method does not match the request context")
        return await self.handler.execute(context, values)

    async def render_error(self, context: RenderContext, message: str, fallback: Iterable[Renderer[ViewRenderError]] = ()) -> RawResponse | None:
        route = context.route_info
        identity = (route["renderer"], route["kind"], route.get("key"), route["status"])
        renderer = next((item for item in (*self.error_renderers, *fallback) if item.identity == identity), None)
        if renderer is None and not any(item.identity[:3] == identity[:3] for item in self.handler.renderers): return None
        html = await renderer.render(parse("ViewRenderErrorSchema", {"error": message, "status": route["status"]}), context) if renderer is not None else ""
        mode = route["mode"] if route["kind"] == "page" else "fragment"
        return RawResponse(html.encode("utf-8"), status=route["status"], headers={"content-type": content_type(mode, self._declaration.get("chrome"))})

    def metadata(self, view_id: str, aliases: Mapping[str, str], plugin_id: str) -> dict[str, Any]:
        result = deepcopy(self._declaration)
        if self.handler.response_schema is not None:
            for scenario in result["demoScenarios"]:
                scenario["response"] = filtered(export(self.handler.response_schema), self.handler.response_schema.parse(scenario["response"]), frozenset())
        result.update({target: export(self.handler.schemas[source]) if source in self.handler.schemas else {}
                       for source, target in (("query", "querySchema"), ("headers", "headersSchema"), ("request", "bodySchema"))})
        html = html_metadata(self.handler.renderers, self.handler.stream_renderers if isinstance(self.handler, FiniteHandler) else ())
        result.update(jsonResponseSchema=public_fields(export(self.handler.response_schema)) if self.handler.response_schema is not None else {}, metadataResponseSchema={}, renderable=bool(html["renderers"]), html=html)
        if self.handler.is_raw: result["raw"] = True
        if isinstance(self.handler, FiniteHandler): result["streaming"] = self.handler.streaming_metadata()
        result.setdefault("sitemap", {"kind": "default"})
        for dependency in result["dependencies"]:
            if "serviceId" in dependency:
                alias = dependency["serviceId"]
                if alias not in aliases:
                    raise ValueError("Unknown dependency alias: " + alias)
                if aliases[alias] == plugin_id: dependency.pop("serviceId")
                else: dependency["serviceId"] = aliases[alias]
        for descriptor in result["apiContracts"]:
            if not set(descriptor.get("modes", ["service"])).issubset(result["auth"]["callers"]):
                raise ValueError("API contract caller modes are not allowed by the operation")
            descriptor.update(viewId=view_id, methods=[self.method])
        for rule in result["robots"]:
            if not re.fullmatch(r"[A-Za-z0-9*._-]{1,100}", rule["userAgent"]):
                raise ValueError("Invalid robots user-agent token")
        return parse("ViewOperationMetadataSchema", result)


def _segments(path: str) -> tuple[str, ...]:
    if not path.startswith("/") or any(char in path for char in "?#\\%") or any(ord(char) < 33 for char in path):
        raise ValueError("Expected a root-relative route path")
    segments = tuple(path[1:].split("/")) if path != "/" else ()
    if any(not segment or segment in (".", "..") or any(char in segment for char in "[]{}") for segment in segments):
        raise ValueError("Invalid route segment")
    parameters = [segment[1:] for segment in segments if segment.startswith(":")]
    if any(not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name) for name in parameters) or len(parameters) != len(set(parameters)):
        raise ValueError("Invalid or duplicate route parameter")
    if any(":" in segment and not segment.startswith(":") for segment in segments):
        raise ValueError("Parameters must occupy a complete route segment")
    return segments


def _path_matches(mounted: str, registered: str) -> bool:
    try:
        left, right = _segments(mounted.rstrip("/") or "/"), _segments(registered)
        return len(left) == len(right) and all(a == b or a.startswith(":") or b.startswith(":") for a, b in zip(left, right))
    except ValueError:
        return False


class Route:
    def __init__(self, view_id: str, path: str, operations: Iterable[Operation], *, path_variants: Iterable[str] = (),
                 sse: SseFeed[Any, Any, Any, Any, Any, Any] | None = None, title: str | None = None, description: str | None = None):
        self.view_id = contract("ViewMetadataSchema", "viewId").parse(view_id)
        self.title = contract("ViewMetadataSchema", "title").parse(title) if title is not None else None
        self.description = contract("ViewMetadataSchema", "description").parse(description) if description is not None else None
        self.paths = tuple(sorted(set([path, *path_variants]), key=lambda value: (-sum(segment.startswith(":") for segment in _segments(value)), -len(value), value)))
        self.operations = tuple(operations)
        self.sse = sse
        if not self.operations or len({operation.method for operation in self.operations}) != len(self.operations):
            raise ValueError("A route needs unique method operations")
        if sse is not None and (sse.route.view_id != self.view_id or not any(operation.method == "GET" and operation.handler is sse.owner for operation in self.operations)):
            raise ValueError("SSE must belong to this view's GET handler")
        schemas = [export(operation.handler.schemas["params"]) if "params" in operation.handler.schemas else {} for operation in self.operations]
        if any(schema != schemas[0] for schema in schemas[1:]):
            raise ValueError("A view must publish one consistent params schema")

    @property
    def has_sse(self) -> bool:
        return self.sse is not None or any(isinstance(operation.handler, FiniteHandler) for operation in self.operations)

    @property
    def param_names(self) -> list[str]:
        return list(dict.fromkeys(segment[1:] for path in self.paths for segment in _segments(path) if segment.startswith(":")))


class Registry:
    def __init__(self, routes: Iterable[Route], *, dependencies: Mapping[str, str] | None = None):
        self.routes = tuple(routes)
        self.dependencies = MappingProxyType({alias: parse("PluginIdSchema", plugin) for alias, plugin in (dependencies or {}).items()})
        view_ids, operation_ids, paths = set(), set(), set()
        for route in self.routes:
            if route.view_id in view_ids: raise ValueError("Duplicate view ID: " + route.view_id)
            view_ids.add(route.view_id)
            for operation in route.operations:
                if operation.id in operation_ids: raise ValueError("Duplicate operation ID: " + operation.id)
                operation_ids.add(operation.id)
                for path in route.paths:
                    key = (operation.method, tuple(":" if part.startswith(":") else part for part in _segments(path)))
                    if key in paths: raise ValueError("Ambiguous route path: " + path)
                    paths.add(key)
        bindings = [(route, path) for route in self.routes for path in route.paths]
        for route in self.routes:
            if not route.has_sse: continue
            for path in route.paths:
                stream_path = path.rstrip("/") + "/__sse"
                # A route's own optional variants share the same streaming operation.
                if any((other is not route or candidate == stream_path) and _path_matches(candidate, stream_path) for other, candidate in bindings):
                    raise ValueError("Route conflicts with SSE: " + stream_path)
                bindings.append((route, stream_path))

    def manifest(self, declaration: ManifestDeclarationInput) -> PluginManifest:
        result = parse("ManifestDeclarationSchema", declaration)
        for event in result["webhooks"]:
            if event["payloadSchema"]: event["payloadSchema"] = public_fields(event["payloadSchema"])
        if result["webhooks"] and not any(item["id"] == "auth.users.check" for item in result["m2mRequests"]):
            result["m2mRequests"].append({"id": "auth.users.check", "title": "Auth users check", "contractId": "auth.users.check",
                "version": "1.0.0", "mode": "service", "methods": ["POST"], "permissions": ["create"], "requiredCapabilities": [], "optional": True})
        resources = result["developerResources"]
        if len({resource["id"] for resource in resources}) != len(resources): raise ValueError("Duplicate developer resource ID")
        if any(len(resource["content"].encode("utf-8")) > 512 * 1024 for resource in resources):
            raise ValueError("Developer resource exceeds 512 KiB")
        plugin_id = result["pluginId"]
        local = {(operation.id, operation.method) for route in self.routes for operation in route.operations}
        views, contracts = [], list(result["apiContracts"])
        for route in self.routes:
            operations = [operation.metadata(route.view_id, self.dependencies, plugin_id) for operation in route.operations]
            for operation in operations:
                for dependency in operation["dependencies"]:
                    if "serviceId" not in dependency and (dependency["operationId"], dependency["method"]) not in local:
                        raise ValueError("Unavailable local operation dependency")
                contracts.extend(operation["apiContracts"])
            primary = next((item for item in operations if item["method"] == "GET"), operations[0])
            schema = route.operations[0].handler.schemas.get("params")
            views.append({"viewId": route.view_id, "path": route.paths[0], "pathVariants": list(route.paths) if len(route.paths) > 1 else [],
                          "title": route.title if route.title is not None else primary["title"],
                          "description": route.description if route.description is not None else primary["description"],
                          "paramsSchema": export(schema) if schema is not None else {}, "operations": operations})
        capabilities = list(dict.fromkeys([*result["capabilities"], "view.json", "view.metadata"]))
        renderers, modes = [], []
        if "shell" in result:
            renderers.append(result["shell"]["renderer"])
            capabilities.append("renderer." + renderers[0])
        for route in self.routes:
            for registered in route.operations:
                if isinstance(registered.handler, FiniteHandler):
                    capabilities.append("stream.ndjson")
                    for theme in registered.handler.stream_renderers:
                        renderers.append(theme); modes.append("fragment")
                        capabilities.extend(["renderer." + theme, "view.sse-render", "view.html"])
                for renderer in registered.handler.renderers:
                    theme, kind, _, status = renderer.identity
                    if status != 200: continue
                    renderers.append(theme); capabilities.append("renderer." + theme)
                    if kind == "page": modes.append("page")
                    if kind == "fragment": modes.append("fragment")
                    if kind in ("page", "component"): capabilities.append("view.html")
        if result["configSchemas"]:
            existing = {item["id"] for item in result["adminApis"]}
            for identifier, title, description, path, methods in (
                ("config.schema", "Config Schema", "BetterPortal-managed config schemas for this service.", "/.well-known/bp/config/schema", ["GET"]),
                ("config.values", "Config Values", "Read and write BetterPortal-managed config values.", "/.well-known/bp/config", ["GET", "POST"])):
                if identifier not in existing:
                    result["adminApis"].append({"id": identifier, "title": title, "description": description, "path": path, "methods": methods, "supportsCustomUi": False})
        result.update(protocolVersion=2, views=views, capabilities=list(dict.fromkeys(capabilities)), supportedRenderers=list(dict.fromkeys(renderers)), supportedRenderModes=list(dict.fromkeys(modes)), apiContracts=contracts)
        return cast(PluginManifest, parse("PluginManifestSchema", result))

    def schema(self, declaration: ManifestDeclarationInput) -> BpSchemaOutput:
        result = {"manifest": self.manifest(declaration), "routes": [
            {"viewId": route.view_id, "path": route.paths[0], "pathVariants": list(route.paths) if len(route.paths) > 1 else [],
             "operations": [{"operationId": operation.id, "method": operation.method} for operation in route.operations],
             "paramNames": route.param_names, **self._rendering(route)} for route in self.routes]}
        return cast(BpSchemaOutput, parse("BpSchemaOutputSchema", result))

    @staticmethod
    def _rendering(route: Route) -> dict[str, Any]:
        themes: list[str] = []
        components = []
        fragments: dict[tuple[str, str, str, str], dict[str, Any]] = {}
        for operation in route.operations:
            if isinstance(operation.handler, FiniteHandler): themes.extend(operation.handler.stream_renderers)
            for renderer in operation.handler.renderers:
                theme, kind, key, status = renderer.identity
                if status != 200: continue
                themes.append(theme)
                if kind == "component": components.append(key)
                if kind == "fragment":
                    location, identifier = cast(str, key).split(".")
                    item = fragments.setdefault((location, identifier, operation.id, operation.method),
                        {"fragmentLocation": location, "fragmentId": identifier, "operationId": operation.id, "method": operation.method, "renderers": []})
                    item["renderers"].append(theme)
        return {"renderers": list(dict.fromkeys(themes)), "hasFragments": bool(fragments), "fragments": list(fragments.values()), "components": list(dict.fromkeys(components))}
