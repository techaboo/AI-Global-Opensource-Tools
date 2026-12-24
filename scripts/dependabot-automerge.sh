#!/usr/bin/env bash
# Merges a Dependabot PR after CI has passed on it, but only when every bumped
# dependency is a patch or minor update. Major bumps, and commits whose Dependabot
# metadata cannot be read (a grouped PR without update types, or a human commit on
# top), wait for a human. An indirect dependency carries no update type, so for a
# single bump it is derived from the versions in the commit subject.
#
# Run by dependabot-automerge.yml on `workflow_run` after CI succeeds. It never
# checks out or runs PR code. GitHub blocks `pull_request_target` in public
# repositories by default from 2026-12-02, which is why this is not triggered by it.
#
# Env: HEAD_SHA (commit CI passed on), GITHUB_REPOSITORY, PAT (may be empty or
# expired), FALLBACK (built-in token). A merge made with the built-in token triggers
# no workflows, so the script then starts the Pages deploy itself.
set -euo pipefail
sha="${HEAD_SHA:?HEAD_SHA is required}"
repo="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
if ! [[ "$sha" =~ ^[0-9a-f]{40}$ ]]; then
  echo "::error::HEAD_SHA is not a commit SHA."; exit 1
fi

# Prints patch, minor or major for a one-dependency "bump <name> from X to Y"
# message, or nothing when the message is not that shape. A 0.x minor bump counts
# as major, as semver allows breaking changes there.
semver_type_from_subject() {
  local msg="$1" subject from to
  [ "$(grep -c 'dependency-name:' <<<"$msg" || true)" -le 1 ] || return 0
  subject="$(head -n1 <<<"$msg")"
  [[ "$subject" =~ [Bb]ump\ [^[:space:]]+\ from\ v?([0-9]+)\.([0-9]+)\.([0-9]+)\ to\ v?([0-9]+)\.([0-9]+)\.([0-9]+)$ ]] || return 0
  local a1=${BASH_REMATCH[1]} a2=${BASH_REMATCH[2]} a3=${BASH_REMATCH[3]} b1=${BASH_REMATCH[4]} b2=${BASH_REMATCH[5]} b3=${BASH_REMATCH[6]}
  if [ "$a1" != "$b1" ] || { [ "$a1" = 0 ] && [ "$a2" != "$b2" ]; }; then echo major
  elif [ "$a2" != "$b2" ]; then echo minor
  elif [ "$a3" != "$b3" ]; then echo patch
  fi
}

# Read-only lookups work with either token.
export GH_TOKEN="${FALLBACK:?FALLBACK is required}"

pr="$(gh api "repos/$repo/commits/$sha/pulls" \
  --jq "[.[] | select(.state == \"open\" and .user.login == \"dependabot[bot]\" and .head.sha == \"$sha\") | .number] | first // empty")"
if [ -z "$pr" ]; then
  echo "No open Dependabot PR has $sha as its head; nothing to do."
  exit 0
fi

message="$(gh api "repos/$repo/commits/$sha" --jq .commit.message)"
types="$(grep -oE 'update-type: *version-update:semver-[a-z]+' <<<"$message" | sed 's/.*semver-//' | sort -u || true)"
if [ -z "$types" ]; then
  # Dependabot leaves out update-type for indirect (transitive) dependencies. For a
  # single-dependency bump, derive it from the versions in "bump <name> from X to Y".
  types="$(semver_type_from_subject "$message")"
fi
if [ -z "$types" ]; then
  echo "PR #$pr: no update types in the commit metadata; leaving it for review."
  exit 0
fi
if grep -qvxE 'patch|minor' <<<"$types"; then
  echo "PR #$pr: update types are $(tr '\n' ' ' <<<"$types")- not all patch/minor; leaving it for review."
  exit 0
fi

# CI has already passed on this exact commit and both required checks come from
# CI, so merge directly. --match-head-commit refuses if a new commit was pushed.
merge() { gh pr merge "$pr" --repo "$repo" --squash --match-head-commit "$sha"; }

if [ -n "${PAT:-}" ] && GH_TOKEN="$PAT" merge; then
  echo "PR #$pr merged with the PAT (CI and the deploy run on main by themselves)."
  exit 0
fi
echo "PAT missing or rejected; merging with the built-in token."
merge
# The built-in token's merge triggers no push workflows: start the deploy here.
for attempt in 1 2 3; do
  gh workflow run deploy-pages.yml --repo "$repo" --ref main && break
  [ "$attempt" = 3 ] && { echo "::error::PR #$pr merged, but the Pages deploy could not be started."; exit 1; }
  sleep 10
done
echo "PR #$pr merged; Pages deploy started."
