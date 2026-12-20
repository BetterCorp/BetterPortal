"""Named service grants and field filtering for validated AnyVali output."""
from __future__ import annotations

import json
from typing import Any, Mapping, TypeVar

import anyvali as av

T = TypeVar("T")
_OMIT = object()


def permission(key: str, schema: av.BaseSchema[T]) -> av.BaseSchema[T]:
    if not key or key.strip() != key:
        raise ValueError("Invalid permission key")
    return schema.metadata({"bpPermission": key})


def grants(app: Mapping[str, Any], roles: list[str], service_id: str) -> frozenset[str]:
    return frozenset(name for role in app.get("auth", {}).get("roles", []) if role["id"] in roles
                     for grant in role.get("servicePermissions", []) if grant["serviceId"] == service_id
                     for name in grant["permissions"])


def _condition(node):
    key = node.get("metadata", {}).get("bpPermission")
    if key is not None:
        if not isinstance(key, str) or not key.strip(): raise ValueError("Invalid permission metadata")
        return key
    if node["kind"] in ("optional", "nullable"):
        return _condition(node.get("inner") or node["schema"])


def _branches(node):
    if node["kind"] in ("optional", "nullable"):
        return [node.get("inner") or node["schema"]]
    if node["kind"] in ("union", "intersection"):
        return node.get("variants", node.get("allOf", node.get("schemas", [])))
    return []


def public_fields(doc):
    """Output contracts may omit protected fields. Producer schemas retain requiredness."""
    # Materialize each occurrence separately, even for shared Python node objects.
    result = json.loads(json.dumps(doc))
    definitions = result.get("definitions", {})
    aliases: dict[str, str] = {}

    def may_omit(node, seen):
        if _condition(node): return True
        if node["kind"] == "ref":
            name = node["ref"].removeprefix("#/definitions/")
            if name in seen: return False
            seen.add(name)
            return may_omit(definitions[name], seen)
        return any(may_omit(child, seen) for child in _branches(node))

    def visit(node, guarded=False):
        kind = node["kind"]
        guarded = guarded or may_omit(node, set())
        if guarded: node.pop("default", None)
        if kind == "object":
            for name, child in node["properties"].items():
                if visit(child):
                    node["required"] = [key for key in node.get("required", []) if key != name]
                    if child["kind"] != "optional":
                        node["properties"][name] = {"kind": "optional", "inner": child}
        elif kind == "ref" and guarded:
            # A missing optional field can still acquire a default through a ref.
            # Project a separate definition so ordinary fields keep their defaults.
            name = node["ref"].removeprefix("#/definitions/")
            if name not in aliases:
                alias = name + "WithoutDefault"
                while alias in definitions: alias += "_"
                aliases[name] = alias
                definitions[alias] = json.loads(json.dumps(doc["definitions"][name]))
                visit(definitions[alias], True)
            node["ref"] = "#/definitions/" + aliases[name]
        elif kind == "array": visit(node["items"])
        elif kind == "record": visit(node.get("valueSchema") or node["values"])
        elif kind == "tuple":
            for child in node.get("items", node.get("elements", [])): visit(child)
        else:
            for child in _branches(node): visit(child, guarded)
        return guarded

    visit(result["root"])
    for name in doc.get("definitions", {}): visit(definitions[name])
    return result


def filtered(doc, value, permissions):
    """Never re-parse or fill defaults after filtering a response or retry."""
    def visit(node, item):
        key = _condition(node)
        if key and key not in permissions: return _OMIT
        if item is _OMIT: return item
        kind = node["kind"]
        if kind in ("optional", "nullable"): return visit(node.get("inner") or node["schema"], item)
        if kind == "ref": return visit(doc["definitions"][node["ref"].removeprefix("#/definitions/")], item)
        if kind in ("union", "intersection"):
            for child in _branches(node): item = visit(child, item)
        if kind in ("object", "record") and isinstance(item, dict):
            result = {}
            for name, field in item.items():
                child = node["properties"].get(name) if kind == "object" else node.get("values") or node["valueSchema"]
                projected = visit(child, field) if child else field
                if projected is not _OMIT: result[name] = projected
            return result
        if kind in ("array", "tuple") and isinstance(item, list):
            children = node.get("items", node.get("elements", []))
            items = [visit(children if kind == "array" else children[i], v) for i, v in enumerate(item)]
            if any(v is _OMIT for v in items): raise ValueError("Permissions must guard fields")
            return items
        return item
    result = visit(doc["root"], value)
    if result is _OMIT: raise ValueError("Permissions must guard fields")
    return result
