const { releasePattern, parsePullRequestTag, compareVersions } = require('../../version/stamp/tag-format');

// An untagged image version this young may belong to an image that is still being pushed.
const UNTAGGED_GRACE_MS = 60 * 60 * 1000;
const MANIFEST_TYPES = [
    'application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json',
    'application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json'
].join(', ');

// A pull request's tags, releases, images and packages are candidates for one release. They are in use until
// that release is out: a deployment runs the image, and other projects restore the package. This removes them
// once a release from the default branch replaces them:
//   - the pull request is closed,
//   - the release is the one its builds were candidates for, or a later one,
//   - and the release holds the pull request's merge, unless the pull request was closed without one.
// Everything else stays, above all what an open pull request built.
//
// A build can push an image as a tagged index with untagged parts. An untagged version goes when no tagged
// image that stays lists it as a part.
module.exports = async function cleanupRelease({github, context, core}, version, options = {}) {
    const report = {removed: [], kept: [], failed: []};
    if (!version) throw new Error('Give the release version that was just published.');
    if (!releasePattern(options.versionFormat).test(version)) {
        core.info(`${version} is not a release version. Nothing is removed.`);
        return report;
    }

    const dryRun = options.dryRun === true;
    const now = options.now ?? Date.now();
    const {owner} = context.repo;
    const repository = context.payload.repository;
    const scope = repository.owner?.type === 'Organization' ? 'orgs' : 'users';
    const pulls = new Map();
    const short = digest => digest.slice(0, 19);
    const tagsOf = listed => listed.metadata?.container?.tags ?? [];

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

    // Returns whether the artifact is gone, or would be in a dry run.
    async function remove(kind, name, action) {
        if (dryRun) {
            core.info(`Would remove ${kind} ${name}.`);
        } else {
            try {
                await action();
            } catch (error) {
                if (error.status !== 404) {
                    fail(kind, name, error);
                    return false;
                }
            }
            core.info(`Removed ${kind} ${name}.`);
        }
        report.removed.push({kind, name});
        return true;
    }

    // Looks a package up. A package linked to another repository is not the caller's to clean. A package without
    // a link is cleaned when GitHub lets this workflow change it, which the removal itself shows. A package that
    // is missing or hidden from the workflow is a failure: a silent skip would leave its versions for ever.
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
        if (found.repository && found.repository.id !== repository.id) {
            throw new Error(`the ${type} package ${name} is linked to ${found.repository.full_name}, not to ${repository.full_name}`);
        }
        const versions = await github.paginate(`GET ${path}/versions`, {...args, per_page: 100});
        return {versions, path: `${path}/versions/{package_version_id}`, args};
    }

    // Reads from the registry which parts an image lists. The packages API does not say.
    function registryOf(image) {
        const request = options.fetch ?? fetch;
        const registry = (options.registry ?? 'https://ghcr.io').replace(/\/+$/, '');
        const path = `${owner}/${image}`.toLowerCase();
        let authorization;

        async function manifest(digest) {
            if (!options.token) throw new Error('no registry token was given, so the parts of the images that stay are unknown');
            const url = `${registry}/v2/${path}/manifests/${digest}`;
            authorization ??= `Bearer ${Buffer.from(options.token).toString('base64')}`;
            let response = await request(url, {headers: {accept: MANIFEST_TYPES, authorization}});
            if (response.status === 401) {
                // Some registries want the token exchanged first.
                const exchange = await request(
                    `${registry}/token?service=${new URL(registry).host}&scope=repository:${path}:pull`,
                    {headers: {authorization: `Basic ${Buffer.from(`token:${options.token}`).toString('base64')}`}});
                if (exchange.ok) {
                    authorization = `Bearer ${(await exchange.json()).token}`;
                    response = await request(url, {headers: {accept: MANIFEST_TYPES, authorization}});
                }
            }
            if (!response.ok) {
                throw Object.assign(new Error(`the registry did not return the manifest of ${image}@${short(digest)}`), {status: response.status});
            }
            return response.json();
        }

        // The digests that an image lists, with the parts of any index among them.
        async function parts(digest, seen = new Set()) {
            for (const part of (await manifest(digest)).manifests ?? []) {
                if (seen.has(part.digest)) continue;
                seen.add(part.digest);
                if (/index|manifest\.list/.test(part.mediaType ?? '')) await parts(part.digest, seen);
            }
            return seen;
        }
        return {parts};
    }

    for (const name of options.images ?? []) {
        try {
            const {versions, path, args} = await versionsOf('container', name);
            const registry = registryOf(name);
            const untagged = versions.filter(listed => !tagsOf(listed).length);
            const staying = [];
            const released = new Set();
            let partsUnknown;
            for (const listed of versions) {
                if (!tagsOf(listed).length) continue;
                // Deleting a digest removes every tag on it, so read the tags again right before deciding.
                const id = {...args, package_version_id: listed.id};
                let current;
                try {
                    ({data: current} = await github.request(`GET ${path}`, id));
                } catch (error) {
                    if (error.status === 404) continue;
                    throw error;
                }
                const tags = tagsOf(current);
                const verdicts = await Promise.all(tags.map(tag => verdict(tag)));
                const label = `${name}:${tags.join(',')}`;
                const other = tags.find((tag, index) => !verdicts[index].pr);
                const reason = other ? `the tag ${other} is not a pull request's` : verdicts.find(each => each.keep)?.keep;
                if (!verdicts.some(each => each.pr) || reason) {
                    if (verdicts.some(each => each.pr)) keep('image', label, reason);
                    staying.push(current.name);
                    continue;
                }
                // The parts of an image can only be read while the image is there.
                let parts = [];
                if (untagged.length) {
                    try {
                        parts = [...await registry.parts(current.name)];
                    } catch (error) {
                        partsUnknown ??= error;
                    }
                }
                if (await remove('image', label, () => github.request(`DELETE ${path}`, id))) {
                    parts.forEach(part => released.add(part));
                } else {
                    staying.push(current.name);
                }
            }

            if (untagged.length) {
                try {
                    if (partsUnknown) throw partsUnknown;
                    const used = new Set();
                    for (const digest of staying) (await registry.parts(digest)).forEach(part => used.add(part));
                    for (const listed of untagged) {
                        if (used.has(listed.name)) continue;
                        const label = `${name}@${short(listed.name)}`;
                        // A part of an image removed in this run is known to be left over. Another one may be on its way.
                        if (!released.has(listed.name) && !(now - Date.parse(listed.created_at) >= UNTAGGED_GRACE_MS)) {
                            keep('untagged image', label, 'it is less than an hour old, and a tag may still be on its way');
                            continue;
                        }
                        const id = {...args, package_version_id: listed.id};
                        let current;
                        try {
                            ({data: current} = await github.request(`GET ${path}`, id));
                        } catch (error) {
                            if (error.status === 404) continue;
                            throw error;
                        }
                        if (tagsOf(current).length) continue;
                        await remove('untagged image', label, () => github.request(`DELETE ${path}`, id));
                    }
                } catch (error) {
                    fail('untagged images of', name, error);
                }
            }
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
