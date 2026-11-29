#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
"""
The scanned descriptors both scanners write (owner spec 6.6 and 6.9): one file per plugin, in
omx-contract's descriptor words, named by the plugin's id, its version and the SHA-256 of its
binary, in `descriptor_dir`.

This module is the one writer: it resolves the directory, names the file, holds the document to
the one descriptor schema (omx-contract's) and writes it whole. `scan.py` maps an LV2 plugin into a
descriptor through lilv and writes it here; for CLAP, the sync lists the plugins of a file with
`clap-qualify --json` and each plugin's descriptor is plugin-hostd's describe of it
(`plugin-hostd-probe describe clap:<path>#<id>`, the one describe), which `descriptors.py described`
holds to the schema and writes: describe reads what the plugin declares of its parameters (a symbol,
a unit, a meaning), which the CLAP scan cannot see. `descriptors.py clap` maps a clap-qualify scan
document by itself, with none of those. A descriptor the schema refuses is never written:
it is refused with omx-contract's code, `contract.file.invalid`, and the scan goes on.

A scan writes only what the plugin states. What it does not state is `unknown` (a unit, a scale,
a meaning), or absent; a fact of the format that has no descriptor word is carried verbatim in
`extensions.<format>` under the field the format names it by.

Usage:
  clap-qualify --json <path.clap>... | descriptors.py clap [--descriptor-dir DIR | --system] [-]
  descriptors.py clap [--descriptor-dir DIR | --system] scan.json
  plugin-hostd-probe describe clap:<path>#<id> | descriptors.py described --sha256 HEX [--descriptor-dir DIR | --system] [-]
"""
import argparse
import hashlib
import json
import os
import re
import sys

from _declarations import (
    DESCRIPTOR_CODE_BINARY_UNHASHED,
    DESCRIPTOR_CODE_DIR_UNWRITABLE,
    DESCRIPTOR_CODE_DUPLICATE_SYMBOL,
    DESCRIPTOR_CODE_SCHEMA,
    DESCRIPTOR_CODE_SCHEMA_MISSING,
    DESCRIPTOR_DIR_STATE_SUBDIR,
    DESCRIPTOR_DIR_SYSTEM,
    DESCRIPTOR_HASH_PREFIX,
    DESCRIPTOR_SCHEMA_ENV,
    DESCRIPTOR_SCHEMA_INSTALLED,
)

SCHEMA_URL = "https://openmixer.org/schema/omx-contract/v3/omx-contract.schema.json"
TOOLS = os.path.dirname(os.path.abspath(__file__))
PKG = os.path.dirname(TOOLS)

# the plugin features the descriptor has words for: CLAP's own names, LV2 classes mapped onto them
FEATURE_WORDS = ("audio-effect", "instrument", "note-effect", "analyzer")


class DescriptorRefused(Exception):
    """A descriptor that is not written, with the code it is refused by (and, for a code `schema/codes.json`
    declares, the args its sentence names)."""

    def __init__(self, code, problem, args=None):
        super().__init__(f"{code}: {problem}")
        self.code = code
        self.problem = problem
        self.code_args = dict(args or {})


# ---- the codes' sentences -----------------------------------------------------------------------

CODES_FILE = os.path.join(PKG, "schema", "codes.json")


def code_sentence(code, args, path=CODES_FILE):
    """The English source sentence of `code` (schema/codes.json) with `args` filled in. A code the file does not
    declare, or no file, reads as the code and its args, so a refusal is never lost for want of its words."""
    try:
        with open(path, encoding="utf-8") as f:
            entries = {e["code"]: e for e in json.load(f)["codes"].values()}
        return entries[code]["text"]["en"].format(**args)
    except (OSError, ValueError, KeyError, IndexError):
        return f"{code} " + " ".join(f"{k}={v}" for k, v in sorted(args.items()))


def refused(code, **args):
    """A refusal by `code`, its args and its sentence."""
    return DescriptorRefused(code, code_sentence(code, args), args)


def refused_as(code, text_code, **args):
    """A refusal by another owner's `code` (contract.file.invalid and the rest), its problem said by this package's
    `text_code` with `args`: the refusal keeps its owner's code, the sentence is a code of schema/codes.json."""
    e = DescriptorRefused(code, code_sentence(text_code, args), args)
    e.text_code = text_code
    return e


def duplicate_symbol(symbols):
    """The first (sorted) symbol `symbols` holds twice, else None: two ports with one symbol cannot be addressed
    by it (EQ10Q's eq1qs..eq10qs name both output meters out_2_vu_ctl, plugin-qualify#27)."""
    seen, twice = set(), set()
    for s in symbols:
        (twice if s in seen else seen).add(s)
    return min(twice) if twice else None


# ---- the directory and the name -----------------------------------------------------------------

def descriptor_dir(named=None, system=False, env=None, home=None):
    """`descriptor_dir`: the directory named, else a system service's, else the user's state directory."""
    if named:
        return named
    if system:
        return DESCRIPTOR_DIR_SYSTEM
    env = os.environ if env is None else env
    state = env.get("XDG_STATE_HOME") or os.path.join(home or os.path.expanduser("~"), ".local", "state")
    return os.path.join(state, *DESCRIPTOR_DIR_STATE_SUBDIR.split("/"))


def _safe(text):
    """each byte of the UTF-8 text outside [A-Za-z0-9._-] as one '_', plugin-hostd-protocol's descriptor name rule"""
    return "".join(chr(b) if chr(b) in _SAFE else "_" for b in text.encode("utf-8"))


_SAFE = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-")


def descriptor_file_name(plugin_id, version, sha256):
    """`<id>@<version>-<sha256 first 12>.json`, the base-name rule of the qualification record."""
    if not isinstance(sha256, str) or not re.fullmatch(r"[0-9a-f]{64}", sha256):
        raise refused_as(DESCRIPTOR_CODE_BINARY_UNHASHED, "qualify.descriptor.no-binary-hash", plugin=plugin_id)
    return f"{_safe(plugin_id)}@{_safe(version or 'unversioned')}-{sha256[:DESCRIPTOR_HASH_PREFIX]}.json"


def file_sha256(path):
    """The SHA-256 of a file's bytes, as plugin-hostd's pin.h computes it."""
    h = hashlib.sha256()
    try:
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
    except OSError as e:
        raise refused_as(DESCRIPTOR_CODE_BINARY_UNHASHED, "qualify.descriptor.binary-unreadable", path=path, error=e.strerror) from e
    return h.hexdigest()


# ---- the schema ---------------------------------------------------------------------------------

def schema_candidates(env=None):
    """Where the one schema is looked for, in order: the setting, this package's omx-contract, the installed one."""
    env = os.environ if env is None else env
    named = env.get(DESCRIPTOR_SCHEMA_ENV)
    if named:
        return [named]
    rel = os.path.join("schema", "omx-contract.schema.json")
    return [
        os.path.join(PKG, "node_modules", "@openmixer", "omx-contract", rel),  # a checkout
        os.path.join(os.path.dirname(PKG), "omx-contract", rel),  # installed beside this package
        DESCRIPTOR_SCHEMA_INSTALLED,
    ]


CLAP_KIND_VECTORS_ENV = "OMX_CONTRACT_KIND_VECTORS"


def clap_kind_vectors_candidates(env=None):
    """Where omx-contract's vectors of the CLAP kind rule are looked for, in order: the setting, this package's
    omx-contract, the installed one (omx-contract-data's data directory)."""
    env = os.environ if env is None else env
    named = env.get(CLAP_KIND_VECTORS_ENV)
    if named:
        return [named]
    rel = os.path.join("share", "omx-contract", "clap-kind-vectors.json")
    return [
        os.path.join(PKG, "node_modules", "@openmixer", "omx-contract", rel),  # a checkout
        os.path.join(os.path.dirname(DESCRIPTOR_SCHEMA_INSTALLED), "clap-kind-vectors.json"),
    ]


LV2_DOMAIN = os.path.join("lv2", "lv2.json")
OPENMIXER_UNIT_PREFIX = "urn:openmixer:unit#"
INSTALLED_CONTRACT_DIR = "/usr/share/omx-contract/contract.d"


def contract_dir_candidates(env=None):
    """Where plugin-db's `lv2` domain is looked for, in order: the directories of OMX_CONTRACT_PATH (a ':' list, the test
    entry), then the installed contract directory."""
    env = os.environ if env is None else env
    return [d for d in env.get("OMX_CONTRACT_PATH", "").split(":") if d] + [INSTALLED_CONTRACT_DIR]


def unit_words(env=None):
    """plugin-db's `lv2` domain as LV2 unit URI -> the word of omx-contract's PARAM_UNITS it is: each word of LV2_UNIT_IDS
    names its unit term of LV2_UNITS_TERMS (its `x-from`), whose uri is the unit as an LV2 file writes it; the urn:openmixer:unit#
    spellings are LV2_OPENMIXER_UNIT_IDS' (by their lower-cased name, see `unit_word`). A unit the domain gives no word has none
    here. The domain is the owner: there is no table of units in this package."""
    paths = [os.path.join(d, LV2_DOMAIN) for d in contract_dir_candidates(env)]
    found = [p for p in paths if os.path.isfile(p)]
    if not found:
        raise refused_as(DESCRIPTOR_CODE_SCHEMA_MISSING, "qualify.descriptor.no-units-sheet", places=", ".join(paths))
    try:
        with open(found[0], encoding="utf-8") as f:
            schemas = json.load(f)["components"]["schemas"]
        terms = {w["const"]: w["x-term"] for w in schemas["LV2_UNITS_TERMS"]["oneOf"]}
        out = {}
        for w in schemas["LV2_UNIT_IDS"]["oneOf"]:
            for ref in w.get("x-from", []):
                if ref["x-term"] not in terms:
                    raise KeyError(f"LV2_UNIT_IDS {w['const']} names the term {ref['x-term']}, which LV2_UNITS_TERMS lacks")
                out[terms[ref["x-term"]]["uri"]] = w["const"]
        for w in schemas["LV2_OPENMIXER_UNIT_IDS"]["oneOf"]:
            out[OPENMIXER_UNIT_PREFIX + w["title"]] = w["const"]
    except (OSError, ValueError, KeyError, TypeError) as e:
        raise refused_as(DESCRIPTOR_CODE_SCHEMA, "qualify.descriptor.schema-refused", where=found[0], message=str(e)) from e
    return out


def unit_word(uri, words):
    """The word of `uri` in `words` (unit_words): exact, else a urn:openmixer:unit# spelling by its lower-cased name; None for none."""
    if uri in words:
        return words[uri]
    if uri.startswith(OPENMIXER_UNIT_PREFIX):
        return words.get(OPENMIXER_UNIT_PREFIX + uri[len(OPENMIXER_UNIT_PREFIX):].lower())
    return None


def meaning_words(env=None):
    """omx-contract's closed list of control meanings (the schema's `$defs.meaning`), in its order. The schema is the
    owner: a meaning this package names is held to this list, and there is no list of meanings in this package."""
    found = [p for p in schema_candidates(env) if os.path.isfile(p)]
    if not found:
        raise refused_as(DESCRIPTOR_CODE_SCHEMA_MISSING, "qualify.descriptor.no-schema", places=", ".join(schema_candidates(env)))
    try:
        with open(found[0], encoding="utf-8") as f:
            return tuple(json.load(f)["$defs"]["meaning"]["enum"])
    except (OSError, ValueError, KeyError) as e:
        raise refused_as(DESCRIPTOR_CODE_SCHEMA, "qualify.descriptor.schema-refused", where="$defs/meaning",
                         message=f"{found[0]} has no list of meanings ({type(e).__name__})") from e


class SchemaValidator:
    """omx-contract's schema, compiled once; `check` refuses a document it does not hold."""

    def __init__(self, path=None, env=None):
        found = [path] if path else [p for p in schema_candidates(env) if os.path.isfile(p)]
        if not found or not os.path.isfile(found[0]):
            raise refused_as(DESCRIPTOR_CODE_SCHEMA_MISSING, "qualify.descriptor.no-schema",
                             places=", ".join(schema_candidates(env)))
        self.path = found[0]
        try:
            import jsonschema
        except ImportError as e:
            raise refused_as(DESCRIPTOR_CODE_SCHEMA_MISSING, "qualify.descriptor.no-jsonschema") from e
        with open(self.path, encoding="utf-8") as f:
            schema = json.load(f)
        cls = jsonschema.validators.validator_for(schema)
        self._validator = cls(schema)
        self.version = schema.get("x-omx-schema-version")

    def check(self, doc):
        if not isinstance(doc, dict) or doc.get("origin") != "scanned":
            raise refused_as(DESCRIPTOR_CODE_SCHEMA, "qualify.descriptor.origin-scanned")
        errors = sorted(self._validator.iter_errors(doc), key=lambda e: list(e.absolute_path))
        if errors:
            e = errors[0]
            where = "/".join(str(p) for p in e.absolute_path) or "(the file)"
            raise refused_as(DESCRIPTOR_CODE_SCHEMA, "qualify.descriptor.schema-refused", where=where, message=e.message)


DESCRIPTOR_DIR_MODE = 0o755
DESCRIPTOR_FILE_MODE = 0o644


def write_descriptor(directory, doc, sha256, validator):
    """Hold `doc` to the schema and write it whole into `directory`; the path written, or DescriptorRefused."""
    validator.check(doc)
    name = descriptor_file_name(doc["plugin"]["id"], doc["plugin"].get("version"), sha256)
    try:
        # the console reads this directory as another user (#221): published world-readable whatever the umask
        os.makedirs(directory, mode=DESCRIPTOR_DIR_MODE, exist_ok=True)
        os.chmod(directory, DESCRIPTOR_DIR_MODE)
        path = os.path.join(directory, name)
        pending = path + ".new"
        with open(pending, "w", encoding="utf-8") as f:
            f.write(json.dumps(doc, indent=2, ensure_ascii=False) + "\n")
        os.chmod(pending, DESCRIPTOR_FILE_MODE)
        os.replace(pending, path)
    except OSError as e:
        raise refused_as(DESCRIPTOR_CODE_DIR_UNWRITABLE, "qualify.descriptor.dir-unwritable", directory=directory, error=e.strerror) from e
    return path


def write_all(directory, described, validator, err=sys.stderr):
    """Write each `(doc, sha256)`; a refusal is reported by its code and the others go on. (written, refused)."""
    written, refused = [], []
    for doc, sha256 in described:
        try:
            written.append(write_descriptor(directory, doc, sha256, validator))
        except DescriptorRefused as e:
            pid = (doc.get("plugin") or {}).get("id", "?") if isinstance(doc, dict) else "?"
            refused.append((pid, e.code, e.problem))
            err.write(f"descriptor refused: {pid}: {e.code}: {e.problem}\n")
    return written, refused


# ---- shared words -------------------------------------------------------------------------------

def head(fmt, plugin):
    """The fields every scanned descriptor opens with."""
    return {
        "$schema": SCHEMA_URL,
        "origin": "scanned",
        "plugin": {"format": fmt, **plugin},
    }


def link_segment(text):
    """A path segment or a selector key a link can hold; a character it cannot is written `_`."""
    return re.sub(r"[^A-Za-z0-9_+.-]", "_", text) or "_"


def link_key(text):
    """A link's selector key, `[<key>]`; a character it cannot hold is written `_`."""
    return re.sub(r"[^A-Za-z0-9_.-]", "_", text) or "_"


def link_symbol(text):
    """A link's symbol: an identifier, `_` for a character it cannot hold."""
    s = re.sub(r"[^A-Za-z0-9_]", "_", text)
    return s if re.match(r"[A-Za-z_]", s) else "_" + s


def one_line(text):
    text = " ".join((text or "").split())
    return text or None


def choice_ids(labels):
    """A choice's ids, from its labels: their letters and digits, `v<n>` where that is empty or taken."""
    ids, seen = [], set()
    for n, label in enumerate(labels):
        word = re.sub(r"[^A-Za-z0-9]", "", label)
        word = word[:1].lower() + word[1:]
        if not word or word in seen:
            word = f"v{n}"
        while word in seen:
            word += "x"
        seen.add(word)
        ids.append(word)
    return ids


def _number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and v == v and abs(v) != float("inf")


# ---- CLAP: clap-qualify's scan document ---------------------------------------------------------

CLAP_DIALECTS = {"clap": "clap", "midi": "midi", "midi_mpe": "midiMpe", "midi2": "midi2"}
CLAP_LAYOUTS = {"mono": "mono", "stereo": "stereo", "surround": "surround"}


def clap_control(p, entry):
    flags = set(p.get("flags", []))
    c = {"id": p["id"], "name": p["name"] or str(p["id"])}
    labels = p.get("labels") or []
    if "enum" in flags and labels:
        ids = choice_ids([lb["label"] for lb in labels])
        c["kind"] = "choice"
        c["ids"] = ids
        if all(lb["label"] for lb in labels):
            c["labels"] = [lb["label"] for lb in labels]
        c["values"] = [lb["value"] for lb in labels]
        for i, lb in enumerate(labels):
            if lb["value"] == p.get("default"):
                c["default"] = ids[i]
    elif "stepped" in flags and p["min"] == 0 and p["max"] == 1:
        # omx-contract's one rule for a scanned CLAP parameter's kind (docs/descriptors.md, held by its
        # clap-kind-vectors.json, as plugin-hostd's describe reads it): stepped, no enumeration, from 0 to 1 is a
        # toggle, on from 0.5. The scan carries no param-contract entry, so the step is the stepped flag's, 1.
        c["kind"] = "toggle"
        if _number(p.get("default")):
            c["default"] = p["default"] >= 0.5
    else:
        c["kind"] = "travel"
        travel = {
            "min": p["min"],
            "max": p["max"],
            "unit": "unknown",
            "scale": "stepped" if "stepped" in flags else "unknown",
        }
        if "stepped" in flags:
            travel["step"] = 1
        if _number(p.get("default")):
            travel["default"] = p["default"]
        c["travel"] = travel
    if p.get("module"):
        group = [g for g in p["module"].split("/") if g]
        if group:
            c["group"] = group
    c["meaning"] = "bypass" if "bypass" in flags else "unknown"
    for flag in ("hidden", "readonly", "automatable"):
        if flag in flags:
            c[flag] = True
    c["source"] = {"from": f"{entry}[{p['id']}]"}
    return c


def open_bound(p):
    """A parameter the plugin leaves unbounded: no travel holds it, so it is carried verbatim instead."""
    labels = p.get("labels") or []
    return not ("enum" in p.get("flags", []) and labels) and not (_number(p.get("min")) and _number(p.get("max")))


def clap_ports(p):
    ports = []
    for direction, key in (("in", "inputs"), ("out", "outputs")):
        for port in p["audio_ports"][key]:
            q = {"id": port["id"], "name": port["name"] or f"audio {direction} {port['id']}",
                 "kind": "audio", "direction": direction, "role": port["role"]}
            if port.get("channels", 0) >= 1:
                q["channels"] = port["channels"]
            layout = CLAP_LAYOUTS.get(port.get("port_type") or "")
            if layout:
                q["layout"] = layout
            ports.append(q)
    notes = p.get("note_port_info")
    for direction, key in (("in", "inputs"), ("out", "outputs")):
        for port in (notes or {}).get(key, []):
            q = {"id": port["id"], "name": port["name"] or f"notes {direction} {port['id']}",
                 "kind": "note", "direction": direction}
            dialects = [CLAP_DIALECTS[d] for d in port.get("dialects", []) if d in CLAP_DIALECTS]
            if dialects:
                q["dialects"] = dialects
            ports.append(q)
    return ports


def clap_descriptor(p, path):
    """One plugin of clap-qualify's scan document as a scanned descriptor."""
    entry = f"{link_segment(os.path.basename(path))}#clap_entry[{link_key(p['id'])}]"
    plugin = {"id": p["id"], "name": p["name"] or p["id"]}
    if p.get("vendor"):
        plugin["vendor"] = p["vendor"]
    if p.get("version"):
        plugin["version"] = p["version"]
    doc = one_line(p.get("description"))
    if doc:
        plugin["doc"] = doc
    stated = [f for f in p.get("features", []) if f in FEATURE_WORDS]
    plugin["features"] = list(dict.fromkeys(stated)) or ["audio-effect"]
    d = head("clap", plugin)
    params = p.get("params", [])
    d["controls"] = [clap_control(q, entry) for q in params if not open_bound(q)]
    d["ports"] = clap_ports(p)
    if "latency_extension" in p:
        d["latency"] = {"reports": bool(p["latency_extension"])}
    bag = {}
    if p.get("features"):
        bag["clap_plugin_descriptor.features"] = list(p["features"])
    if p.get("url"):
        bag["clap_plugin_descriptor.url"] = p["url"]
    if "latency" in p:
        bag["clap_plugin_latency.get"] = p["latency"]
    unbounded = [q for q in params if open_bound(q)]
    if unbounded:
        bag["clap_plugin_params.get_info"] = unbounded
    if p.get("remote_controls"):
        bag["clap_plugin_remote_controls.get"] = p["remote_controls"]
    if bag:
        d["extensions"] = {"clap": bag}
    d["source"] = {"from": entry}
    return d


def clap_described(scan, err=sys.stderr):
    """Every plugin of a clap-qualify scan document as `(doc, sha256)`; a file that held none is reported."""
    if not isinstance(scan, dict) or not isinstance(scan.get("files"), list):
        raise refused_as(DESCRIPTOR_CODE_SCHEMA, "qualify.descriptor.not-clap-scan")
    out = []
    for f in scan["files"]:
        if "plugins" not in f:
            err.write(f"not described: {f.get('path')}: {f.get('error')}\n")
            continue
        for p in f["plugins"]:
            if "error" in p:
                err.write(f"not described: {p.get('id')}: {p['error']}\n")
                continue
            out.append((clap_descriptor(p, f["path"]), f.get("sha256")))
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description="Write the scanned descriptors of a CLAP scan document, or one described plugin.")
    ap.add_argument("format", choices=["clap", "described"],
                    help="clap: a clap-qualify scan document; described: one plugin-hostd-probe describe document")
    ap.add_argument("scan", nargs="?", default="-", help="the document (default: stdin)")
    ap.add_argument("--sha256", help="described: the SHA-256 of the plugin's binary, which names the file")
    where = ap.add_mutually_exclusive_group()
    where.add_argument("--descriptor-dir", help="where the descriptors go (descriptor_dir)")
    where.add_argument("--system", action="store_true", help=f"a system service's directory, {DESCRIPTOR_DIR_SYSTEM}")
    # intermixed: `clap --descriptor-dir DIR -` puts the scan after an option, and parse_args on Python 3.11
    # and 3.12.3 (Debian bookworm, Ubuntu noble) fills the optional positional with its default first and
    # then refuses the `-` as unrecognized; later interpreters accept it. Intermixed parsing reads it on all.
    args = ap.parse_intermixed_args(argv)
    try:
        text = sys.stdin.read() if args.scan == "-" else open(args.scan, encoding="utf-8").read()
        scan = json.loads(text)
    except (OSError, ValueError) as e:
        sys.stderr.write(f"cannot read the scan document: {e}\n")
        return 2
    try:
        validator = SchemaValidator()
        described = [(scan, args.sha256)] if args.format == "described" else clap_described(scan)
    except DescriptorRefused as e:
        sys.stderr.write(f"{e.code}: {e.problem}\n")
        return 2
    directory = descriptor_dir(args.descriptor_dir, args.system)
    written, refused = write_all(directory, described, validator)
    for path in written:
        print(path)
    return 2 if refused else 0


if __name__ == "__main__":
    sys.exit(main())
