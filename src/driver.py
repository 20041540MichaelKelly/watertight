"""Helper process for behaviour.mjs: lists a module's functions, or calls them and prints each answer."""
import ast, importlib.util, json, sys

OK = {"math", "re", "decimal", "fractions", "typing", "dataclasses", "collections", "itertools", "functools", "string", "enum", "statistics", "operator", "__future__", "textwrap", "bisect", "heapq", "unicodedata"}
BAD = {"open", "exec", "eval", "input", "print", "__import__", "compile", "globals", "setattr", "delattr"}

def tree(path):
    return ast.parse(open(path).read())

def impure(t):
    for n in ast.walk(t):
        if isinstance(n, ast.Import) and any(a.name.split(".")[0] not in OK for a in n.names): return "its module imports something outside the safe list"
        if isinstance(n, ast.ImportFrom) and (n.level or (n.module or "").split(".")[0] not in OK): return "its module imports something outside the safe list"
        if isinstance(n, ast.Name) and n.id in BAD: return "its module uses " + n.id
        if isinstance(n, ast.Attribute) and n.attr.startswith("__"): return "its module uses " + n.attr
    return None

if sys.argv[1] == "list":
    src = open(sys.argv[2]).read(); t = ast.parse(src); why = impure(t); out = []
    for f in t.body:
        if isinstance(f, ast.FunctionDef) and not f.decorator_list:
            a = f.args; simple = not (a.vararg or a.kwarg or a.kwonlyargs)
            out.append({"name": f.name, "exported": True, "body": ast.get_source_segment(src, f), "impure": why, "params": [{"name": p.arg, "type": ast.unparse(p.annotation) if p.annotation else "any"} for p in a.posonlyargs + a.args] if simple else [{"name": "*", "type": "unsupported"}]})
    print("\nWT>" + json.dumps(out))
else:
    root, path, calls = sys.argv[2], sys.argv[3], json.load(open(sys.argv[4]))
    if impure(tree(path)): sys.exit(3)
    sys.path.insert(0, root)
    spec = importlib.util.spec_from_file_location("wt_target", path); m = importlib.util.module_from_spec(spec); sys.modules["wt_target"] = m; spec.loader.exec_module(m)
    out = []
    for c in calls:
        try: out.append(json.dumps(getattr(m, c["name"])(*c["args"]), default=str))
        except Exception as e: out.append(json.dumps("raises " + type(e).__name__))
    print("\n" + "\n".join("WT>" + o for o in out))
