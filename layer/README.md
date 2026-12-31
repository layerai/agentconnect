# Layer's build of AgentConnect

An upstream release plus the few changes we need before upstream has them.

```text
upstream v2.24.0 ──┬─ layer/tooling ──────────────────┐
                   ├─ feat/github-read-only-agents ───┼─► layer/v2.24.0 ─► tag v2.24.0-layer.1 ─► images
                   ├─ fix/large-repo-checkout ────────┤
                   ├─ feat/source-cache-review-repos ─┤
                   ├─ feat/gcp-kms-secret-cipher ─────┤
                   ├─ feat/agent-sandbox-pools ───────┤
                   ├─ fix/shared-install-key ─────────┤
                   ├─ fix/pod-git-env ────────────────┤
                   ├─ feat/github-dependabot-alerts ──┤
                   ├─ feat/mcp-google-service-account-per-server ┤
                   └─ feat/pubsub-triggers ───────────┘
```

- **One branch per change**, cut from an upstream release, so each can be its own
  upstream pull request. `patches.txt` lists them. `main` is upstream's: never
  commit to it.
- **`layer/<version>`** is generated: never commit to it or merge into it. It
  is rebuilt from the list, so a fix goes on its own branch.
- **`<version>-layer.<n>`** tags are what we deploy. Never move one.

## Taking a new upstream release, or changing a patch

1. `layer/integrate.sh v2.25.0`. It applies every branch to that release and
   skips those whose upstream pull request is already in it. On a conflict it
   names the branch to rebase.
2. Run the two commands it prints. The tag runs the tests, then publishes
   the `control-plane`, `daemon`, `relay` and `runtime-sandbox` images to our
   registry.
3. Renovate then opens the version bump in ops-infra
   (`workspaces/agent-infra/agentconnect.tf`). Rolling back is the previous
   tag, unless the new upstream release changed the database.

## Adding a change

1. Branch from the release we run: `git switch -c fix/thing v2.24.0`.
2. Add it to `patches.txt` on `layer/tooling`, then follow the steps above.
3. When it has an upstream pull request, put the number in `patches.txt`.

A change must not add a database migration: dropping the patch would leave the
database ahead of upstream. One outside the control plane,
daemon, relay and sandbox runtime also needs
its image added to `.github/workflows/layer-images.yaml` and ops-infra; every
other component runs upstream's image.
