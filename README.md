# actions

Reusable GitHub Actions for versioning, pull request tags, .NET builds, and Terraform. They run in the calling repository and use the permissions that its workflow grants.

| Action or workflow | Purpose |
| --- | --- |
| [bump](bump/action.yml) | Bump a SemVer Git tag using the existing `bump`, `with_v`, and `repo-token` inputs. |
| [dotnet](dotnet/README.md) | Build a .NET project, run tests, and pack or publish on release. |
| [version/stamp](version/stamp/action.yaml) | Calculate a PR or release version and optionally tag a release commit on `master`. |
| [tag-pr.yml](.github/workflows/tag-pr.yml) | Tag the current head of a pull request and return the tag to the caller. |
| [cleanup-pr.yml](.github/workflows/cleanup-pr.yml) | Remove temporary Git tags and, optionally, linked GHCR image versions after a PR merges. |
| [cleanup-release.yml](.github/workflows/cleanup-release.yml) | Remove the PR tags, prereleases, GHCR image versions with their untagged parts, and NuGet package versions that a published release replaces. |
| [terraform/setup](terraform/setup/action.yaml) | Install the Terraform CLI. The `terraform_version` input defaults to `1.17.2`. |

The examples use `@master`. To test changes across branches, open the Actions PR first. Its **Tag this repository's PR** workflow runs the tests and tags the head commit. Use that exact tag after `@` in the consumer workflow. Each new Actions PR head gets its own tag, so the consumer can choose when to adopt it. The master workflow removes these temporary tags when it tags the merge as a release. Update the consumer to the corresponding stable Actions tag when it becomes available.

GitHub blocks the `pull_request_target` event in public repositories by default, so a workflow that starts on it never runs there. A public repository starts its PR tagging on `pull_request`, which covers PRs from its own branches, and removes PR tags after a release instead of at merge. This repository does both, in `pr.yml` and `bump.yml`.

## Tag pull requests

The following caller tags a feature branch when its PR opens, receives a new head, or reopens. With release `0.0.41`, the first tagged head of PR 3 gets `0.0.41-PR003-01`. Each later head gets one more than the highest sequence among that PR's tags, so every PR counts from 01. Reruns reuse the tag for the same PR and commit in the configured format. The workflow returns it as `needs.tag.outputs.tag`. A stale or closed PR returns an empty output.

```yaml
name: Tag PR
on:
  pull_request_target:
    branches: [master]
    types: [opened, synchronize, reopened]
permissions: {}
jobs:
  tag:
    uses: artdolya/actions/.github/workflows/tag-pr.yml@master
    permissions:
      contents: write
      pull-requests: read
```

The caller can configure how PR tags are formed. Both `tag-pr.yml` and `version/stamp` accept these inputs.

| Input | Default | Meaning |
| --- | --- | --- |
| `version_format` | `major.minor.patch` | Discover stable tags with this many numeric components. Use `major.minor` for tags such as `1.0`. |
| `pr_base` | `current` | `current` uses the stable version on the PR's base branch. `next` increments the final component before adding the PR suffix. |
| `pr_prefix` | `PR` | Literal text immediately before the PR number. It must be valid inside a Git tag. |
| `pr_number_width` | `3` | Minimum digits in the PR number, from 0 to 255. Use 0 for no padding. |
| `sequence_width` | `2` | Minimum digits in the PR sequence, from 0 to 255. Use 0 for no padding. |

This repository uses `major.minor` and `next`. With stable tag `1.0`, the first tagged head of PR 1 gets `1.1-PR001-01`. A caller that also sets `pr_prefix: Review`, `pr_number_width: 2`, and `sequence_width: 3` gets `1.1-Review01-001` for those inputs. Padding preserves every digit when a number exceeds the width. [Actions PR configuration](.github/workflows/pr.yml)

To tag only after a successful PR build, call the same workflow on `workflow_run` and supply the build workflow's repository-relative path. In this example the caller's CI workflow is named `Build`, lives at `.github/workflows/build.yml`, and runs on `pull_request`. The sequence is counted from the PR's tags in the same way. The workflow checks the source repository, build result, and current PR head before creating a tag.

```yaml
name: Tag validated PR
on:
  workflow_run:
    workflows: [Build]
    types: [completed]
permissions: {}
jobs:
  tag:
    uses: artdolya/actions/.github/workflows/tag-pr.yml@master
    with:
      validated_workflow_path: .github/workflows/build.yml
    permissions:
      contents: write
      pull-requests: read
```

The calling project controls GitHub Releases and package publishing. A release job in the caller can depend on `tag` and run when `needs.tag.outputs.tag != ''`. A caller that supports manual publishing can select the existing Git tag for a GitHub prerelease.

## Clean up a merged PR

The cleanup workflow deletes tags matching the merged PR, such as `0.0.41-PR003-04`. When using a custom format, pass the same `version_format`, `pr_prefix`, `pr_number_width`, and `sequence_width` to cleanup. Projects that keep GitHub prereleases available after merge should retain their release tags. Set `releases: true` to delete the GitHub releases published from the merged PR's tags together with the tags.

```yaml
name: Clean up PR
on:
  pull_request_target:
    branches: [master]
    types: [closed]
permissions: {}
jobs:
  cleanup:
    if: github.event.pull_request.merged == true
    uses: artdolya/actions/.github/workflows/cleanup-pr.yml@master
    permissions:
      contents: write
```

For GHCR cleanup, pass organization-owned container package names in the multiline `images` input and grant `packages: write` on the job. The repository must have package admin access. Cleanup verifies the link to the caller and removes a digest only when every tag on it belongs to the merged PR. A deployment may still run that image after the merge, so prefer the cleanup after a release for images.

## Clean up after a release

A PR's tags, prereleases, images, and package versions are candidates for one release. They stay in use after the merge: a deployment still runs the PR image, and other projects still restore the PR package. Call this workflow as the last job of the workflow that publishes or deploys a release, so that it runs only after that job succeeded. It removes a PR artifact when all of the following hold.

- The PR is closed.
- The published release is the version that the PR's builds were candidates for, or a later one.
- The release contains the PR's merge commit. A PR closed without a merge needs no such commit.

Everything else stays, including whatever an open PR built. A container digest is removed only when each of its tags meets these conditions. For a tag that is not a release version, such as a PR prerelease, the workflow removes nothing, so the caller needs no condition of its own.

```yaml
jobs:
  publish:
    # Build and publish the release.

  cleanup:
    needs: publish
    permissions:
      contents: write
      packages: write
      pull-requests: read
    uses: artdolya/actions/.github/workflows/cleanup-release.yml@master
    with:
      images: example-service
      packages: Example.Contracts Example.Client
```

Pass container package names in `images` and NuGet package names in `packages`, separated by whitespace. The calling repository needs the admin role on each package. GitHub checks that when a version is deleted. A package linked to another repository is refused, and a package without a link is cleaned. A package that is missing, linked elsewhere, or protected fails the job. Set `dry_run: true` to list what would be removed. Set `tags: false` to keep the tags and releases of closed PRs. When using a custom format, pass the same `version_format`, `pr_prefix`, `pr_number_width`, and `sequence_width` as for tagging. The job summary lists what was removed, what was kept, and why.

A build can push an image as a tagged index with untagged parts, such as the platform image and an attestation. The workflow reads each remaining tagged image from the registry and removes the untagged versions that none of them lists. An untagged version younger than one hour stays, unless it was a part of an image removed in the same run, so an image that is still being pushed is safe. An artifact attached to an image only by reference is not recognized as a part.

GitHub can restore a deleted package version for 30 days.

A repository without images or packages passes neither input. The workflow then removes only the tags and releases of closed PRs. This repository's `bump.yml` calls it that way after it tags a release, with `version` set to the new tag.

## Stamp a version

With a full checkout, `version/stamp` discovers the highest numeric release tag matching `version_format`. For a PR, it uses tags reachable from the checked-out base. A PR version continues after the highest sequence among that PR's tags in the checkout and starts at 01. Callers can also pass `base_version`, `pr_number`, and `sequence` explicitly. The `version` output determines the artifact version.

```yaml
- uses: actions/checkout@v7
  with:
    fetch-depth: 0
- id: stamp
  uses: artdolya/actions/version/stamp@master
```

A push or manual run on `master` increments the final component of `version_format`. Use the same `version_format` for your PR and stable release workflows. For this repository, the next stable tag after `1.0` is `1.1`. When there is no matching release history, the three-component format starts from `0.0.1` and the two-component format starts from `0.0`. Use `push_tag: 'true'` after validation and grant `contents: write` to tag the commit. Serialize release tag writers in each repository so concurrent merges receive distinct versions. [This repository's tagging workflow](.github/workflows/bump.yml)

## Install Terraform

```yaml
- uses: artdolya/actions/terraform/setup@master
  with:
    terraform_version: '1.17.2'
```

Linux runners need `unzip`. Each caller chooses a CLI version that satisfies its Terraform configuration and maintains its own provider lockfile.
