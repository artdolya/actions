const { releasePattern, parsePullRequestTag, compareVersions } = require('../../version/stamp/tag-format');

// A pull request's tags, releases, images and packages are candidates for one release. They are in use until
// that release is out: a deployment runs the image, and other projects restore the package. This removes them
// once a release from the default branch replaces them:
//   - the pull request is closed,
//   - the release is the one its builds were candidates for, or a later one,
//   - and the release holds the pull request's merge, unless the pull request was closed without one.
// Everything else stays, above all what an open pull request built.
module.exports = async function cleanupRelease({github, context, core}, version, options = {}) {
    const report = {removed: [], kept: [], failed: []};
    if (!version) throw new Error('Give the release version that was just published.');
    if (!releasePattern(options.versionFormat).test(version)) {
        core.info(`${version} is not a release version. Nothing is removed.`);
        return report;
    }

    const dryRun = options.dryRun === true;
    const {owner} = context.repo;
    const repository = context.payload.repository;
    const scope = repository.owner?.type === 'Organization' ? 'orgs' : 'users';
    const pulls = new Map();

    // Says why a pull request's builds must stay, or nothing when the release has replaced them.
    async function pullRequest(number) {
        let pr;
        try {
            ({data: pr} = await github.rest.pulls.get({...context.repo, pull_number: number}));
        } catch (error) {
            if (error.status !== 404) throw error;
            return `this repository has no pull request #${number}`;
        }
        if (pr.state !== 'closed') return `pull request #${number} is open`;
        if (!pr.merged) return undefined;
        const {data: comparison} = await github.rest.repos.compareCommitsWithBasehead({
            ...context.repo, basehead: `${pr.merge_commit_sha}...${version}`
        });
        return comparison.behind_by === 0 ? undefined : `${version} does not hold the merge of pull request #${number}`;
    }

    // name is a Git tag, an image tag or a package version. Returns {pr} for a name of another kind, which is
    // never removed, {pr, keep} for a pull request's build that stays, and {pr, keep: undefined} for one to remove.
    async function verdict(name) {
        const parsed = parsePullRequestTag(name, options);
        if (!parsed) return {pr: false};
        if (compareVersions(parsed.base, version) > 0) {
            return {pr: true, keep: `it is a candidate for ${parsed.base}, which comes after ${version}`};
        }
        if (!pulls.has(parsed.number)) pulls.set(parsed.number, pullRequest(parsed.number));
        return {pr: true, keep: await pulls.get(parsed.number)};
    }

    function keep(kind, name, reason) {
        report.kept.push({kind, name, reason});
        core.info(`Kept ${kind} ${name}: ${reason}.`);
    }

    function fail(kind, name, error) {
        const reason = error.status ? `${error.message} (HTTP ${error.status})` : error.message;
        report.failed.push({kind, name, reason});
        core.error(`Could not remove ${kind} ${name}: ${reason}`);
    }

    async function remove(kind, name, action) {
        if (dryRun) {
            core.info(`Would remove ${kind} ${name}.`);
        } else {
            try {
                await action();
            } catch (error) {
                if (error.status !== 404) return fail(kind, name, error);
            }
            core.info(`Removed ${kind} ${name}.`);
        }
        report.removed.push({kind, name});
    }

    // Looks a package up and makes sure that it belongs to the calling repository. A package that is missing,
    // hidden from the workflow or linked elsewhere is a failure: a silent skip would leave its versions for ever.
    async function versionsOf(type, name) {
        const path = `/${scope}/{owner}/packages/{package_type}/{package_name}`;
        const args = {owner, package_type: type, package_name: name};
        let found;
        try {
            ({data: found} = await github.request(`GET ${path}`, args));
        } catch (error) {
            if (error.status !== 404) throw error;
            throw new Error(`the ${type} package ${name} is absent, or this workflow may not read it`);
        }
        if (found.repository?.id !== repository.id) {
            const linked = found.repository ? `linked to ${found.repository.full_name}` : 'linked to no repository';
            throw new Error(`the ${type} package ${name} is ${linked}, not to ${repository.full_name}`);
        }
        const versions = await github.paginate(`GET ${path}/versions`, {...args, per_page: 100});
        return {versions, path: `${path}/versions/{package_version_id}`, args};
    }

    for (const name of options.images ?? []) {
        try {
            const {versions, path, args} = await versionsOf('container', name);
            let untagged = 0;
            for (const listed of versions) {
                if (!(listed.metadata?.container?.tags ?? []).length) {
                    untagged++;
                    continue;
                }
                // Deleting a digest removes every tag on it, so read the tags again right before deciding.
                const id = {...args, package_version_id: listed.id};
                let current;
                try {
                    ({data: current} = await github.request(`GET ${path}`, id));
                } catch (error) {
                    if (error.status === 404) continue;
                    throw error;
                }
                const tags = current.metadata?.container?.tags ?? [];
                const verdicts = await Promise.all(tags.map(tag => verdict(tag)));
                if (!verdicts.some(each => each.pr)) continue;
                const label = `${name}:${tags.join(',')}`;
                const other = tags.find((tag, index) => !verdicts[index].pr);
                const reason = other ? `the tag ${other} is not a pull request's` : verdicts.find(each => each.keep)?.keep;
                if (reason) {
                    keep('image', label, reason);
                } else {
                    await remove('image', label, () => github.request(`DELETE ${path}`, id));
                }
            }
            if (untagged) core.info(`Untagged versions of ${name} that were not examined: ${untagged}.`);
        } catch (error) {
            fail('images of', name, error);
        }
    }

    for (const name of options.packages ?? []) {
        try {
            const {versions, path, args} = await versionsOf('nuget', name);
            for (const listed of versions) {
                const {pr, keep: reason} = await verdict(listed.name);
                if (!pr) continue;
                const label = `${name} ${listed.name}`;
                if (reason) {
                    keep('package', label, reason);
                } else {
                    await remove('package', label,
                        () => github.request(`DELETE ${path}`, {...args, package_version_id: listed.id}));
                }
            }
        } catch (error) {
            fail('versions of', name, error);
        }
    }

    if (options.tags !== false) {
        // A release goes before its tag. A tag that loses its release first would leave the release without one.
        const releases = await github.paginate('GET /repos/{owner}/{repo}/releases', {...context.repo, per_page: 100});
        for (const release of releases) {
            const {pr, keep: reason} = await verdict(release.tag_name);
            if (!pr) continue;
            if (reason) {
                keep('release', release.tag_name, reason);
            } else {
                await remove('release', release.tag_name,
                    () => github.rest.repos.deleteRelease({...context.repo, release_id: release.id}));
            }
        }
        const tags = await github.paginate('GET /repos/{owner}/{repo}/tags', {...context.repo, per_page: 100});
        for (const {name} of tags) {
            const {pr, keep: reason} = await verdict(name);
            if (!pr) continue;
            if (reason) {
                keep('tag', name, reason);
            } else {
                await remove('tag', name, () => github.rest.git.deleteRef({...context.repo, ref: `tags/${name}`}));
            }
        }
    }

    const done = dryRun ? 'would remove' : 'removed';
    core.info(`Release ${version}: ${done} ${report.removed.length}, kept ${report.kept.length}, failed ${report.failed.length}.`);
    if (core.summary && report.removed.length + report.kept.length + report.failed.length) {
        const row = (outcome, {kind, name, reason = ''}) => [outcome, kind, name, reason];
        await core.summary
            .addHeading(`Pull request artifacts after release ${version}`, 3)
            .addTable([
                [{data: 'Outcome', header: true}, {data: 'Kind', header: true}, {data: 'Name', header: true}, {data: 'Reason', header: true}],
                ...report.failed.map(each => row('Failed', each)),
                ...report.removed.map(each => row(dryRun ? 'Would remove' : 'Removed', each)),
                ...report.kept.map(each => row('Kept', each))
            ])
            .write();
    }
    if (report.failed.length) {
        core.setFailed(`The cleanup after release ${version} is not complete. Failures: ${report.failed.length}.`);
    }
    return report;
};
