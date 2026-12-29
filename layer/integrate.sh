#!/usr/bin/env bash
# Rebuild layer/<version>: an upstream release plus every branch in patches.txt.
# Usage: layer/integrate.sh v2.25.0
set -euo pipefail

version="${1:?usage: layer/integrate.sh <upstream release, e.g. v2.25.0>}"
upstream="agentconnect-md/agentconnect"
branch="layer/${version}"

cd "$(git rev-parse --show-toplevel)"
[ -z "$(git status --porcelain)" ] || {
  echo "Commit or remove your changes first." >&2
  exit 1
}
[[ "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
  echo "'$version' is not a stable upstream release." >&2
  exit 1
}

git fetch --quiet origin
git fetch --quiet "https://github.com/${upstream}.git" main "refs/tags/${version}:refs/tags/${version}"
main="$(git rev-parse FETCH_HEAD)"

# Read before the checkout below replaces the file.
patches="$(git show origin/layer/tooling:layer/patches.txt | sed 's/#.*//' | awk 'NF')"

work="$(mktemp -d)/agentconnect"
git worktree add --quiet --detach "$work" "$version"
trap 'git worktree remove --force "$work"' EXIT

while read -r name pr; do
  if [ "$pr" != "-" ]; then
    merged="$(gh api "repos/${upstream}/pulls/${pr}" --jq 'select(.merged) | .merge_commit_sha')"
    if [ -n "$merged" ] && git merge-base --is-ancestor "$merged" "$version" 2> /dev/null; then
      echo "skip   ${name}: ${version} includes #${pr}, so remove it from patches.txt"
      continue
    fi
  fi
  base="$(git merge-base "$main" "origin/${name}")"
  commits="$(git rev-list --reverse --no-merges "${base}..origin/${name}")"
  [ -n "$commits" ] || {
    echo "'${name}' has no commits of its own." >&2
    exit 1
  }
  # shellcheck disable=SC2086
  if ! git -C "$work" cherry-pick -x $commits > /dev/null; then
    echo "'${name}' conflicts with ${version}:" >&2
    git -C "$work" diff --name-only --diff-filter=U >&2
    echo "Rebase that branch onto ${version}, push it, and run this again." >&2
    exit 1
  fi
  echo "apply  ${name}"
done <<< "$patches"

git branch --force "$branch" "$(git -C "$work" rev-parse HEAD)"

last="$(git ls-remote --tags origin "refs/tags/${version}-layer.*" | sed -E 's/.*-layer\.([0-9]+)$/\1/' | sort -n | tail -1)"
tag="${version}-layer.$((${last:-0} + 1))"
cat << NEXT

${branch} is ready. To test it and build its images:

  git push --force-with-lease origin ${branch}
  git tag ${tag} ${branch} && git push origin ${tag}
NEXT
