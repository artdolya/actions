const assert = require('node:assert/strict');
const test = require('node:test');
const cleanupRelease = require('./cleanup-release');
const { parsePullRequestTag, compareVersions } = require('../../version/stamp/tag-format');

const notFound = () => Object.assign(new Error('Not Found'), {status: 404});

// A repository at release 0.0.5 with these pull requests:
//   #5 closed without a merge, #6 merged and held by the release, #7 open, #9 merged after the release.
function fixture({ownerType = 'Organization', summary} = {}) {
    const repository = {id: 30, full_name: 'example/service', owner: {type: ownerType}};
    const world = {
        pulls: {
            5: {state: 'closed', merged: false, merge_commit_sha: 'e'.repeat(40)},
            6: {state: 'closed', merged: true, merge_commit_sha: 'a'.repeat(40)},
            7: {state: 'open', merged: false, merge_commit_sha: null},
            9: {state: 'closed', merged: true, merge_commit_sha: 'b'.repeat(40)}
        },
        held: new Set(['a'.repeat(40)]),
        packages: {},
        releases: [],
        tags: []
    };
    const deleted = [];
    const routes = [];
    const lookups = [];
    const log = {info: [], error: [], failed: []};
    const shape = (type, version) => type === 'container'
        ? {id: version.id, name: 'sha256:' + version.id, metadata: {container: {tags: [...version.tags]}}}
        : {id: version.id, name: version.name};
    const github = {
        async request(route, args) {
            routes.push(route);
            const key = `${args.package_type}/${args.package_name}`;
            const found = world.packages[key];
            if (!found) throw notFound();
            if (route.endsWith('{package_name}')) return {data: {repository: found.repository}};
            const version = found.versions.find(each => each.id === args.package_version_id);
            if (!version) throw notFound();
            if (route.startsWith('GET ')) return {data: shape(args.package_type, version)};
            if (found.refuse) throw Object.assign(new Error(found.refuse), {status: 403});
            found.versions.splice(found.versions.indexOf(version), 1);
            deleted.push(`${key} ${version.name ?? version.tags.join(',')}`);
            return {};
        },
        async paginate(route, args) {
            routes.push(route);
            if (route.endsWith('/releases')) return world.releases.map(each => ({...each}));
            if (route.endsWith('/tags')) return world.tags.map(name => ({name}));
            const found = world.packages[`${args.package_type}/${args.package_name}`];
            return (found.listed ?? found.versions).map(each => shape(args.package_type, each));
        },
        rest: {
            pulls: {
                async get({pull_number}) {
                    lookups.push(pull_number);
                    if (!world.pulls[pull_number]) throw notFound();
                    return {data: world.pulls[pull_number]};
                }
            },
            repos: {
                async compareCommitsWithBasehead({basehead}) {
                    const [merge, release] = basehead.split('...');
                    assert.equal(release, '0.0.5');
                    return {data: {behind_by: world.held.has(merge) ? 0 : 3}};
                },
                async deleteRelease({release_id}) {
                    deleted.push(`release ${world.releases.find(each => each.id === release_id).tag_name}`);
                }
            },
            git: {
                async deleteRef({ref}) {
                    deleted.push(`ref ${ref}`);
                }
            }
        }
    };
    const core = {
        info: message => log.info.push(message),
        error: message => log.error.push(message),
        setFailed: message => log.failed.push(message),
        summary
    };
    const context = {repo: {owner: 'example', repo: 'service'}, payload: {repository}};
    const linked = versions => ({repository: {id: 30, full_name: 'example/service'}, versions});
    const run = (options = {}, version = '0.0.5') => cleanupRelease({github, context, core}, version, options);
    return {world, deleted, routes, lookups, log, linked, run};
}

const names = entries => entries.map(each => each.name);

test('reads a pull request tag and rejects other names', () => {
    assert.deepEqual(parsePullRequestTag('0.0.5-PR006-01'), {base: '0.0.5', number: 6, sequence: 1n});
    assert.deepEqual(parsePullRequestTag('10.2.33-PR1234-100'), {base: '10.2.33', number: 1234, sequence: 100n});
    assert.deepEqual(parsePullRequestTag('1.2-PR003-04', {versionFormat: 'major.minor'}), {base: '1.2', number: 3, sequence: 4n});
    assert.deepEqual(parsePullRequestTag('0.0.5-pull.6-1', {prPrefix: 'pull.', prNumberWidth: '1', sequenceWidth: '1'}),
        {base: '0.0.5', number: 6, sequence: 1n});
    for (const other of ['0.0.5', '0.0.5-PR06-01', '0.0.5-PR0006-01', '0.0.5-PR006-1', '0.0.5-PR006-001', '1.2-PR003-04',
        '0.0.5-pr006-01', 'v0.0.5-PR006-01', '0.0.5-PR006-01-rc', 'latest']) {
        assert.equal(parsePullRequestTag(other), null, other);
    }
    assert.equal(parsePullRequestTag('0.0.5-pullx6-1', {prPrefix: 'pull.', prNumberWidth: '1', sequenceWidth: '1'}), null);
});

test('orders release versions by their numbers', () => {
    assert.equal(compareVersions('0.0.10', '0.0.9'), 1);
    assert.equal(compareVersions('0.0.5', '0.0.5'), 0);
    assert.equal(compareVersions('0.9', '1.0'), -1);
    assert.equal(compareVersions('2.0.0', '10.0.0'), -1);
});

test('a pull request version is not a release, so nothing is looked up or removed', async () => {
    const {run, world, deleted, routes, linked} = fixture();
    world.packages['container/service'] = linked([{id: 1, tags: ['0.0.5-PR006-01']}]);
    world.tags.push('0.0.5-PR006-01');
    const report = await run({images: ['service']}, '0.0.5-PR006-02');
    assert.deepEqual(report, {removed: [], kept: [], failed: []});
    assert.deepEqual(deleted, []);
    assert.deepEqual(routes, []);
});

test('a missing version is the caller\'s mistake', async () => {
    const {run, routes} = fixture();
    await assert.rejects(run({}, ''), /Give the release version/);
    assert.deepEqual(routes, []);
});

test('removes the images that the release replaces and keeps every other one', async () => {
    const {run, world, deleted, lookups, log, linked} = fixture();
    world.packages['container/service'] = linked([
        {id: 1, tags: ['0.0.5-PR006-01', '0.0.5-PR006-02']},
        {id: 2, tags: ['0.0.5']},
        {id: 3, tags: ['0.0.5-PR006-03', '0.0.5']},
        {id: 4, tags: ['0.0.5-PR007-01']},
        {id: 5, tags: ['0.0.6-PR008-01']},
        {id: 6, tags: ['0.0.4-PR005-01']},
        {id: 7, tags: ['0.0.5-PR009-01']},
        {id: 8, tags: []},
        {id: 9, tags: ['0.0.5-PR099-01']},
        {id: 10, tags: ['latest', 'stable']}
    ]);
    const report = await run({images: ['service'], tags: false});

    assert.deepEqual(deleted, ['container/service 0.0.5-PR006-01,0.0.5-PR006-02', 'container/service 0.0.4-PR005-01']);
    assert.deepEqual(names(report.removed), ['service:0.0.5-PR006-01,0.0.5-PR006-02', 'service:0.0.4-PR005-01']);
    assert.deepEqual(report.kept.map(each => [each.name, each.reason]), [
        ['service:0.0.5-PR006-03,0.0.5', "the tag 0.0.5 is not a pull request's"],
        ['service:0.0.5-PR007-01', 'pull request #7 is open'],
        ['service:0.0.6-PR008-01', 'it is a candidate for 0.0.6, which comes after 0.0.5'],
        ['service:0.0.5-PR009-01', '0.0.5 does not hold the merge of pull request #9'],
        ['service:0.0.5-PR099-01', 'this repository has no pull request #99']
    ]);
    assert.deepEqual(report.failed, []);
    assert.deepEqual(log.failed, []);
    // A later release's candidate needs no lookup, and each pull request is looked up once.
    assert.deepEqual([...lookups].sort((a, b) => a - b), [5, 6, 7, 9, 99]);
    assert.ok(log.info.includes('Untagged versions of service that were not examined: 1.'));
});

test('reads an image again before removing it, because removing a digest removes all of its tags', async () => {
    const {run, world, deleted, linked} = fixture();
    world.packages['container/service'] = linked([{id: 1, tags: ['0.0.5-PR006-04', 'latest']}, {id: 2, tags: ['0.0.5-PR006-05']}]);
    // The list is older than the registry: one digest gained a tag, and another is already gone.
    world.packages['container/service'].listed = [{id: 1, tags: ['0.0.5-PR006-04']}, {id: 3, tags: ['0.0.5-PR006-06']}];
    const report = await run({images: ['service'], tags: false});
    assert.deepEqual(deleted, []);
    assert.deepEqual(report.kept.map(each => each.reason), ["the tag latest is not a pull request's"]);
    assert.deepEqual(report.failed, []);
});

test('removes the package versions that the release replaces', async () => {
    const {run, world, deleted, linked} = fixture();
    world.packages['nuget/Library.Contracts'] = linked([
        {id: 1, name: '0.0.5'}, {id: 2, name: '0.0.4'}, {id: 3, name: '0.0.5-PR006-01'}, {id: 4, name: '0.0.5-PR007-01'},
        {id: 5, name: '0.0.6-PR008-01'}, {id: 6, name: '0.0.4-PR005-02'}, {id: 7, name: '0.0.5-beta.1'}
    ]);
    const report = await run({packages: ['Library.Contracts'], tags: false});
    assert.deepEqual(deleted, ['nuget/Library.Contracts 0.0.5-PR006-01', 'nuget/Library.Contracts 0.0.4-PR005-02']);
    assert.deepEqual(names(report.kept), ['Library.Contracts 0.0.5-PR007-01', 'Library.Contracts 0.0.6-PR008-01']);
    assert.deepEqual(world.packages['nuget/Library.Contracts'].versions.map(each => each.name),
        ['0.0.5', '0.0.4', '0.0.5-PR007-01', '0.0.6-PR008-01', '0.0.5-beta.1']);
});

test('removes a closed pull request\'s releases before its tags, and leaves the tags alone on request', async () => {
    const {run, world, deleted} = fixture();
    world.releases.push({id: 1, tag_name: '0.0.5-PR006-01'}, {id: 2, tag_name: '0.0.5'}, {id: 3, tag_name: '0.0.5-PR007-01'});
    world.tags.push('0.0.5', '0.0.5-PR006-01', '0.0.5-PR006-02', '0.0.5-PR007-01', '0.0.4-PR005-01', 'nightly');
    const report = await run();
    assert.deepEqual(deleted, ['release 0.0.5-PR006-01', 'ref tags/0.0.5-PR006-01', 'ref tags/0.0.5-PR006-02', 'ref tags/0.0.4-PR005-01']);
    assert.deepEqual(report.kept.map(each => `${each.kind} ${each.name}`), ['release 0.0.5-PR007-01', 'tag 0.0.5-PR007-01']);

    const untouched = fixture();
    untouched.world.tags.push('0.0.5-PR006-01');
    untouched.world.releases.push({id: 1, tag_name: '0.0.5-PR006-01'});
    assert.deepEqual(await untouched.run({tags: false}), {removed: [], kept: [], failed: []});
    assert.deepEqual(untouched.deleted, []);
    assert.deepEqual(untouched.routes, []);
});

test('fails for a package that is absent, linked elsewhere or protected, and still cleans the others', async () => {
    const {run, world, deleted, log, linked} = fixture();
    world.packages['container/elsewhere'] = {repository: {id: 31, full_name: 'example/other'}, versions: [{id: 1, tags: ['0.0.5-PR006-01']}]};
    world.packages['container/unlinked'] = {versions: [{id: 1, tags: ['0.0.5-PR006-01']}]};
    world.packages['container/protected'] = {...linked([{id: 1, tags: ['0.0.5-PR006-01']}]), refuse: 'Package admin access is required'};
    world.packages['nuget/Library'] = linked([{id: 1, name: '0.0.5-PR006-01'}]);
    const report = await run({images: ['absent', 'elsewhere', 'unlinked', 'protected'], packages: ['Library'], tags: false});

    assert.deepEqual(deleted, ['nuget/Library 0.0.5-PR006-01']);
    assert.deepEqual(report.failed.map(each => `${each.kind} ${each.name}: ${each.reason}`), [
        'images of absent: the container package absent is absent, or this workflow may not read it',
        'images of elsewhere: the container package elsewhere is linked to example/other, not to example/service',
        'images of unlinked: the container package unlinked is linked to no repository, not to example/service',
        'image protected:0.0.5-PR006-01: Package admin access is required (HTTP 403)'
    ]);
    assert.equal(log.error.length, 4);
    assert.deepEqual(log.failed, ['The cleanup after release 0.0.5 is not complete. Failures: 4.']);
});

test('a dry run reports the same removals and removes nothing', async () => {
    const {run, world, deleted, log, linked} = fixture();
    world.packages['container/service'] = linked([{id: 1, tags: ['0.0.5-PR006-01']}]);
    world.packages['nuget/Library'] = linked([{id: 1, name: '0.0.5-PR006-01'}]);
    world.releases.push({id: 1, tag_name: '0.0.5-PR006-01'});
    world.tags.push('0.0.5-PR006-01');
    const report = await run({images: ['service'], packages: ['Library'], dryRun: true});
    assert.deepEqual(deleted, []);
    assert.deepEqual(report.removed.map(each => `${each.kind} ${each.name}`),
        ['image service:0.0.5-PR006-01', 'package Library 0.0.5-PR006-01', 'release 0.0.5-PR006-01', 'tag 0.0.5-PR006-01']);
    assert.ok(log.info.includes('Would remove package Library 0.0.5-PR006-01.'));
    assert.ok(log.info.includes('Release 0.0.5: would remove 4, kept 0, failed 0.'));
});

test('looks packages up under the user for a repository that a user owns', async () => {
    const organization = fixture();
    organization.world.packages['container/service'] = organization.linked([{id: 1, tags: ['0.0.5-PR006-01']}]);
    await organization.run({images: ['service'], tags: false});
    assert.ok(organization.routes.every(route => route.includes(' /orgs/{owner}/packages/')));

    const user = fixture({ownerType: 'User'});
    user.world.packages['container/service'] = user.linked([{id: 1, tags: ['0.0.5-PR006-01']}]);
    await user.run({images: ['service'], tags: false});
    assert.ok(user.routes.every(route => route.includes(' /users/{owner}/packages/')));
    assert.deepEqual(user.deleted, ['container/service 0.0.5-PR006-01']);
});

test('writes a job summary of what was removed, kept and failed', async () => {
    const written = [];
    const summary = {
        addHeading(text) { written.push(text); return this; },
        addTable(rows) { written.push(...rows.slice(1).map(row => row.join(' | '))); return this; },
        async write() { written.push('written'); }
    };
    const {run, world, linked} = fixture({summary});
    world.packages['nuget/Library'] = linked([{id: 1, name: '0.0.5-PR006-01'}, {id: 2, name: '0.0.5-PR007-01'}]);
    await run({packages: ['Library'], tags: false});
    assert.deepEqual(written, [
        'Pull request artifacts after release 0.0.5',
        'Removed | package | Library 0.0.5-PR006-01 | ',
        'Kept | package | Library 0.0.5-PR007-01 | pull request #7 is open',
        'written'
    ]);
});
