# actions

Reusable GitHub Actions for versioning, pull request tags, .NET builds, and Terraform. They run in the calling repository and use the permissions that its workflow grants.

| Action or workflow | Purpose |
| --- | --- |
| [bump](bump/action.yml) | Bump a SemVer Git tag using the existing `bump`, `with_v`, and `repo-token` inputs. |
| [dotnet](dotnet/README.md) | Build a .NET project, run tests, and pack or publish on release. |
| [version/stamp](version/stamp/action.yaml) | Calculate a PR or release version and optionally tag a release commit on `master`. |
| [tag-pr.yml](.github/workflows/tag-pr.yml) | Tag the current head of a pull request and return the tag to the caller. |
| [cleanup-pr.yml](.github/workflows/cleanup-pr.yml) | Remove temporary Git tags and optionally their prereleases after a PR merges. |
| [audit-release.yml](.github/workflows/audit-release.yml) | Report superseded PR artifacts using read-only access after a stable publication or deployment. |
| [cleanup-release.yml](.github/workflows/cleanup-release.yml) | Plan cleanup and optionally apply it after checking the inventory again. |
| [terraform/setup](terraform/setup/action.yaml) | Install the Terraform CLI. The `terraform_version` input defaults to `1.17.2`. |

The examples use `@master` for readability. Pin callers to the full commit SHA of a tested release. To test changes across branches, open the Actions PR first. Its **Tag this repository's PR** workflow runs the tests and tags the head commit. Use that exact tag after `@` in the consumer workflow. Each new Actions PR head gets its own tag. After the merge, this repository's [master workflow](.github/workflows/bump.yml) stamps the release and removes superseded PR tags.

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
| `pr_base` | `current` | `current` uses the stable version on the PR's base branch. `next` increments the final component before adding the PR suffix. For a repository without a stable tag, see [First version](#first-version). |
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

The cleanup workflow deletes tags matching the merged PR, such as `0.0.41-PR003-04`. It keeps any tag backing a retained release. Set `releases: true` to remove matching drafts and prereleases before their tags. When using a custom format, pass the same `version_format`, `pr_prefix`, `pr_number_width`, and `sequence_width` to cleanup.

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

Keep registry versions until a stable release replaces them. A deployment might still run a PR image or restore a PR package. Remove the deprecated `images` input from merge jobs before upgrading.

## Audit a stable release

Add this job after the last successful publication or deployment check. The reusable audit has read-only permissions throughout, including when called from another reusable workflow.

```yaml
  audit:
    needs: publish
    if: github.event_name == 'release' && github.event.action == 'published' && !github.event.release.prerelease && !github.event.release.draft
    permissions:
      contents: read
      packages: read
      pull-requests: read
    uses: artdolya/actions/.github/workflows/audit-release.yml@master
    with:
      packages: ${{ needs.publish.outputs.packages }}
```

Supply whitespace-separated NuGet names in `packages` or GHCR names in `images`. Passing a published image reference such as `ghcr.io/example/app@sha256:…` also checks the stable tag against that digest. Empty output fails the audit. For a tags-only repository, set `require_artifact: false`. Use `tags: false` to skip Git tags and GitHub releases.

If the workflow token cannot see the package's repository link, pass a credential with access to the package and its repository as the optional `package_reader` secret. Pin the workflow to a reviewed commit before passing a secret. Only package metadata and version reads use this credential. Repository queries keep using the workflow token. The cleanup job never receives the reader.

```yaml
    secrets:
      package_reader: ${{ secrets.PACKAGE_READER }}
```

To audit an existing publication, call the audit workflow from a `workflow_dispatch` job on the default branch. Pass the published stable tag as `version` and the exact published package names or image digests. Keep this job separate from publishing and deployment.

The audit checks the release against the default branch and looks for a stable replacement in each package. A candidate must belong to a closed PR targeting this version or earlier. The release must contain the merge commit of a merged PR. Every alias of a container digest must qualify. Untagged versions stay in the registry. The summary lists each candidate and each reason to keep an artifact.

## Apply a reviewed cleanup

Use `cleanup-release.yml` only in a separately authorized job with `contents: write`, `packages: write` and `pull-requests: read`. It runs the same read-only audit first. Its default `dry_run: true` stops there. To apply, set `dry_run: false` and supply the PR versions and image digests still referenced by branches and deployments in `protected_versions`, separated by whitespace. Use `none` only after verifying an empty inventory. A changed plan blocks deletion.

The caller needs admin access to each affected package. A missing repository link blocks cleanup unless the verified package name appears in `allow_unlinked`. A link to another repository always blocks cleanup.

## Stamp a version

With a full checkout, `version/stamp` discovers the highest numeric release tag matching `version_format`. For a PR, it uses tags reachable from the checked-out base. A PR version continues after the highest sequence among that PR's tags in the checkout and starts at 01. Callers can also pass `base_version`, `pr_number`, and `sequence` explicitly. The `version` output determines the artifact version.

```yaml
- uses: actions/checkout@v7
  with:
    fetch-depth: 0
- id: stamp
  uses: artdolya/actions/version/stamp@master
```

A push or manual run on `master` increments the final component of `version_format`. Use the same `version_format` for your PR and stable release workflows. For this repository, the next stable tag after `1.0` is `1.1`. Use `push_tag: 'true'` after validation and grant `contents: write` to tag the commit. Serialize release tag writers in each repository so concurrent merges receive distinct versions. [This repository's tagging workflow](.github/workflows/bump.yml)

### First version

A repository without a release tag in the configured `version_format` has nothing to increment. Its first release on `master` gets the first version, and a PR with `pr_base: next` previews that release.

| Without a release tag | `major.minor.patch` | `major.minor` |
| --- | --- | --- |
| First release on `master` | `0.0.1` | `0.1` |
| First tagged head of PR 3, `pr_base: next` | `0.0.1-PR003-01` | `0.1-PR003-01` |
| First tagged head of PR 3, `pr_base: current` | `0.0.1-PR003-01` | `0.0-PR003-01` |

Once the first release exists, every version counts from the latest release tag. After `0.0.1`, the next release and the PRs on `next` use `0.0.2`.

Only release tags set the version. PR tags count the builds of their own PR. Versions `1.1` and `1.2` of these actions started the three-component format at `0.0.2`. With `pr_base: next`, a PR that they tagged `0.0.2-PR003-02` gets `0.0.1-PR003-03` as its next tag, and the first release is `0.0.1`. To continue from `0.0.2` instead, publish the first release before upgrading.

## Install Terraform

```yaml
- uses: artdolya/actions/terraform/setup@master
  with:
    terraform_version: '1.17.2'
```

Linux runners need `unzip`. Each caller chooses a CLI version that satisfies its Terraform configuration and maintains its own provider lockfile.
