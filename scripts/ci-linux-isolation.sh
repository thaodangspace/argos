#!/usr/bin/env bash
# Disposable GitHub-hosted runners only. Probe as the test user, never as root.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
probe() {
  /usr/bin/unshare --user --map-root-user --mount --net --pid --fork --kill-child=SIGKILL /usr/bin/true
}
if probe; then exit 0; fi

# Ubuntu can restrict unprivileged user namespaces via AppArmor. Grant only
# the system launcher this permission rather than disabling the host policy.
[[ $(sysctl -n kernel.apparmor_restrict_unprivileged_userns) == 1 ]]
sudo apparmor_parser -a <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>
profile argos-ci-unshare /usr/bin/unshare flags=(unconfined) {
  userns,
}
PROFILE
probe
