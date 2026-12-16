#!/usr/bin/env python3
"""Generate packages/facade/src/generated/tools.json from the Talya registry manifest.

Reads the extracted registry (140 tools: name, description, inputSchema,
annotations, dispatch snippets, GraphQL query constants) produced from
Talya1412/nexus-mcp, plus the upstream Python sources (parsed via AST for
full, untruncated dispatch calls, _MOD_SEARCH_FIELDS, and _inline_args
argument mappings), and emits runtime dispatch descriptors:

  rest          single _call/_api REST dispatch (method, path template, params/data specs)
  graphql       single _gql_call with a literal/named query and a variables spec
  graphqlInline f-string mutation with _inline_args(...) keyword arguments
  graphqlGameId two-step tools: _GAME_ID_QUERY lookup, then a main query using gameId
  hand          bespoke TypeScript handler (see packages/facade/src/hand.ts)
  pending       registered, but returns a clear "not yet ported" error

Usage:
  python scripts/generate_tools.py [--manifest PATH] [--sources-dir PATH] [--out PATH]

The manifest snippets are truncated at 400 chars upstream, so when the Python
sources are available their AST calls are preferred; the manifest snippet is
only a fallback. Defaults look for a staging workspace at
%USERPROFILE%\\vortex-nexus-mcp-unified.
"""
from __future__ import annotations

import argparse
import ast
import json
import os
import re
import sys
from pathlib import Path

HAND = {
    "nexus_validate_key", "nexus_get_games", "nexus_get_mod_files",
    "nexus_get_download_link", "nexus_download_mod_file",
    "nexus_search_mods", "nexus_get_mod_v2", "nexus_get_user_v2",
    "nexus_search_collections", "nexus_search_users", "nexus_search_games",
    "nexus_resolve_domain", "nexus_graphql_query", "nexus_graphql_introspect",
    "nexus_oauth_login", "nexus_oauth_exchange", "nexus_oauth_status",
    "nexus_oauth_refresh", "nexus_oauth_logout",
}

GAME_ID_QUERY_TEXT = "\nquery GameId($domain: String!) {\n  game(domainName: $domain) { id domainName name }\n}\n"
CALL_FNS = ("_call", "_gql_call", "_api", "_graphql")


def const_str(node) -> str | None:
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else None


def inner_name(node) -> str | None:
    """Unwrap _opt(x) / str(x) / x.lower() / x.strip() to the underlying Name id."""
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Call):
        if isinstance(node.func, ast.Name) and node.func.id in ("_opt", "str") and len(node.args) == 1:
            return inner_name(node.args[0])
        if isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name):
            return node.func.value.id
    return None


def value_spec(node, props: set[str]):
    if isinstance(node, ast.Constant):
        return {"const": node.value}
    if isinstance(node, ast.Name):
        return {"prop": node.id} if node.id in props else None
    if isinstance(node, ast.Call):
        # str(x) / _opt(x) / x.lower() / x.strip()
        if isinstance(node.func, ast.Name) and node.func.id == "str" and len(node.args) == 1:
            n = inner_name(node.args[0])
            if n in props:
                return {"prop": n, "transform": "str"}
            return None
        if isinstance(node.func, ast.Name) and node.func.id == "_opt" and len(node.args) == 1:
            n = inner_name(node.args[0])
            return {"prop": n} if n in props else None
        if isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name) \
                and node.func.attr in ("lower", "strip", "upper"):
            n = node.func.value.id
            if n in props:
                return {"prop": n, "transform": node.func.attr}
            return None
        return None
    if isinstance(node, ast.List):
        items = [value_spec(e, props) for e in node.elts]
        if any(i is None for i in items):
            return None
        return {"list": items}
    if isinstance(node, ast.ListComp) and len(node.generators) == 1:
        gen = node.generators[0]
        elt = node.elt
        if isinstance(gen.target, ast.Name) and isinstance(gen.iter, ast.Name) and gen.iter.id in props \
                and isinstance(elt, ast.Call) and isinstance(elt.func, ast.Name) and elt.func.id == "str" \
                and len(elt.args) == 1 and isinstance(elt.args[0], ast.Name) and elt.args[0].id == gen.target.id:
            return {"prop": gen.iter.id, "transform": "strList"}
        return None
    if isinstance(node, ast.Dict):
        entries = {}
        for k, v in zip(node.keys, node.values):
            ks = const_str(k) if k is not None else None
            if ks is None:
                return None
            spec = value_spec(v, props)
            if spec is None:
                return None
            entries[ks] = spec
        return {"dict": entries}
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub) and isinstance(node.operand, ast.Constant) \
            and isinstance(node.operand.value, (int, float)):
        return {"const": -node.operand.value}
    return None


def dict_spec(node, props, allow_locals: set[str] | None = None):
    """Dict node -> {key: spec}. allow_locals: variable names allowed besides props (game_id)."""
    if node is None:
        return {}
    if not isinstance(node, ast.Dict):
        return None
    out = {}
    for k, v in zip(node.keys, node.values):
        ks = const_str(k) if k is not None else None
        if ks is None:
            return None
        if allow_locals and isinstance(v, ast.Name) and v.id in allow_locals:
            out[ks] = {"local": v.id}
            continue
        spec = value_spec(v, props)
        if spec is None:
            return None
        out[ks] = spec
    return out


def kwarg(call: ast.Call, name: str):
    for kw in call.keywords:
        if kw.arg == name:
            return kw.value
    return None


def path_template(node, props):
    s = const_str(node)
    if s is not None:
        return s
    if isinstance(node, ast.JoinedStr):
        parts = []
        for v in node.values:
            if isinstance(v, ast.Constant) and isinstance(v.value, str):
                parts.append(v.value)
            elif isinstance(v, ast.FormattedValue) and isinstance(v.value, ast.Name) and v.value.id in props:
                parts.append("{" + v.value.id + "}")
            else:
                return None
        return "".join(parts)
    return None


def fold_query(node, consts: dict[str, str]):
    s = const_str(node)
    if s is not None:
        return s
    if isinstance(node, ast.Name):
        return consts.get(node.id)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        left, right = fold_query(node.left, consts), fold_query(node.right, consts)
        if left is not None and right is not None:
            return left + right
    return None


def parse_snippet(src: str):
    tree = ast.parse(src.strip(), mode="eval")
    return tree.body if isinstance(tree.body, ast.Call) else None


def preorder(node):
    yield node
    for child in ast.iter_child_nodes(node):
        yield from preorder(child)


def extract_sources(sources_dir: Path):
    """Return (calls_by_tool, inline_map, page_roots, domain_checked) from Python AST.

    calls_by_tool: tool name -> [(fn, ast.Call)] in source order for
    _call/_gql_call/_api/_graphql nodes (including those nested in _gql_page).
    domain_checked: tool names whose body calls _check_domain(domain_name).
    """
    calls_by_tool: dict[str, list] = {}
    inline_map: dict[str, dict[str, str]] = {}
    page_roots: dict[str, str] = {}
    domain_checked: set[str] = set()
    for py in sources_dir.rglob("*.py"):
        try:
            tree = ast.parse(py.read_text(encoding="utf-8"))
        except (OSError, SyntaxError):
            continue
        for node in ast.walk(tree):
            if not (isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name.startswith("nexus_")):
                continue
            fn_calls = []
            for sub in preorder(node):
                if isinstance(sub, ast.Call) and isinstance(sub.func, ast.Name):
                    if sub.func.id in CALL_FNS:
                        fn_calls.append((sub.func.id, sub))
                    elif sub.func.id == "_inline_args":
                        mapping, ok = {}, True
                        for kw in sub.keywords:
                            if kw.arg is None:
                                ok = False
                                break
                            n = inner_name(kw.value)
                            if n is None:
                                ok = False
                                break
                            mapping[kw.arg] = n
                        if ok and mapping:
                            inline_map[node.name] = mapping
                    elif sub.func.id == "_gql_page" and len(sub.args) >= 2:
                        root = const_str(sub.args[1])
                        if root:
                            page_roots[node.name] = root
                    elif sub.func.id == "_check_domain" and sub.args \
                            and isinstance(sub.args[0], ast.Name) and sub.args[0].id == "domain_name":
                        domain_checked.add(node.name)
            if fn_calls:
                calls_by_tool[node.name] = fn_calls
    return calls_by_tool, inline_map, page_roots, domain_checked


def extract_mod_search_fields(sources_dir: Path) -> str | None:
    core = sources_dir / "_core.py"
    if not core.exists():
        return None
    m = re.search(r'_MOD_SEARCH_FIELDS = """(.*?)"""', core.read_text(encoding="utf-8"), re.S)
    return m.group(1) if m else None


def classify(tool, consts, inline_map, src_calls, src_page_roots, domain_checked=frozenset()):
    name = tool["name"]
    props = set((tool.get("inputSchema") or {}).get("properties", {}).keys())
    required = set((tool.get("inputSchema") or {}).get("required") or [])
    dispatch = tool.get("dispatch") or []

    if name in HAND:
        return {"kind": "hand"}

    page_root = src_page_roots.get(name)
    if not page_root:
        for d in dispatch:
            if d.get("fn") == "_gql_page":
                m = re.search(r",\s*'([A-Za-z_][A-Za-z0-9_]*)'\)\s*$", d.get("args", ""))
                if m:
                    page_root = m.group(1)

    calls = list(src_calls.get(name, []))
    if not calls:
        for d in dispatch:
            if d.get("fn") in CALL_FNS:
                try:
                    call = parse_snippet(d["args"])
                except (SyntaxError, ValueError):
                    call = None
                if call is not None:
                    calls.append((d["fn"], call))

    if not calls:
        return {"kind": "pending", "reason": "no portable dispatch (custom Python logic)"}

    def degame(calls_list):
        """Try the two-step _GAME_ID_QUERY pattern; return descriptor or None."""
        if len(calls_list) != 2 or calls_list[0][0] != "_gql_call":
            return None
        first, second = calls_list[0][1], calls_list[1][1]
        q1 = fold_query(first.args[0], consts) if first.args else None
        if q1 != GAME_ID_QUERY_TEXT or len(first.args) < 2:
            return None
        domain_spec = dict_spec(first.args[1], props)
        q2 = fold_query(second.args[0], consts) if second.args else None
        vars2 = dict_spec(second.args[1], props, allow_locals={"game_id"}) if len(second.args) >= 2 else {}
        if not domain_spec or not q2 or vars2 is None or "domain" not in domain_spec:
            return None
        domain_prop = domain_spec["domain"].get("prop")
        if not domain_prop or vars2.get("gameId") != {"local": "game_id"}:
            return None
        rest_vars = {k: v for k, v in vars2.items() if k != "gameId"}
        return {
            "kind": "graphqlGameId", "query": q2, "variables": rest_vars,
            "gameIdVar": "gameId", "domainProp": domain_prop,
            "domainOptional": domain_prop not in required,
            **({"pageRoot": page_root} if page_root else {}),
        }

    def with_domain(desc):
        if name in domain_checked:
            desc["checkDomain"] = True
        return desc

    game = degame(calls)
    if game:
        return with_domain(game)

    if len(calls) != 1:
        return {"kind": "pending", "reason": f"{len(calls)} dispatch calls; needs a bespoke handler"}

    fn, call = calls[0]

    if fn in ("_call", "_api"):
        method = const_str(call.args[0]) if call.args else None
        tmpl = path_template(call.args[1], props) if len(call.args) > 1 else None
        if not method or tmpl is None:
            return {"kind": "pending", "reason": "REST path/method is not a plain template"}
        params = dict_spec(kwarg(call, "params"), props)
        data = dict_spec(kwarg(call, "data"), props)
        if params is None or data is None:
            return {"kind": "pending", "reason": "REST params/data are not plain prop mappings"}
        return with_domain({"kind": "rest", "method": method, "path": tmpl, "params": params, "data": data})

    if not call.args:
        return {"kind": "pending", "reason": "GraphQL call without a query argument"}
    qnode = call.args[0]

    if isinstance(qnode, ast.JoinedStr):
        mapping = inline_map.get(name)
        if not mapping:
            return {"kind": "pending", "reason": "inline GraphQL args mapping not found in sources"}
        prefix, suffix, seen = [], [], False
        for v in qnode.values:
            if isinstance(v, ast.Constant) and isinstance(v.value, str):
                (suffix if seen else prefix).append(v.value)
            elif isinstance(v, ast.FormattedValue) and isinstance(v.value, ast.Name) and v.value.id == "args":
                seen = True
            else:
                return {"kind": "pending", "reason": "unsupported inline GraphQL template"}
        if not seen:
            return {"kind": "pending", "reason": "inline GraphQL template without {args}"}
        args_spec = []
        for gql_name, prop in mapping.items():
            if prop not in props:
                return {"kind": "pending", "reason": f"inline arg {gql_name} maps to non-prop {prop}"}
            args_spec.append({"gql": gql_name, "prop": prop})
        return with_domain({"kind": "graphqlInline", "prefix": "".join(prefix), "suffix": "".join(suffix), "args": args_spec})

    query = fold_query(qnode, consts)
    if query is None:
        return {"kind": "pending", "reason": "GraphQL query constant not resolved from manifest"}
    variables = dict_spec(call.args[1], props) if len(call.args) >= 2 else {}
    if variables is None:
        return {"kind": "pending", "reason": "GraphQL variables are not plain prop mappings"}
    return with_domain({"kind": "graphql", "query": query, "variables": variables,
            **({"pageRoot": page_root} if page_root else {})})


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    here = Path(__file__).resolve().parent.parent
    ap.add_argument("--manifest", default=os.environ.get("TALYA_MANIFEST", ""))
    ap.add_argument("--sources-dir", default=os.environ.get("TALYA_SOURCES", ""))
    ap.add_argument("--out", default=str(here / "packages/facade/src/generated/tools.json"))
    ap.add_argument("--check", action="store_true", help="print counts only, do not write")
    args = ap.parse_args()

    manifest_path = Path(args.manifest) if args.manifest else here / "packages/facade/tests/fixtures/talya-manifest.json"
    if not manifest_path.exists():
        manifest_path = Path.home() / "vortex-nexus-mcp-unified" / "scripts" / "talya-manifest.json"
    tools = json.loads(manifest_path.read_text(encoding="utf-8"))

    sources_dir = Path(args.sources_dir) if args.sources_dir else Path("")
    if not (sources_dir / "_core.py").exists():
        sources_dir = Path.home() / "vortex-nexus-mcp-unified" / "servers" / "nexus-search" / "nexus_mcp"

    consts: dict[str, str] = {}
    if sources_dir.exists():
        fields = extract_mod_search_fields(sources_dir)
        if fields:
            consts["_MOD_SEARCH_FIELDS"] = fields
    for t in tools:
        for k, v in (t.get("queries") or {}).items():
            if k != "<literal>":
                consts.setdefault(k, v)
    src_calls, inline_map, src_page_roots, domain_checked = ({}, {}, {}, set())
    if sources_dir.exists():
        src_calls, inline_map, src_page_roots, domain_checked = extract_sources(sources_dir)

    out_tools, counts = [], {}
    for t in tools:
        desc = classify(t, consts, inline_map, src_calls, src_page_roots, domain_checked)
        counts[desc["kind"]] = counts.get(desc["kind"], 0) + 1
        out_tools.append({
            "name": t["name"],
            "description": t.get("description", ""),
            "annotations": t.get("annotations", {}),
            "inputSchema": t.get("inputSchema", {"type": "object", "properties": {}}),
            **desc,
        })
        print(f"{desc['kind']:16} {t['name']}" + (f"  -- {desc['reason']}" if desc["kind"] == "pending" else ""))

    print("\ncounts:", json.dumps(counts, sort_keys=True), "total:", len(out_tools))
    if not args.check:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(out_tools, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
        print("wrote", out_path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
