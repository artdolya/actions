const assert = require('node:assert/strict');
const test = require('node:test');
const tagPullRequest = require('./tag-pr');

function fixture() {
    const repository = {id: 30, default_branch: 'master'};
    const pr = {
        number: 12,
        state: 'open',
        base: {ref: 'master', repo: repository},
        head: {ref: 'feature/test', repo: repository, sha: 'a'.repeat(40)}
    };
    const workflow_run = {
        head_sha: pr.head.sha, head_branch: pr.head.ref, pull_requests: [structuredClone(pr)]
    };
    const payload = {repository, workflow_run};
    const repo = {owner: 'example', repo: 'library'};
    const tags = [];
    const writes = [];
    const github = {
        paginate: async () => tags,
        rest: {
            repos: {listTags() {}},
            pulls: {get: async () => ({data: pr})},
            git: {createRef: async ref => writes.push(ref)}
        }
    };
    const version = '0.0.40-PR012-12';
    const run = () => tagPullRequest({github, context: {repo, payload}, core: {info() {}}}, version);
    return {pr, payload, tags, writes, version, run};
}

test('tags a validated open PR and returns its version', async () => {
    const {run, pr, version, writes} = fixture();
    assert.equal(await run(), version);
    assert.deepEqual(writes, [{owner: 'example', repo: 'library', ref: `refs/tags/${version}`, sha: pr.head.sha}]);
});

test('reuses the newest matching tag on a rerun', async () => {
    const {run, pr, tags, writes} = fixture();
    const commit = {sha: pr.head.sha};
    tags.push({name: '0.0.40-PR012-99', commit}, {name: '0.0.40-PR013-200', commit},
        {name: '0.0.40-PR012-100', commit}, {name: '0.0.40-PR012-101', commit: {sha: 'b'.repeat(40)}});
    assert.equal(await run(), '0.0.40-PR012-100');
    assert.deepEqual(writes, []);
});

test('skips builds for closed, retargeted, superseded or forked PRs', async () => {
    for (const change of [
        ({pr}) => { pr.state = 'closed'; },
        ({pr}) => { pr.base.ref = 'release'; },
        ({pr}) => { pr.head.sha = 'b'.repeat(40); },
        ({payload}) => { payload.workflow_run.head_branch = 'different-branch'; },
        ({payload, pr}) => {
            pr.head.repo = {id: 31};
            payload.workflow_run.pull_requests[0].head.repo = {id: 31};
        }
    ]) {
        const fixtureData = fixture();
        change(fixtureData);
        assert.equal(await fixtureData.run(), '');
        assert.deepEqual(fixtureData.writes, []);
    }
});

test('a direct PR event still tags the open head reported by GitHub', async () => {
    const {pr, payload, run, version} = fixture();
    pr.head.repo = {id: 31};
    payload.pull_request = structuredClone(pr);
    delete payload.workflow_run;
    assert.equal(await run(), version);
});
