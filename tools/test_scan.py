# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
"""Pure-unit tests for scan.py's owner mapping (no lilv, no rpm needed)."""
import ast
import glob
import json
import os
import tempfile
import types
import unittest
from unittest import mock

import descriptors as desc
import scan as s

TOOLS = os.path.dirname(os.path.abspath(__file__))


def fake_run(stdout="", returncode=0):
    def _run(argv, capture_output=True, text=True, check=False, timeout=None):
        return types.SimpleNamespace(stdout=stdout, returncode=returncode)
    return _run


class OwningRpm(unittest.TestCase):
    def test_maps_bundle_path_to_package_name(self):
        run = fake_run(stdout="lsp-plugins-lv2\n", returncode=0)
        self.assertEqual(s.owning_rpm("/usr/lib64/lv2/lsp.lv2", run), "lsp-plugins-lv2")

    def test_unowned_path_is_none(self):
        # `rpm -qf` on an unowned file exits nonzero with a "not owned" message on stdout.
        run = fake_run(stdout="file /x is not owned by any package\n", returncode=1)
        self.assertIsNone(s.owning_rpm("/x", run))

    def test_rpm_missing_or_error_is_none_not_a_crash(self):
        def boom(*_a, **_k):
            raise FileNotFoundError("rpm")
        self.assertIsNone(s.owning_rpm("/usr/lib64/lv2/x.lv2", boom))

    def test_strips_whitespace(self):
        run = fake_run(stdout="  calf  \n", returncode=0)
        self.assertEqual(s.owning_rpm("/usr/lib64/lv2/calf.lv2", run), "calf")


class BundlePath(unittest.TestCase):
    """A lilv bundle URI is a file: URI; its path is the percent-decoded one, as serd reads it."""

    class P:
        def __init__(self, uri):
            self.uri = uri

        def get_bundle_uri(self):
            return self.uri

    def test_decodes_the_escapes_of_a_directory_with_a_space(self):
        self.assertEqual(s.bundle_path(self.P("file:///home/zyn/My%20Plugins/Surge%20XT.lv2/")), "/home/zyn/My Plugins/Surge XT.lv2")

    def test_a_plain_bundle_is_unchanged(self):
        self.assertEqual(s.bundle_path(self.P("file:///usr/lib64/lv2/x.lv2/")), "/usr/lib64/lv2/x.lv2")

    def test_no_uri_is_none(self):
        self.assertIsNone(s.bundle_path(self.P(None)))


class DeclaredComment(unittest.TestCase):
    """`rdfs:comment` is a declared fact, read from the bundle or absent — never invented."""

    class FakeWorld:
        def new_uri(self, uri):
            return uri

    class FakePlugin:
        def __init__(self, values):
            self.values = values

        def get_value(self, uri):
            return self.values.get(uri)

    def read(self, values):
        return s.declared_comment(self.FakePlugin(values), self.FakeWorld())

    def test_reads_the_declared_comment(self):
        uri = s.RDFS + "comment"
        self.assertEqual(self.read({uri: ["a soft slew saturator"]}), "a soft slew saturator")

    def test_absent_stays_absent(self):
        self.assertIsNone(self.read({}))
        self.assertIsNone(self.read({s.RDFS + "comment": []}))

    def test_an_empty_comment_is_not_a_description(self):
        self.assertIsNone(self.read({s.RDFS + "comment": ["   "]}))

    def test_collapses_the_whitespace_a_ttl_wraps_with(self):
        uri = s.RDFS + "comment"
        self.assertEqual(self.read({uri: ["two\n   lines"]}), "two lines")

    def test_takes_one_value_and_never_concatenates_alternatives(self):
        uri = s.RDFS + "comment"
        self.assertEqual(self.read({uri: ["first", "second"]}), "first")


class Annotate(unittest.TestCase):
    """The annotate pass refreshes what a plugin DECLARES and touches no measurement."""

    class FakeScanner:
        def __init__(self, fresh):
            self.fresh = fresh
            self.w = types.SimpleNamespace(
                new_uri=lambda uri: uri,
                get_all_plugins=lambda: types.SimpleNamespace(
                    get_by_uri=lambda uri: uri if uri in fresh else None),
            )

        def describe(self, plugin):
            return self.fresh[plugin]

    def test_refreshes_declared_fields_and_leaves_measurements_alone(self):
        catalog = [{"uri": "urn:a", "name": "Old", "lv2Class": "Plugin",
                    "latency": {"measuredMs": 5}, "owningRpm": "some-rpm"}]
        scanner = self.FakeScanner({"urn:a": {"uri": "urn:a", "name": "New",
                                              "lv2Class": "Reverb Plugin",
                                              "lv2Comment": "a hall"}})
        changed, absent = s.annotate(catalog, scanner)
        self.assertEqual((changed, absent), (3, 0))
        self.assertEqual(catalog[0]["name"], "New")
        self.assertEqual(catalog[0]["lv2Class"], "Reverb Plugin")
        self.assertEqual(catalog[0]["lv2Comment"], "a hall")
        # the measurement half is benchmark.py's, and this pass never writes there
        self.assertEqual(catalog[0]["latency"], {"measuredMs": 5})
        self.assertEqual(catalog[0]["owningRpm"], "some-rpm")

    def test_a_uri_not_installed_here_is_left_exactly_as_it_is(self):
        catalog = [{"uri": "urn:gone", "name": "Kept", "lv2Comment": "kept"}]
        changed, absent = s.annotate(catalog, self.FakeScanner({}))
        self.assertEqual((changed, absent), (0, 1))
        self.assertEqual(catalog[0], {"uri": "urn:gone", "name": "Kept", "lv2Comment": "kept"})

    def test_a_field_the_bundle_no_longer_declares_is_removed_not_kept_stale(self):
        catalog = [{"uri": "urn:a", "name": "A", "lv2Comment": "stale"}]
        scanner = self.FakeScanner({"urn:a": {"uri": "urn:a", "name": "A", "lv2Class": None}})
        changed, absent = s.annotate(catalog, scanner)
        self.assertEqual((changed, absent), (1, 0))
        self.assertNotIn("lv2Comment", catalog[0])

    def test_never_adds_or_drops_an_entry(self):
        catalog = [{"uri": "urn:a", "name": "A"}, {"uri": "urn:b", "name": "B"}]
        s.annotate(catalog, self.FakeScanner({"urn:a": {"uri": "urn:a", "name": "A"}}))
        self.assertEqual([e["uri"] for e in catalog], ["urn:a", "urn:b"])


class MeaningsFromTheContract(unittest.TestCase):
    """The meanings a designation names are words of omx-contract's closed list (the schema's `$defs.meaning`)."""

    GOLDEN = {
        s.PARAM + "gain": "gain", s.PARAM + "threshold": "threshold", s.PARAM + "ratio": "ratio", s.PARAM + "attack": "attack",
        s.PARAM + "release": "release", s.PARAM + "hold": "hold", s.PARAM + "decay": "decay", s.PARAM + "frequency": "frequency",
        s.PARAM + "cutoffFrequency": "cutoffFrequency", s.PARAM + "resonance": "resonance", s.PARAM + "bypass": "bypass",
        s.PARAM + "wetDryRatio": "wetDryRatio", s.PARAM + "delay": "delay", s.LV2 + "enabled": "enabled",
    }

    def setUp(self):
        s._DESIGNATED_MEANINGS = None
        self.addCleanup(setattr, s, "_DESIGNATED_MEANINGS", None)

    def schema_without(self, root, word):
        path = os.path.join(root, "omx-contract.schema.json")
        listed = [m for m in desc.meaning_words() if m != word]
        with open(path, "w") as f:
            json.dump({"$defs": {"meaning": {"enum": listed}}}, f)
        return {desc.DESCRIPTOR_SCHEMA_ENV: path}

    def test_the_designations_name_the_golden_meanings(self):
        self.assertEqual(s.designated_meanings(), self.GOLDEN)
        self.assertTrue(set(self.GOLDEN.values()) <= set(desc.meaning_words()))

    def test_a_meaning_the_contract_lacks_is_refused_by_name(self):
        with tempfile.TemporaryDirectory() as root:
            env = self.schema_without(root, "wetDryRatio")
            with self.assertRaises(desc.DescriptorRefused) as raised:
                s.designated_meanings(env)
            self.assertIn("wetDryRatio", raised.exception.problem)

    def test_no_schema_is_a_refusal_not_a_table(self):
        with tempfile.TemporaryDirectory() as root:
            with self.assertRaises(desc.DescriptorRefused):
                desc.meaning_words({desc.DESCRIPTOR_SCHEMA_ENV: os.path.join(root, "absent.json")})


class DesignationWithNoWord(unittest.TestCase):
    """A designation the contract has no meaning word for (lv2:freeWheeling, port-groups#center) is `unknown`, never
    absent: the schema requires a meaning, and one absent refused the whole plugin (Pianoteq 9, plugin-qualify#284)."""

    class FakePort:
        def __init__(self, designations):
            self.designations = designations

        def get_value(self, _uri):
            return self.designations

    def meaning(self, *designations):
        scanner = types.SimpleNamespace(u={s.LV2 + "designation": "designation"})
        return s.Scanner.designation_meaning(scanner, self.FakePort(list(designations)))

    def test_a_designation_with_no_word_is_unknown(self):
        self.assertEqual(self.meaning(s.LV2 + "freeWheeling"), "unknown")

    def test_a_named_designation_keeps_its_word(self):
        self.assertEqual(self.meaning(s.LV2 + "freeWheeling", s.LV2 + "enabled"), "enabled")

    def test_no_designation_is_unknown(self):
        self.assertEqual(self.meaning(), "unknown")


class AudioRole(unittest.TestCase):
    """An optional audio input (lv2:connectionOptional) is `aux`, out of the row's `mainAudioInputs` (openmixer#1733)."""

    class FakePort:
        def __init__(self, *props, inp=True):
            self.props, self.inp = set(props), inp

    def role(self, port):
        scanner = types.SimpleNamespace(
            has=lambda p, uri: uri in p.props,
            is_a=lambda p, uri: (uri == s.LV2 + "InputPort") == p.inp,
        )
        return s.Scanner.audio_role(scanner, port)

    def test_an_optional_input_is_aux(self):
        self.assertEqual(self.role(self.FakePort(s.LV2 + "connectionOptional")), "aux")

    def test_a_required_input_is_main(self):
        self.assertEqual(self.role(self.FakePort()), "main")

    def test_a_sidechain_stays_sidechain_when_optional(self):
        self.assertEqual(self.role(self.FakePort(s.LV2 + "isSideChain", s.LV2 + "connectionOptional")), "sidechain")

    def test_an_optional_output_is_main(self):
        self.assertEqual(self.role(self.FakePort(s.LV2 + "connectionOptional", inp=False)), "main")


class ExitStatus(unittest.TestCase):
    """One refused plugin never hides the others: the run exits 0 while anything was described (plugin-qualify#284)."""

    def test_refusals_beside_written_descriptors_exit_0(self):
        self.assertEqual(s.exit_status(written=744, refused=1), 0)

    def test_nothing_written_and_something_refused_exits_2(self):
        self.assertEqual(s.exit_status(written=0, refused=1), 2)

    def test_a_clean_run_exits_0(self):
        self.assertEqual(s.exit_status(written=3, refused=0), 0)


class UnitsFromTheSheet(unittest.TestCase):
    """A port's unit is spelled by plugin-db's lv2 domain (its LV2_UNIT_IDS), the owner of the words; no table of units is kept here."""

    class FakePort:
        def __init__(self, unit):
            self.unit = unit

        def get_value(self, _uri):
            return [self.unit] if self.unit is not None else []

    class FakeWorld:
        def __init__(self, symbols):
            self.symbols = symbols

        def find_nodes(self, subject, _pred, _obj):
            return [self.symbols[subject]] if subject in self.symbols else []

    def scanner(self, symbols=None):
        return types.SimpleNamespace(u={s.UNITS + "unit": s.UNITS + "unit", s.UNITS + "symbol": s.UNITS + "symbol"},
                                     w=self.FakeWorld(symbols or {}))

    def test_the_catalog_spells_a_unit_as_the_sheet_does(self):
        words = desc.unit_words()
        self.assertEqual(words[s.UNITS + "cent"], "cents")
        for uri, word in words.items():
            self.assertEqual(s.Scanner.unit_symbol(self.scanner(), self.FakePort(uri)), word)
            self.assertEqual(s.Scanner.descriptor_unit(self.scanner(), self.FakePort(uri)), word)

    def test_a_unit_the_sheet_has_no_word_for_falls_to_the_plugins_symbol(self):
        uri = "urn:example#furlong"
        self.assertNotIn(uri, desc.unit_words())
        self.assertEqual(s.Scanner.unit_symbol(self.scanner({uri: "fur"}), self.FakePort(uri)), "fur")
        self.assertEqual(s.Scanner.descriptor_unit(self.scanner({uri: "fur"}), self.FakePort(uri)), "unknown")
        self.assertIsNone(s.Scanner.unit_symbol(self.scanner(), self.FakePort(None)))

    @staticmethod
    def lv2_domain(units=(("cent", "cents"),), openmixer=(("dbfs", "dBFS"), ("hz", "Hz")), drop_term=None):
        """A plugin-db `lv2` domain with the given unit words (term key -> PARAM_UNITS word), as the document lays it out."""
        term = lambda key, kind: {"const": key, "title": key, "x-term": {"uri": s.UNITS + key, "kind": kind}}
        refs = "https://openmixer.org/contract/lv2#/components/schemas/LV2_UNITS_TERMS"
        schemas = {
            "LV2_UNITS_TERMS": {"x-kind": "terms", "oneOf": [term("Unit", "class")] + [term(k, "unit") for k, _ in units if k != drop_term]},
            "LV2_UNIT_IDS": {"x-kind": "words", "oneOf": [{"const": w, "title": k, "x-from": [{"$ref": refs, "x-term": k}]} for k, w in units]},
            "LV2_OPENMIXER_UNIT_IDS": {"x-kind": "words", "oneOf": [{"const": w, "title": t} for t, w in openmixer]},
        }
        return {"info": {"x-owner": "plugin-db"}, "components": {"schemas": schemas}}

    def env_with(self, root, doc):
        os.makedirs(os.path.join(root, "lv2"))
        with open(os.path.join(root, "lv2", "lv2.json"), "w") as f:
            json.dump(doc, f)
        return {"OMX_CONTRACT_PATH": root}

    def test_the_words_are_read_from_plugin_dbs_lv2_domain(self):
        with tempfile.TemporaryDirectory() as root:
            env = {"OMX_CONTRACT_PATH": root}
            with mock.patch.object(desc, "INSTALLED_CONTRACT_DIR", os.path.join(root, "installed")), self.assertRaises(desc.DescriptorRefused):
                desc.unit_words(env)
            env = self.env_with(root, self.lv2_domain())
            words = desc.unit_words(env)
            self.assertEqual(words[s.UNITS + "cent"], "cents")
            self.assertEqual(desc.unit_word(s.OPENMIXER_UNITS + "dBFS", words), "dBFS")
            self.assertIsNone(desc.unit_word(s.UNITS + "coef", words))

    def test_an_openmixer_spelling_is_read_by_its_lower_cased_name_as_the_domain_says(self):
        """plugin-db's LV2_OPENMIXER_UNIT_IDS (F1, Q7): its title is the <name> in lower case, and "a reader lower-cases the
        name after urn:openmixer:unit# and reads the word of that title". So #Hz and #hz both read Hz, and #dbfs reads dBFS; a
        name no title holds is refused."""
        with tempfile.TemporaryDirectory() as root:
            words = desc.unit_words(self.env_with(root, self.lv2_domain()))
            for spelled in ("Hz", "hz", "HZ"):
                self.assertEqual(desc.unit_word(s.OPENMIXER_UNITS + spelled, words), "Hz", spelled)
            for spelled in ("dBFS", "dbfs"):
                self.assertEqual(desc.unit_word(s.OPENMIXER_UNITS + spelled, words), "dBFS", spelled)
            self.assertIsNone(desc.unit_word(s.OPENMIXER_UNITS + "furlong", words))

    def test_a_unit_whose_term_the_domain_lacks_refuses_by_name(self):
        with tempfile.TemporaryDirectory() as root:
            env = self.env_with(root, self.lv2_domain(drop_term="cent"))
            with self.assertRaises(desc.DescriptorRefused) as raised:
                desc.unit_words(env)
            self.assertIn("cent", raised.exception.problem)

    def test_omx_contracts_old_sheet_is_not_read(self):
        """Putting the old read back (the LV2 units sheet beside omx-contract's schema, planted under data/formats) finds nothing."""
        with tempfile.TemporaryDirectory() as root:
            sheet = os.path.join(root, "data", "formats", "lv2", "units.json")
            os.makedirs(os.path.dirname(sheet))
            with open(sheet, "w") as f:
                json.dump({"LV2_UNITS_TERMS": {"terms": {"cent": {"uri": s.UNITS + "cent", "kind": "unit", "word": "cents"}}}}, f)
            schema = os.path.join(root, "schema", "omx-contract.schema.json")
            os.makedirs(os.path.dirname(schema))
            open(schema, "w").close()
            with mock.patch.object(desc, "INSTALLED_CONTRACT_DIR", os.path.join(root, "installed")), self.assertRaises(desc.DescriptorRefused):
                desc.unit_words({desc.DESCRIPTOR_SCHEMA_ENV: schema, "OMX_CONTRACT_PATH": root})
            self.assertFalse(hasattr(desc, "UNITS_SHEET"))

    def test_no_table_of_units_comes_back(self):
        """No module of tools/ maps LV2 unit URIs itself: the sheet is the one table, and a copy here is refused."""
        found = []
        for path in sorted(glob.glob(os.path.join(TOOLS, "*.py"))):
            if os.path.basename(path).startswith("test_"):
                continue
            with open(path, encoding="utf-8") as f:
                tree = ast.parse(f.read(), path)
            for node in ast.walk(tree):
                if not isinstance(node, ast.Dict):
                    continue
                for key in node.keys:
                    unit_key = (isinstance(key, ast.BinOp) and isinstance(key.left, ast.Name) and key.left.id == "UNITS") \
                        or (isinstance(key, ast.Constant) and isinstance(key.value, str) and key.value.startswith(s.UNITS))
                    if unit_key:
                        found.append(f"{os.path.basename(path)}:{node.lineno}")
                        break
        self.assertEqual(found, [], "a table of LV2 units; read plugin-db's lv2 domain (desc.unit_words) instead")


if __name__ == "__main__":
    unittest.main()
