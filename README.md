# actions

Reusable GitHub Actions for versioning, pull request tags, .NET builds, and Terraform. They run in the calling repository and use the permissions that its workflow grants.

| Action or workflow | Purpose |
| --- | --- |
| [bump](bump/action.yml) | Bump a SemVer Git tag using the existing `bump`, `with_v`, and `repo-token` inputs. |
| [dotnet](dotnet/README.md) | Build a .NET project, run tests, and pack or publish on release. |
| [version/stamp](version/stamp/action.yaml) | Calculate a PR or release version and optionally tag a release commit on `master`. |
| [tag-pr.yml](.github/workflows/tag-pr.yml) | Tag the current head of a pull request and return the tag to the caller. |
| [cleanup-pr.yml](.github/workflows/cleanup-pr.yml) | Remove temporary Git tags and, optionally, linked GHCR image versions after a PR merges. |
| [terraform/setup](terraform/setup/action.yaml) | Install the Terraform CLI. The `terraform_version` input defaults to `1.17.2`. |

The examples use `@master`. To test changes across branches, open the Actions PR first. Its **Tag this repository's PR** workflow runs the tests and tags the head commit. Use that exact tag after `@` in the consumer workflow. Each new Actions PR head gets its own tag, so the consumer can choose when to adopt it. Cleanup removes these temporary tags on merge. Update the consumer to the corresponding stable Actions tag when it becomes available.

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

The cleanup workflow deletes tags matching the merged PR, such as `0.0.41-PR003-04`. When using a custom format, pass the same `version_format`, `pr_prefix`, `pr_number_width`, and `sequence_width` to cleanup. Projects that keep GitHub prereleases available after merge should retain their release tags.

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

For GHCR cleanup, pass organization-owned container package names in the multiline `images` input and grant `packages: write` on the job. The repository must have package admin access. Cleanup verifies the link to the caller and removes a digest only when every tag on it belongs to the merged PR.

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
