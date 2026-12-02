# k3s_install server|agent <flag>...: install k3s through get.k3s.io with
# these arguments. Every role's boot script installs through this one
# function; an agent passes K3S_URL and K3S_TOKEN in the call's environment
# (`K3S_URL=... K3S_TOKEN=... k3s_install agent ...`), which bash exports to
# the install for that call alone.
#
# The install script itself fetches https://github.com/k3s-io/k3s/releases/...
# and GitHub routinely returns 504 for brief windows. The outer curl has
# --retry 3, but GitHub failures happen inside the install script where we
# can't hand --retry through. So the whole pipeline retries, up to 5 attempts
# with 20s backoff, so a transient CDN hiccup doesn't kill a fresh provision,
# and the boot fails after the fifth.
k3s_install() {
  for attempt in 1 2 3 4 5; do
    if curl -sfL --max-time 120 --retry 3 --retry-delay 10 https://get.k3s.io | INSTALL_K3S_VERSION="${k3s_version}" sh -s - "$@"; then
      return 0
    fi
    echo "k3s install attempt $attempt failed (likely transient GitHub/CDN issue), retrying in 20s..."
    sleep 20
  done
  echo "k3s install failed after 5 attempts - check GitHub CDN status" >&2
  exit 1
}
