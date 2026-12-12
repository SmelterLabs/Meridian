"""Keep Git commands run by script tests independent of the invoking Git hook."""
import os
import subprocess
from functools import cache
from pathlib import Path


@cache
def _local_git_variables():
    # The discovery command itself must not use the hook's repository.
    env = {key: value for key, value in os.environ.items()
           if not key.upper().startswith("GIT_")}
    result = subprocess.run(
        ["git", "rev-parse", "--local-env-vars"],
        cwd=Path(__file__).resolve().parent, env=env,
        capture_output=True, text=True, check=True,
    )
    return frozenset(result.stdout.splitlines())


def clean_git_env():
    local = _local_git_variables()
    return {key: value for key, value in os.environ.items() if key.upper() not in local}
