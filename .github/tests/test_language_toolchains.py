"""Guard multi-language toolchain pins, lint exclusions, and CI check commands."""

import json
import tomllib
import unittest
from pathlib import Path

import yaml

REPOSITORY_ROOT = Path(__file__).resolve().parents[2]
SECURITY_JOBS = yaml.safe_load(
    (REPOSITORY_ROOT / ".github/workflows/security-scan.yml").read_text()
)["jobs"]
UPSTREAM_SKILLS = {
    ".agents/skills/agent-browser",
    ".agents/skills/skill-creator",
}


class LanguageToolchainTests(unittest.TestCase):
    def test_rust_toolchain_pins_exact_version_and_components(self):
        toolchain = tomllib.loads((REPOSITORY_ROOT / "rust-toolchain.toml").read_text())[
            "toolchain"
        ]
        self.assertRegex(toolchain["channel"], r"^\d+\.\d+\.\d+$")
        self.assertTrue({"rustfmt", "clippy"}.issubset(toolchain["components"]))

    def test_native_workspace_denies_unsafe_lints_and_crates_inherit(self):
        root_cargo = tomllib.loads((REPOSITORY_ROOT / "native/Cargo.toml").read_text())
        self.assertIn("workspace", root_cargo)
        workspace_lints = root_cargo["workspace"]["lints"]
        self.assertEqual(workspace_lints["rust"]["unsafe_op_in_unsafe_fn"], "deny")
        self.assertEqual(workspace_lints["clippy"]["undocumented_unsafe_blocks"], "deny")

        cargo_files = sorted((REPOSITORY_ROOT / "native").rglob("Cargo.toml"))
        package_files = [
            path for path in cargo_files if "package" in tomllib.loads(path.read_text())
        ]
        self.assertGreaterEqual(len(package_files), 1)
        for path in package_files:
            with self.subTest(cargo_toml=path):
                manifest = tomllib.loads(path.read_text())
                self.assertEqual(manifest.get("lints", {}).get("workspace"), True)

    def test_biome_and_ruff_exclude_only_upstream_skills(self):
        biome = json.loads((REPOSITORY_ROOT / "biome.json").read_text())
        biome_excludes = {
            pattern.removeprefix("!!")
            for pattern in biome["files"]["includes"]
            if pattern.startswith("!!")
        }
        self.assertEqual(biome_excludes, UPSTREAM_SKILLS)

        pyproject = tomllib.loads((REPOSITORY_ROOT / "pyproject.toml").read_text())
        ruff_excludes = set(pyproject["tool"]["ruff"]["extend-exclude"])
        self.assertEqual(ruff_excludes, UPSTREAM_SKILLS)

    def test_package_check_scripts_are_read_only(self):
        package = json.loads((REPOSITORY_ROOT / "package.json").read_text())
        for name, script in package["scripts"].items():
            if name.startswith("check"):
                with self.subTest(script=name):
                    self.assertNotIn("--write", script)
                    self.assertNotIn("--fix", script)

    def test_ci_jobs_run_expected_read_only_checks(self):
        ts_script = "\n".join(
            step["run"] for step in SECURITY_JOBS["typescript"]["steps"] if "run" in step
        )
        for cmd in (
            "bun run lint:md",
            "bun run lint:docs",
            "biome ci",
            "tsc --noEmit",
            "bun test src",
        ):
            self.assertIn(cmd, ts_script)

        py_script = "\n".join(
            step["run"] for step in SECURITY_JOBS["python"]["steps"] if "run" in step
        )
        for cmd in ("ruff check", "ruff format --check", "unittest discover -s .github/tests"):
            self.assertIn(cmd, py_script)

        rust_job = SECURITY_JOBS["rust"]
        self.assertEqual(rust_job["defaults"]["run"]["working-directory"], "native")
        rust_script = "\n".join(step["run"] for step in rust_job["steps"] if "run" in step)
        for cmd in (
            "cargo fmt --all -- --check",
            "cargo clippy --workspace --all-targets --locked -- -D warnings",
            "cargo test --workspace --locked",
            "cargo deny check",
        ):
            self.assertIn(cmd, rust_script)


if __name__ == "__main__":
    unittest.main()
