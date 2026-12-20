const assert = require('node:assert/strict');
const test = require('node:test');
const cleanupRelease = require('./cleanup-release');
const {parsePullRequestTag, compareVersions} = require('../../version/stamp/tag-format');

const commit = 'f'.repeat(40);
const held = 'a'.repeat(40);
const candidate = '0.0.5-PR006-01';
const open = '0.0.5-PR007-02';
const missing = status => Object.assign(new Error('GitHub refused this request'), {status});
const digest = id => 'sha256:' + String(id).padStart(64, '0');
const image = (id, ...tags) => ({id, name: digest(id), metadata: {container: {tags}}});
const tag = name => ({name, commit: {sha: 'c'.repeat(40)}});
const preview = (tag_name, id = 1) => ({id, tag_name, prerelease: true, draft: false});
const pkg = (...versions) => ({repository: {id: 30}, versions});

function fixture() {
    const world = {
        repository: {id: 30, full_name: 'example/service', owner: {type: 'Organization'}, default_branch: 'main'},
        release: {tag_name: '0.0.5', draft: false, prerelease: false, published_at: '2026-01-02'},
        pulls: {
            5: {state: 'closed', merged: false},
            6: {state: 'closed', merged: true, merge_commit_sha: held},
            7: {state: 'open', merged: false},
            9: {state: 'closed', merged: true, merge_commit_sha: 'b'.repeat(40)}
        },
        packages: {}, tags: [], releases: [], log: [], deleted: [], failures: [], lookups: [], routes: [], rows: []
    };
    const context = {
        repo: {owner: 'example', repo: 'service'},
        eventName: 'release', sha: commit, ref: 'refs/tags/0.0.5',
        payload: {repository: world.repository, action: 'published', release: world.release}
    };
    const core = {
        info: text => world.log.push(text), error: text => world.log.push(text),
        setFailed: text => world.failures.push(text),
        summary: {
            addHeading() { return this; },
            addTable(rows) { world.rows.push(...rows.slice(1)); return this; },
            async write() {}
        }
    };
    const github = {
        async request(route, args) {
            world.routes.push(route);
            const key = `${args.package_type}/${args.package_name}`;
            const target = world.packages[key];
            if (!target) throw missing(404);
            if (!args.package_version_id) return {data: {repository: target.repository}};
            const version = target.versions.find(item => item.id === args.package_version_id);
            if (!version) throw missing(404);
            if (route.startsWith('GET ')) return {data: structuredClone(target.current ?? version)};
            assert.match(route, /^DELETE /);
            if (target.refuse) throw missing(target.refuse);
            target.versions.splice(target.versions.indexOf(version), 1);
            world.deleted.push(`${key} ${version.id}`);
        },
        async paginate(route, args) {
            assert.equal(args.per_page, 100);
            if (route.endsWith('/tags')) return structuredClone(world.tags);
            if (route.endsWith('/releases')) return structuredClone(world.releases);
            return structuredClone(world.packages[`${args.package_type}/${args.package_name}`].versions);
        },
        rest: {
            pulls: {
                async get({pull_number}) {
                    world.lookups.push(pull_number);
                    if (!world.pulls[pull_number]) throw missing(404);
                    return {data: world.pulls[pull_number]};
                }
            },
            repos: {
                async getCommit({ref}) {
                    if (ref === `tags/${world.release.tag_name}`) return {data: {sha: commit}};
                    const item = world.tags.find(t => `tags/${t.name}` === ref);
                    return {data: world.movedTag || item.commit};
                },
                async getReleaseByTag({tag}) {
                    assert.equal(tag, world.release.tag_name);
                    return {data: world.release};
                },
                async compareCommitsWithBasehead({basehead}) {
                    const [base, head] = basehead.split('...');
                    if (head === 'main') {
                        assert.equal(base, commit);
                        return {data: {behind_by: world.outside ? 1 : 0}};
                    }
                    assert.equal(head, commit);
                    return {data: {behind_by: base === held ? 0 : 1}};
                },
                async getRelease({release_id}) {
                    return {data: world.changedRelease || world.releases.find(r => r.id === release_id)};
                },
                async deleteRelease({release_id}) {
                    if (world.releaseRefusal) throw missing(world.releaseRefusal);
                    world.deleted.push(`release ${release_id}`);
                    world.releases = world.releases.filter(r => r.id !== release_id);
                }
            },
            git: {
                async deleteRef({ref}) {
                    world.deleted.push(ref);
                    world.tags = world.tags.filter(t => ref !== `tags/${t.name}`);
                }
            }
        }
    };
    world.api = {github, context, core};
    world.run = (options = {}, version = world.release.tag_name) => cleanupRelease(world.api, version, options);
    world.apply = async (options = {}) => {
        const {fingerprint} = await world.run(options);
        if (!fingerprint) throw new Error('Expected a valid dry run.');
        return world.run({protectedVersions: ['none'], ...options, expectedPlan: fingerprint, dryRun: false});
    };
    world.merge = () => {
        context.eventName = 'pull_request_target';
        Object.assign(context.payload, {action: 'closed', pull_request: {
            number: 6, merged: true, merge_commit_sha: held, base: {repo: world.repository, ref: 'main'}
        }});
    };
    return world;
}

test('parses only exact PR tag shapes and compares versions numerically', () => {
    assert.deepEqual(parsePullRequestTag('10.2.33-PR1234-100'), {base: '10.2.33', number: 1234, sequence: 100n});
    const custom = {versionFormat: 'major.minor', prPrefix: 'review.', prNumberWidth: '1', sequenceWidth: '1'};
    assert.deepEqual(parsePullRequestTag('1.2-review.6-1', custom), {base: '1.2', number: 6, sequence: 1n});
    assert.equal(parsePullRequestTag('1.2-reviewX6-1', custom), null);
    for (const other of ['0.0.5', '0.0.5-PR06-01', '0.0.5-PR0006-01', '0.0.5-PR006-1', '0.0.5-PR006-001',
        '1.2-PR003-04', '0.0.5-pr006-01', 'v0.0.5-PR006-01', '0.0.5-PR006-01-rc', 'latest']) {
        assert.equal(parsePullRequestTag(other), null, other);
    }
    assert.equal(compareVersions('0.0.10', '0.0.9'), 1);
    assert.equal(compareVersions('0.0.5', '0.0.5'), 0);
    assert.equal(compareVersions('2.0.0', '10.0.0'), -1);
});

test('a PR tag never authorizes cleanup, even if another release is available', async () => {
    const w = fixture();
    w.tags.push(tag(candidate));
    assert.deepEqual(await w.run({dryRun: false}, candidate), {removed: [], kept: [], failed: []});
    await assert.rejects(w.run({}, ''), /Give the release version/);
    assert.deepEqual(w.deleted, []);
});

test('stable release must match the event, publication and default branch ancestry', async () => {
    for (const change of [
        w => { w.outside = true; }, w => { w.release.draft = true; }, w => { w.release.prerelease = true; },
        w => { w.release.published_at = null; }, w => { w.api.context.sha = held; },
        w => { w.api.context.payload.action = 'edited'; }, w => { w.api.context.eventName = 'pull_request'; }
    ]) {
        const w = fixture();
        change(w);
        await assert.rejects(w.run());
        assert.deepEqual(w.deleted, []);
    }
});

test('manual cleanup can inspect an existing release only from the default branch', async () => {
    const w = fixture();
    w.api.context.eventName = 'workflow_dispatch';
    w.api.context.sha = held;
    await assert.rejects(w.run(), /default branch/);
    w.api.context.ref = 'refs/heads/main';
    w.tags.push(tag(candidate));
    await w.apply();
    assert.deepEqual(w.deleted, [`tags/${candidate}`]);
});

test('two-part, Git-tag-only repositories clean their just-stamped default branch commit', async () => {
    const w = fixture();
    w.release.tag_name = '1.4';
    w.api.context.eventName = 'push';
    w.api.context.ref = 'refs/heads/main';
    w.tags.push(...['1.3', '1.4', '1.3-PR006-01', '1.4-PR007-01', '1.5-PR006-02', candidate].map(tag));
    await w.apply({versionFormat: 'major.minor'});
    assert.deepEqual(w.deleted, ['tags/1.3-PR006-01']);
    await assert.rejects(w.run({versionFormat: 'major.minor', packages: ['Library']}), /published release/);
});

test('workflow defaults to a read-only plan and reports each proposed change with a reason', async () => {
    const w = fixture();
    w.tags.push(tag(candidate), tag(open));
    w.releases.push(preview(candidate));
    w.packages['nuget/Library'] = pkg({id: 1, name: '0.0.5'}, {id: 2, name: candidate});
    const fingerprint = await cleanupRelease.workflow(w.api, {VERSION: '0.0.5', PACKAGES: 'Library'});
    assert.match(fingerprint, /^[0-9a-f]{64}$/);
    assert.deepEqual(w.deleted, []);
    assert.ok(w.rows.some(([state, kind, name, reason]) => state === 'Would remove' && kind === 'tag' && name === candidate && reason));
    assert.ok(w.rows.some(([state, , name, reason]) => state === 'Kept' && name === open && reason.includes('open')));
    assert.deepEqual(w.lookups, [6, 7]);
});

test('a dispatched audit uses the optional reader only for package metadata and version lists', async () => {
    const w = fixture();
    Object.assign(w.api.context, {eventName: 'workflow_dispatch', ref: 'refs/heads/main', sha: held});
    const calls = [];
    w.api.github.constructor = class Reader {
        constructor(options) {
            assert.deepEqual(options, {auth: 'test-reader', baseUrl: 'https://api.example.test'});
        }
        async request(route, args) {
            assert.equal(route, 'GET /orgs/{owner}/packages/{package_type}/{package_name}');
            calls.push(args.package_name);
            return {data: {repository: {id: 30}}};
        }
        async paginate(route, args) {
            assert.equal(route, 'GET /orgs/{owner}/packages/{package_type}/{package_name}/versions');
            assert.equal(args.per_page, 100);
            return args.package_type === 'nuget' ? [{name: '0.0.5'}, {id: 2, name: candidate}] : [image(3, '0.0.5')];
        }
    };
    w.tags.push(tag(open));
    const env = {DRY_RUN: 'true', PACKAGE_READER: 'test-reader', GITHUB_API_URL: 'https://api.example.test',
        REQUIRE_ARTIFACT: 'true', VERSION: '0.0.5', PACKAGES: 'Library', IMAGES: 'app'};
    await assert.rejects(cleanupRelease.workflow(w.api, {...env, VERSION: candidate}), /stable version/);
    assert.match(await cleanupRelease.workflow(w.api, env), /^[0-9a-f]{64}$/);
    assert.deepEqual(calls, ['app', 'Library']);
    assert.deepEqual(w.lookups, [6, 7]);
    assert.deepEqual(w.routes, []);
    assert.deepEqual(w.deleted, []);
    assert.equal(w.api.packageReader, undefined);
});

test('an unavailable or mismatched reader fails the audit without falling back to repository access', async () => {
    for (const response of [null, {id: 99}, undefined]) {
        const w = fixture();
        w.packages['nuget/Library'] = pkg({name: '0.0.5'});
        w.api.packageReader = {async request() {
            if (response === null) throw missing(403);
            return {data: {repository: response}};
        }};
        const result = await w.run({packages: ['Library']});
        assert.match(result.failed[0].reason, /403|linked to another repository|missing repository link/);
        assert.equal(result.fingerprint, undefined);
        assert.deepEqual(w.routes, []);
    }
});

test('cleanup always uses its own credential for ownership, inventory and deletion', async () => {
    const w = fixture();
    w.packages['nuget/Library'] = pkg({id: 1, name: '0.0.5'}, {id: 2, name: candidate});
    const options = {packages: ['Library']};
    const {fingerprint} = await w.run(options);
    w.api.packageReader = {request: assert.fail, paginate: assert.fail};
    await w.run({...options, dryRun: false, expectedPlan: fingerprint, protectedVersions: ['none']});
    assert.deepEqual(w.deleted, ['nuget/Library 2']);
});

test('read-only reusable audit requires actual publisher output and checks the exact image digest', async () => {
    const w = fixture();
    w.packages['container/app'] = pkg(image(1, '0.0.5'), image(2, candidate));
    const base = {VERSION: '0.0.5', REQUIRE_ARTIFACT: 'true'};
    const run = IMAGES => cleanupRelease.workflow(w.api, {...base, IMAGES});
    await assert.rejects(run('  '), /no artifacts/);
    for (const value of ['ghcr.io/other/app@' + digest(1), 'ghcr.io/example/app:latest', 'ghcr.io/example/app@']) {
        await assert.rejects(run(value), /immutable GHCR/);
    }
    const ref = 'ghcr.io/example/app@';
    assert.match(await run(ref + digest(1)), /^[0-9a-f]{64}$/);
    assert.ok(w.rows.some(([state, kind]) => state === 'Would remove' && kind === 'image'));
    assert.equal(await run(ref + digest(2)), '');
    assert.ok(w.log.some(text => text.includes('published digest')));
    await assert.rejects(run(ref + digest(1) + ' ' + ref + digest(2)), /Conflicting/);
    assert.deepEqual(w.deleted, []);
});

test('closed unmerged PRs are eligible, open, unknown, future or missing merges stay', async () => {
    const w = fixture();
    w.pulls[8] = {state: 'closed'};
    w.pulls[10] = {state: 'closed', merged: true};
    w.tags.push(...['0.0.4-PR005-01', candidate, open, '0.0.5-PR009-01', '0.0.6-PR006-02',
        '0.0.5-PR099-01', '0.0.5-PR008-01', '0.0.5-PR010-01', '0.0.5-PR006-00', '0.0.5-PR000-01'].map(tag));
    const result = await w.apply();
    assert.deepEqual(w.deleted, ['tags/0.0.4-PR005-01', `tags/${candidate}`]);
    assert.equal(result.kept.length, 8);
});

test('removes only wholly eligible tagged digests and reports untagged versions', async () => {
    const w = fixture();
    w.packages['container/web'] = pkg(image(1, '0.0.5'), image(2, candidate, '0.0.5-PR005-03'),
        image(3, candidate, 'latest'), image(4, open, candidate), image(5), image(6, candidate, '0.0.5'));
    const result = await w.apply({images: ['web']});
    assert.deepEqual(w.deleted, ['container/web 2']);
    assert.ok(result.kept.some(x => x.kind === 'untagged images' && x.reason.includes('1 untagged')));
    assert.equal((await w.run({images: ['web']})).removed.length, 0);
});

test('an image that gained a stable alias during deletion is retained', async () => {
    const w = fixture();
    w.packages['container/web'] = pkg(image(1, '0.0.5'), image(2, candidate));
    w.packages['container/web'].current = image(2, candidate, 'stable');
    const report = await w.apply({images: ['web']});
    assert.match(report.failed[0].reason, /aliases changed/);
    assert.deepEqual(w.deleted, []);
});

test('requires explicit reference inventory and protects labels and digests across artifact types', async () => {
    const w = fixture();
    w.packages['container/web'] = pkg(image(1, '0.0.5'), image(2, candidate), image(3, '0.0.5-PR006-02'));
    w.packages['nuget/Library'] = pkg({id: 1, name: '0.0.5'}, {id: 2, name: candidate});
    w.releases.push(preview(candidate));
    w.tags.push(tag(candidate));
    const opts = {images: ['web'], packages: ['Library']};
    await assert.rejects(w.run({...opts, dryRun: false}), /still referenced/);
    for (const input of [['bad'], ['none', candidate]]) {
        await assert.rejects(w.run({...opts, protectedVersions: input}), /Invalid protected/);
    }
    const report = await w.apply({...opts, protectedVersions: [candidate, digest(3)]});
    assert.deepEqual(report.removed, []);
    assert.equal(report.failed.length, 0);
    assert.deepEqual(w.deleted, []);
});

test('rechecks the plan, including IDs, against raced versions and reopened PRs', async () => {
    for (const change of [w => { w.pulls[6].state = 'open'; }, w => { w.packages['nuget/Library'].versions[1].id++; }]) {
        const w = fixture();
        w.packages['nuget/Library'] = pkg({id: 1, name: '0.0.5'}, {id: 2, name: candidate});
        const opts = {packages: ['Library'], protectedVersions: ['none']};
        const {fingerprint} = await w.run(opts);
        change(w);
        const report = await w.run({...opts, dryRun: false, expectedPlan: fingerprint});
        assert.match(report.failed[0].reason, /changed dry-run plan/);
        assert.deepEqual(w.deleted, []);
    }
});

test('preflights all packages before any deletion and fails for missing links or replacements', async () => {
    const w = fixture();
    w.packages['nuget/Library'] = pkg({id: 1, name: '0.0.5'}, {id: 2, name: candidate});
    w.packages['nuget/Elsewhere'] = {repository: {id: 32}, versions: []};
    w.packages['nuget/Unlinked'] = {versions: []};
    w.packages['nuget/Old'] = pkg({id: 3, name: candidate});
    w.tags.push(tag(candidate));
    const report = await w.run({packages: ['Library', 'Absent', 'Elsewhere', 'Unlinked', 'Old'], allowUnlinked: ['Elsewhere']});
    assert.equal(report.failed.length, 4);
    assert.equal(w.failures.length, 1);
    assert.equal(report.fingerprint, undefined);
    assert.equal(report.removed.length, 0);
    assert.deepEqual(w.deleted, []);
});

test('confirmed unlinked packages are explicit, exact and use the correct API scope', async () => {
    const w = fixture();
    w.repository.owner.type = 'User';
    w.packages['nuget/Library'] = {versions: [{id: 1, name: '0.0.5'}, {id: 2, name: candidate}, {id: 3, name: open}]};
    const result = await w.apply({packages: ['Library'], allowUnlinked: ['Library']});
    assert.deepEqual(result.failed, []);
    assert.deepEqual(w.deleted, ['nuget/Library 2']);
    assert.ok(w.routes.every(route => route.includes(' /users/{owner}/packages/')));
});

for (const status of [403, 404]) {
    test(`a refused delete (HTTP ${status}) fails the job and preserves the remaining tags`, async () => {
        const w = fixture();
        w.packages['nuget/Library'] = {...pkg({id: 1, name: '0.0.5'}, {id: 2, name: candidate}), refuse: status};
        w.tags.push(tag(candidate));
        const report = await w.apply({packages: ['Library']});
        assert.ok(report.failed[0].reason.includes(`HTTP ${status}`));
        assert.equal(w.failures.length, 1);
        assert.deepEqual(w.deleted, []);
    });
}

test('removes only drafts and prereleases before their tags and preserves stable releases', async () => {
    const w = fixture();
    const other = '0.0.5-PR006-02';
    const draft = '0.0.5-PR006-03';
    w.tags.push(...[candidate, other, draft, open, '0.0.5'].map(tag));
    w.releases.push(preview(candidate), {...preview(other, 2), prerelease: false},
        {...preview(draft, 3), draft: true, prerelease: false}, preview(open, 4));
    await w.apply();
    assert.deepEqual(w.deleted, ['release 1', 'release 3', `tags/${candidate}`, `tags/${draft}`]);
    assert.equal((await w.run()).removed.length, 0);
});

test('never deletes a tag after its release fails or changes status, or after the tag moves', async () => {
    for (const change of [w => { w.releaseRefusal = 403; }, w => { w.changedRelease = {...preview(candidate), prerelease: false}; },
        w => { w.releases.length = 0; w.movedTag = {sha: held}; }]) {
        const w = fixture();
        w.tags.push(tag(candidate));
        w.releases.push(preview(candidate));
        change(w);
        assert.equal((await w.apply()).failed.length, 1);
        assert.deepEqual(w.deleted, []);
    }
});

test('merge cleanup only handles the merged PR and never touches registry versions', async () => {
    const w = fixture();
    w.merge();
    w.tags.push(tag(candidate), tag(open), tag('0.0.5-PR005-02'));
    w.releases.push(preview(candidate));
    await assert.rejects(w.run({merge: true, images: ['web']}), /after a successful stable release/);
    await w.apply({merge: true, releases: true});
    assert.deepEqual(w.deleted, ['release 1', `tags/${candidate}`]);
    assert.equal(w.routes.length, 0);
    w.api.context.payload.pull_request.merged = false;
    await assert.rejects(w.run({merge: true}), /Expected a merged/);
});

test('merge cleanup preserves tags that back retained releases', async () => {
    const w = fixture();
    w.merge();
    w.tags.push(tag(candidate), tag('0.0.5-PR006-02'));
    w.releases.push(preview(candidate));
    await w.apply({merge: true, releases: false});
    assert.deepEqual(w.deleted, ['tags/0.0.5-PR006-02']);
});
