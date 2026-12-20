const {createHash} = require('node:crypto');
const {releasePattern, parsePullRequestTag, compareVersions} = require('../../version/stamp/tag-format');

const words = value => (value || '').split(/\s+/).filter(Boolean);
const sha = value => /^[0-9a-f]{40}$/.test(value);
const digest = value => /^sha256:[0-9a-f]{64}$/.test(value);
const sameTags = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const escape = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function protectedVersions(versions, options) {
    const protectedNames = new Set();
    for (const item of versions) {
        if (item === 'none' && versions.length === 1) continue;
        if (!digest(item) && !parsePullRequestTag(item, options)) throw new Error(`Invalid protected version: ${item}`);
        protectedNames.add(item.toLowerCase());
    }
    return protectedNames;
}

async function stableCommit({github, context}, version, packageCount) {
    const {repo, payload, eventName, ref} = context;
    const branch = payload.repository.default_branch;
    const {data: commit} = await github.rest.repos.getCommit({...repo, ref: `tags/${version}`});
    if (!sha(commit.sha) || !branch) throw new Error('Missing release commit or default branch.');
    const {data} = await github.rest.repos.compareCommitsWithBasehead({...repo, basehead: `${commit.sha}...${branch}`});
    if (data.behind_by !== 0) throw new Error(`The release commit is outside ${branch}.`);

    // A repository that only publishes Git tags can clean its own tags immediately after stamping.
    if (['push', 'workflow_dispatch'].includes(eventName) && ref === `refs/heads/${branch}` &&
        context.sha === commit.sha && packageCount === 0) return commit.sha;
    if (eventName === 'release') {
        if (payload.action !== 'published' || payload.release?.tag_name !== version ||
            payload.release.draft !== false || payload.release.prerelease !== false || context.sha !== commit.sha) {
            throw new Error('The published release event does not match this stable tag.');
        }
    } else if (eventName !== 'workflow_dispatch' || ref !== `refs/heads/${branch}`) {
        throw new Error('Use a published release or dispatch from the default branch.');
    }
    const {data: release} = await github.rest.repos.getReleaseByTag({...repo, tag: version});
    if (release.tag_name !== version || release.draft !== false || release.prerelease !== false || !release.published_at) {
        throw new Error('A published stable release is required.');
    }
    return commit.sha;
}

async function cleanupRelease(api, version, options = {}) {
    const {github, context, core} = api;
    const {repo, payload} = context;
    const {repository} = payload;
    const dryRun = options.dryRun !== false;
    const report = {removed: [], kept: [], failed: []};
    const candidates = [];
    const published = new Map();
    const images = new Set();
    for (const value of options.images || []) {
        const ref = /^ghcr\.io\/([^/]+)\/([a-z0-9._-]+)@(sha256:[0-9a-f]{64})$/.exec(value);
        if (ref && ref[1].toLowerCase() === repo.owner.toLowerCase()) {
            if (published.has(ref[2]) && published.get(ref[2]) !== ref[3]) throw new Error('Conflicting published digests.');
            published.set(ref[2], ref[3]);
            images.add(ref[2]);
        } else if (/^[A-Za-z0-9._-]+$/.test(value)) {
            images.add(value);
        } else {
            throw new Error('Expected an image name or an immutable GHCR reference owned by the caller.');
        }
    }
    const packages = new Set(options.packages || []);
    const count = images.size + packages.size;
    if (options.requireArtifact && !count) throw new Error('The publisher returned no artifacts to audit.');
    const merged = options.merge === true;
    const protectedNames = protectedVersions(options.protectedVersions || [], options);
    const protectedName = name => protectedNames.has(name.toLowerCase());
    const pulls = new Map();
    let commit;
    let title;
    const keep = (kind, name, reason) => report.kept.push({kind, name, reason});
    const fail = (kind, name, error) => {
        const reason = error.status ? `${error.message} (HTTP ${error.status})` : error.message;
        report.failed.push({kind, name, reason});
        core.error(`${kind} ${name}: ${reason}`);
    };
    const plan = (kind, name, key, remove) => candidates.push({kind, name, key, remove});

    if (merged) {
        const pr = payload.pull_request;
        if (context.eventName !== 'pull_request_target' || payload.action !== 'closed' || pr?.merged !== true ||
            !Number.isSafeInteger(pr.number) || pr.base?.ref !== repository.default_branch ||
            pr.base?.repo?.id !== repository.id || !sha(pr.merge_commit_sha)) {
            throw new Error('Expected a merged pull request into the default branch.');
        }
        if (count) throw new Error('Clean images and packages only after a successful stable release.');
        commit = pr.merge_commit_sha;
        title = `Merged pull request #${pr.number}`;
    } else {
        if (!version) throw new Error('Give the release version that was just published.');
        if (!releasePattern(options.versionFormat).test(version)) {
            core.info(`${version} is not a release version. Nothing is removed.`);
            return report;
        }
        if (!dryRun && count && !options.protectedVersions?.length) {
            throw new Error('Supply the versions still referenced by branches or deployments, or explicitly confirm none.');
        }
        commit = await stableCommit(api, version, count);
        title = `Release ${version}`;
    }

    async function pullRequest(number) {
        let pr;
        try {
            ({data: pr} = await github.rest.pulls.get({...repo, pull_number: number}));
        } catch (error) {
            if (error.status === 404) return `unknown pull request #${number}`;
            throw error;
        }
        if (pr.state !== 'closed') return `pull request #${number} is open or its state is unknown`;
        if (pr.merged === false) return;
        if (pr.merged !== true || !sha(pr.merge_commit_sha)) return `unknown merge status of #${number}`;
        const {data} = await github.rest.repos.compareCommitsWithBasehead({
            ...repo, basehead: `${pr.merge_commit_sha}...${commit}`
        });
        if (data.behind_by !== 0) return `${version} does not contain the merge of #${number}`;
    }

    // undefined means eligible. Non-PR names and ambiguous metadata must always keep the artifact.
    async function keepReason(name) {
        const parsed = parsePullRequestTag(name, options);
        if (!parsed || !Number.isSafeInteger(parsed.number) || parsed.number < 1 || parsed.sequence < 1n) return 'outside the PR naming scheme';
        if (protectedName(name)) return 'referenced by a branch or deployment';
        if (merged) return parsed.number === payload.pull_request.number ? undefined : 'another pull request';
        if (compareVersions(parsed.base, version) > 0) return `candidate for a later release (${parsed.base})`;
        if (!pulls.has(parsed.number)) pulls.set(parsed.number, pullRequest(parsed.number));
        return pulls.get(parsed.number);
    }

    async function inspectPackage(type, name) {
        const reader = dryRun && api.packageReader ? api.packageReader : github;
        const image = type === 'container';
        const kind = image ? 'image' : 'package';
        const scope = repository.owner.type === 'Organization' ? 'orgs' : 'users';
        const path = `/${scope}/{owner}/packages/{package_type}/{package_name}`;
        const versionPath = `${path}/versions/{package_version_id}`;
        const args = {owner: repo.owner, package_type: type, package_name: name};
        async function verifyOwner() {
            const {data} = await reader.request(`GET ${path}`, args);
            if (data.repository?.id === repository.id && repository.id) return;
            if (!data.repository && options.allowUnlinked?.includes(name)) return;
            throw new Error(data.repository ? 'linked to another repository' : 'missing repository link');
        }
        await verifyOwner();
        const versions = await reader.paginate(`GET ${path}/versions`, {...args, per_page: 100});
        const namesOf = row => {
            const names = image ? row.metadata?.container?.tags : [row.name];
            if (!Array.isArray(names) || names.some(tag => typeof tag !== 'string' || !tag)) {
                throw new Error('missing package version metadata');
            }
            return names;
        };
        const stable = versions.find(row => namesOf(row).includes(version));
        if (!stable) throw new Error(`missing stable replacement ${version}`);
        if (image && published.has(name) && published.get(name) !== stable.name) {
            throw new Error('stable image tag no longer points at the published digest');
        }
        let untagged = 0;
        for (const row of versions) {
            const names = namesOf(row);
            if (!names.length) { untagged++; continue; }
            if (image && !digest(row.name)) throw new Error('missing image digest');
            const label = image ? `${name}:${names.join(',')}` : `${name} ${row.name}`;
            const reasons = await Promise.all(names.map(keepReason));
            const reason = image && protectedName(row.name) ? 'referenced image digest' : reasons.find(Boolean);
            if (reason) {
                keep(kind, label, reason);
                continue;
            }
            const id = {...args, package_version_id: row.id};
            plan(kind, label, [type, name, row.id, row.name, [...names].sort()], async () => {
                // Deleting a digest would remove every alias on it, including a newly added stable tag.
                await verifyOwner();
                const {data} = await github.request(`GET ${versionPath}`, id);
                if (data.id !== row.id || row.name !== data.name || !sameTags(namesOf(data), names)) {
                    throw new Error('version or aliases changed while cleaning');
                }
                await github.request(`DELETE ${versionPath}`, id);
            });
        }
        if (untagged) keep('untagged images', name, `${untagged} untagged versions are outside PR cleanup`);
    }

    async function inspectRefs() {
        const list = route => github.paginate(`GET /repos/{owner}/{repo}/${route}`, {...repo, per_page: 100});
        const releases = await list('releases');
        const tags = await list('tags');
        const blocked = new Set();
        const matches = name => {
            const parsed = parsePullRequestTag(name, options);
            return parsed && (!merged || parsed.number === payload.pull_request.number);
        };
        const temporary = release => release.prerelease === true || release.draft === true;
        for (const release of releases) {
            if (!matches(release.tag_name)) continue;
            if (!temporary(release) || options.releases === false) blocked.add(release.tag_name);
        }
        const reasonForRef = name => blocked.has(name) ? 'a retained release uses this tag' : keepReason(name);
        for (const release of releases) {
            const name = release.tag_name;
            if (!matches(name)) continue;
            const reason = await reasonForRef(name);
            if (reason) keep('release', name, reason);
            else plan('release', name, [release.id, name], async () => {
                const args = {...repo, release_id: release.id};
                const {data} = await github.rest.repos.getRelease(args);
                if (data.tag_name !== name || !temporary(data)) throw new Error('release changed while cleaning');
                await github.rest.repos.deleteRelease(args);
            });
        }
        for (const tag of tags) {
            if (!matches(tag.name)) continue;
            const reason = await reasonForRef(tag.name);
            if (reason) keep('tag', tag.name, reason);
            else plan('tag', tag.name, [tag.name, tag.commit.sha], async () => {
                const ref = `tags/${tag.name}`;
                const {data} = await github.rest.repos.getCommit({...repo, ref});
                if (!sha(tag.commit.sha) || data.sha !== tag.commit.sha) throw new Error('tag moved while cleaning');
                await github.rest.git.deleteRef({...repo, ref});
            });
        }
    }

    // Complete the inventory before deleting anything. The read-only job and write job must agree.
    for (const [type, names] of [['container', images], ['nuget', packages]]) {
        for (const name of names) {
            try { await inspectPackage(type, name); }
            catch (error) { fail(type, name, error); }
        }
    }
    if (options.tags !== false) {
        try { await inspectRefs(); }
        catch (error) { fail('repository', repository.full_name, error); }
    }
    const keys = candidates.map(({kind, key}) => JSON.stringify([kind, key])).sort();
    const fingerprint = createHash('sha256').update(JSON.stringify([repository.id, commit, version, keys])).digest('hex');
    if (!dryRun && options.expectedPlan !== fingerprint) fail('plan', title, new Error('missing or changed dry-run plan'));
    for (const {kind, name, remove} of candidates) {
        if (report.failed.length) {
            keep(kind, name, 'cleanup halted after a failed check');
            continue;
        }
        try {
            if (!dryRun) await remove();
            report.removed.push({kind, name, reason: merged ? 'merged PR' : 'closed PR replaced by this release'});
        } catch (error) {
            fail(kind, name, error);
        }
    }
    const outcome = dryRun ? 'Would remove' : 'Removed';
    core.info(`${title}: ${outcome} ${report.removed.length}, kept ${report.kept.length}, failed ${report.failed.length}.`);
    if (core.summary) {
        const rows = (entries, state) => entries.map(({kind, name, reason}) => [state, kind, name, reason].map(escape));
        await core.summary.addHeading(`${title} — ${dryRun ? 'dry run' : 'cleanup'}`, 3)
            .addTable([
                ['Outcome', 'Kind', 'Name', 'Reason'].map(data => ({data, header: true})),
                ...rows(report.failed, 'Failed'), ...rows(report.removed, outcome), ...rows(report.kept, 'Kept')
            ]).write();
    }
    if (report.failed.length) core.setFailed(`${title} cleanup failed. See the job summary.`);
    else report.fingerprint = fingerprint;
    return report;
}

module.exports = cleanupRelease;
module.exports.workflow = async function workflow(api, env) {
    if (env.DRY_RUN === 'true' && env.PACKAGE_READER) {
        // github-script supplies an authenticated Octokit instance with the pagination plugin.
        // Give package reads their own client without changing the repository client's auth.
        const Octokit = api.github.constructor;
        const packageReader = new Octokit({auth: env.PACKAGE_READER, baseUrl: env.GITHUB_API_URL});
        api = {...api, packageReader};
    }
    if (api.context.eventName === 'workflow_dispatch' && env.REQUIRE_ARTIFACT === 'true' &&
        !releasePattern(env.VERSION_FORMAT).test(env.VERSION)) {
        throw new Error('Manual audits require a stable version.');
    }
    const result = await cleanupRelease(api, env.VERSION, {
        requireArtifact: env.REQUIRE_ARTIFACT === 'true',
        images: words(env.IMAGES), packages: words(env.PACKAGES), allowUnlinked: words(env.ALLOW_UNLINKED),
        protectedVersions: words(env.PROTECTED_VERSIONS), merge: env.MERGE === 'true',
        releases: env.RELEASES !== 'false', tags: env.TAGS !== 'false', dryRun: env.DRY_RUN !== 'false',
        expectedPlan: env.EXPECTED_PLAN, versionFormat: env.VERSION_FORMAT, prPrefix: env.PR_PREFIX,
        prNumberWidth: env.PR_NUMBER_WIDTH, sequenceWidth: env.SEQUENCE_WIDTH
    });
    return result.fingerprint || '';
};
