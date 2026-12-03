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

The following caller tags a feature branch when its PR opens, receives a new head, or reopens. With release `0.0.41`, PR 3, and workflow run 4, the tag is `0.0.41-PR003-04`. Reruns reuse the existing tag for that PR and commit. The workflow returns it as `needs.tag.outputs.tag`. A stale or closed PR returns an empty output.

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

To tag only after a successful PR build, call the same workflow on `workflow_run` and supply the build workflow's repository-relative path. In this example the caller's CI workflow is named `Build`, lives at `.github/workflows/build.yml`, and runs on `pull_request`. The tag uses that build's run number. The workflow checks the source repository, build result, and current PR head before creating a tag.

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

The cleanup workflow deletes numeric tags matching the merged PR, such as `0.0.41-PR003-04`. Projects that keep GitHub prereleases available after merge should retain their release tags.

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

With a full checkout, `version/stamp` discovers the highest numeric `major.minor.patch` release tag. For a PR, it uses tags reachable from the checked-out base. Callers can also pass `base_version`, `pr_number`, and `sequence` explicitly. The `version` output determines the artifact version.

```yaml
- uses: actions/checkout@v7
  with:
    fetch-depth: 0
- id: stamp
  uses: artdolya/actions/version/stamp@master
  with:
    sequence: ${{ github.run_number }}
```

A push or manual run on `master` increments the patch version. Use `push_tag: 'true'` after validation and grant `contents: write` to tag the commit. Serialize release tag writers in each repository so concurrent merges receive distinct versions. With no numeric release history, the base defaults to `0.0.1` and the first stable tag is `0.0.2`. [This repository's tagging workflow](.github/workflows/bump.yml)

## Install Terraform

```yaml
- uses: artdolya/actions/terraform/setup@master
  with:
    terraform_version: '1.17.2'
```

Linux runners need `unzip`. Each caller chooses a CLI version that satisfies its Terraform configuration and maintains its own provider lockfile.
