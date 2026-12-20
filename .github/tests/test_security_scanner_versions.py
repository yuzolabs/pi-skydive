"""Keep the CI security scanners on the releases pinned by the pre-commit hooks."""

import re
import shlex
import unittest
from pathlib import Path

import yaml

REPOSITORY_ROOT = Path(__file__).resolve().parents[2]
PRE_COMMIT_TEXT = (REPOSITORY_ROOT / ".pre-commit-config.yaml").read_text()
PRE_COMMIT = yaml.safe_load(PRE_COMMIT_TEXT)
SECURITY_JOBS = yaml.safe_load(
    (REPOSITORY_ROOT / ".github/workflows/security-scan.yml").read_text()
)["jobs"]
HOOKS = [hook for repo in PRE_COMMIT["repos"] for hook in repo["hooks"]]
ALLOWED_LOCAL_HOOKS = {
    "biome-check",
    "ruff-check",
    "ruff-format-check",
    "cargo-fmt-check",
    "tsc-typecheck",
    "ts-test",
    "python-guard-tests",
    "cargo-clippy",
    "cargo-test",
    "cargo-deny",
}
UPSTREAM_SKILLS_EXCLUDE = r"^\.agents/skills/(agent-browser|skill-creator)/"


def hook_release(repository_url):
    """Return the release recorded in the `# frozen:` comment of a hook repository."""
    pattern = (
        rf"- repo: {re.escape(repository_url)}\n"
        r"\s+rev: [0-9a-f]{40} # frozen: v(\d+\.\d+\.\d+)\n"
    )
    match = re.search(pattern, PRE_COMMIT_TEXT)
    if match is None:
        raise AssertionError(f"{repository_url} is not pinned with a frozen release comment")
    return match.group(1)


def find_step(job_name, action):
    """Return the single step of a security job that uses the given action."""
    steps = [
        step
        for step in SECURITY_JOBS[job_name]["steps"]
        if step.get("uses", "").startswith(f"{action}@")
    ]
    if len(steps) != 1:
        raise AssertionError(f"{job_name} must use {action} exactly once")
    return steps[0]


def find_hook(hook_id, alias=None):
    """Return the single pre-commit hook with the given id and alias."""
    hooks = [hook for hook in HOOKS if hook["id"] == hook_id and hook.get("alias") == alias]
    if len(hooks) != 1:
        raise AssertionError(f"expected exactly one {hook_id} hook with alias {alias!r}")
    return hooks[0]


def hook_stages(hook):
    """Return the stages a hook runs at, falling back to the default stages."""
    return hook.get("stages", PRE_COMMIT["default_stages"])


class SecurityScannerVersionTests(unittest.TestCase):
    def test_hook_revisions_are_commits_with_frozen_release_comments(self):
        remote_repos = [repo for repo in PRE_COMMIT["repos"] if repo["repo"] != "local"]
        local_repos = [repo for repo in PRE_COMMIT["repos"] if repo["repo"] == "local"]
        self.assertEqual(len(remote_repos), 4)
        self.assertEqual(len(local_repos), 1)
        revisions = [
            line.strip() for line in PRE_COMMIT_TEXT.splitlines() if line.strip().startswith("rev:")
        ]
        self.assertEqual(len(revisions), len(remote_repos))
        for revision in revisions:
            self.assertRegex(revision, r"^rev: [0-9a-f]{40} # frozen: v\d+\.\d+\.\d+$")

    def test_local_hooks_match_allowlist_and_upstream_excludes(self):
        local_repos = [repo for repo in PRE_COMMIT["repos"] if repo["repo"] == "local"]
        self.assertEqual(len(local_repos), 1)
        local_hooks = local_repos[0]["hooks"]
        self.assertEqual({hook["id"] for hook in local_hooks}, ALLOWED_LOCAL_HOOKS)
        for hook in local_hooks:
            self.assertEqual(hook["language"], "system")
            if hook["id"] in {"biome-check", "ruff-check", "ruff-format-check"}:
                self.assertEqual(hook.get("exclude"), UPSTREAM_SKILLS_EXCLUDE)

    def test_rust_job_pins_cargo_deny_with_checksum(self):
        step = find_step("rust", "taiki-e/install-action")
        self.assertRegex(step["with"]["tool"], r"^cargo-deny@\d+\.\d+\.\d+$")
        self.assertEqual(step["with"]["checksum"], "true")
        self.assertEqual(step["with"]["fallback"], "none")

    def test_semgrep_container_matches_pre_commit_release(self):
        image = SECURITY_JOBS["semgrep"]["container"]["image"]
        match = re.fullmatch(r"semgrep/semgrep:(\d+\.\d+\.\d+)@sha256:[0-9a-f]{64}", image)
        self.assertIsNotNone(match, "the Semgrep container must use a release tag and a digest")
        self.assertEqual(match.group(1), hook_release("https://github.com/semgrep/semgrep"))

    def test_semgrep_arguments_match_pre_commit_hook(self):
        commands = [step["run"] for step in SECURITY_JOBS["semgrep"]["steps"] if "run" in step]
        self.assertEqual(len(commands), 1)
        command = shlex.split(commands[0])
        self.assertEqual(command[:2], ["semgrep", "scan"])
        self.assertEqual(command[2:], find_hook("semgrep")["args"])

    def test_gitleaks_action_matches_pre_commit_release(self):
        step = find_step("gitleaks", "gitleaks/gitleaks-action")
        self.assertEqual(
            str(step["env"]["GITLEAKS_VERSION"]),
            hook_release("https://github.com/gitleaks/gitleaks"),
        )

    def test_zizmor_action_matches_pre_commit_release(self):
        step = find_step("zizmor", "zizmorcore/zizmor-action")
        self.assertEqual(
            str(step["with"]["version"]),
            hook_release("https://github.com/zizmorcore/zizmor-pre-commit"),
        )
        self.assertEqual(step["with"]["persona"], "pedantic")
        self.assertEqual(find_hook("zizmor")["args"], ["--persona", "pedantic"])

    def test_gitleaks_scans_staged_changes_and_manual_full_history(self):
        self.assertEqual(hook_stages(find_hook("gitleaks")), ["pre-commit"])
        history = find_hook("gitleaks", alias="gitleaks-history")
        self.assertEqual(history["entry"], "gitleaks git --redact --log-opts=--all")
        self.assertEqual(hook_stages(history), ["manual"])
        self.assertTrue(history["always_run"])

    def test_main_branch_guard_runs_only_before_commits(self):
        guard = find_hook("no-commit-to-branch")
        self.assertEqual(guard["args"], ["--branch", "main"])
        self.assertEqual(hook_stages(guard), ["pre-commit"])

    def test_scanners_run_before_commits_and_in_manual_runs(self):
        for hook_id in ("semgrep", "zizmor"):
            self.assertEqual(set(hook_stages(find_hook(hook_id))), {"pre-commit", "manual"})


if __name__ == "__main__":
    unittest.main()
