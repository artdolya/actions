const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');

function repository(t) {
    const dir = mkdtempSync(join(tmpdir(), 'stamp-test-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '--initial-branch=master');
    git('config', 'user.name', 'Version test');
    git('config', 'user.email', 'test@example.invalid');
    const commit = () => git('-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-m', 'Version fixture');
    commit();
    let invocation = 0;
    function stamp(settings) {
        const output = join(dir, `output-${++invocation}`);
        const env = {
            ...process.env,
            GITHUB_EVENT_NAME: 'pull_request',
            GITHUB_REF: 'refs/pull/3/merge',
            GITHUB_SHA: git('rev-parse', 'HEAD'),
            GITHUB_OUTPUT: output,
            INPUT_BASE_VERSION: '',
            INPUT_PUSH_TAG: 'false',
            INPUT_PR_NUMBER: '3',
            INPUT_SEQUENCE: '4',
            ...settings
        };
        const result = spawnSync(process.execPath, [join(__dirname, 'stamp.js')], { cwd: dir, env, encoding: 'utf8' });
        if (result.error) throw result.error;
        return { status: result.status, stderr: result.stderr, output: existsSync(output) ? readFileSync(output, 'utf8').trim() : '' };
    }
    return { dir, git, commit, stamp };
}

test('PR versions use the latest release reachable from the checked-out base', t => {
    const { git, commit, stamp } = repository(t);
    git('tag', '0.0.40');
    git('switch', '-c', 'other-release');
    commit();
    git('tag', '1.0.0');
    git('switch', 'master');
    for (const event of ['pull_request', 'pull_request_target', 'workflow_run']) {
        assert.deepEqual(stamp({ GITHUB_EVENT_NAME: event }), { status: 0, stderr: '', output: 'version=0.0.40-PR003-04' });
    }
    assert.equal(stamp({ INPUT_BASE_VERSION: '0.0.42', INPUT_PR_NUMBER: '1000', INPUT_SEQUENCE: '100' }).output,
        'version=0.0.42-PR1000-100');
});

test('completed workflow runs require valid PR inputs and cannot push a release tag', t => {
    const { stamp } = repository(t);
    for (const inputs of [{ INPUT_PR_NUMBER: '' }, { INPUT_PR_NUMBER: '0' }, { INPUT_SEQUENCE: 'four' }, { INPUT_PUSH_TAG: 'true' }]) {
        const result = stamp({ GITHUB_EVENT_NAME: 'workflow_run', ...inputs });
        assert.equal(result.status, 1);
        assert.equal(result.output, '');
    }
});

test('without a sequence, a PR starts at 01 and continues after the highest of its own tags', t => {
    const { git, stamp } = repository(t);
    git('tag', '0.0.40');
    const counted = { INPUT_SEQUENCE: '' };
    assert.deepEqual(stamp(counted), { status: 0, stderr: '', output: 'version=0.0.40-PR003-01' });
    // Other pull requests and another version format do not count.
    for (const tag of ['0.0.40-PR003-01', '0.0.40-PR004-07', '0.0.40-PR030-09', '1.1-PR003-50']) {
        git('tag', tag);
    }
    assert.equal(stamp(counted).output, 'version=0.0.40-PR003-02');
    // A tag that the same pull request received on an earlier base version does.
    git('tag', '0.0.39-PR003-08');
    assert.equal(stamp(counted).output, 'version=0.0.40-PR003-09');
    git('tag', '0.0.40-PR003-99');
    for (const event of ['pull_request', 'pull_request_target', 'workflow_run']) {
        assert.equal(stamp({ ...counted, GITHUB_EVENT_NAME: event }).output, 'version=0.0.40-PR003-100');
    }
    assert.equal(stamp({ INPUT_SEQUENCE: '4' }).output, 'version=0.0.40-PR003-04');
});

test('the Actions PR previews the next two-part master tag', t => {
    const { git, commit, stamp } = repository(t);
    git('tag', '1.0');
    git('tag', '50.0.0');
    git('tag', '0.0.1-PR001-01');
    commit();
    const settings = { INPUT_VERSION_FORMAT: 'major.minor', INPUT_PR_BASE: 'next', INPUT_PR_NUMBER: '1', INPUT_SEQUENCE: '1' };
    assert.equal(stamp(settings).output, 'version=1.1-PR001-01');
    const master = { ...settings, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/master' };
    assert.equal(stamp(master).output, 'version=1.1');
    git('tag', '1.1');
    assert.equal(stamp(master).output, 'version=1.1');
    git('tag', '1.9');
    git('tag', '1.10');
    assert.equal(stamp({ ...settings, INPUT_PR_BASE: 'current' }).output, 'version=1.10-PR001-01');
    assert.equal(stamp(settings).output, 'version=1.11-PR001-01');
});

test('custom prefix and widths work for padded and overflowing numbers', t => {
    const { stamp } = repository(t);
    const inputs = { INPUT_BASE_VERSION: '2.5.9', INPUT_PR_PREFIX: 'Review+', INPUT_PR_NUMBER_WIDTH: '1', INPUT_SEQUENCE_WIDTH: '4' };
    assert.equal(stamp(inputs).output, 'version=2.5.9-Review+3-0004');
    assert.equal(stamp({ ...inputs, INPUT_PR_NUMBER: '12345', INPUT_SEQUENCE: '10000' }).output, 'version=2.5.9-Review+12345-10000');
    assert.equal(stamp({ ...inputs, INPUT_PR_PREFIX: '', INPUT_SEQUENCE_WIDTH: '0' }).output, 'version=2.5.9-3-4');
    for (const invalid of [
        { INPUT_VERSION_FORMAT: 'major' }, { INPUT_VERSION_FORMAT: 'major.minor' }, { INPUT_PR_BASE: 'invalid' },
        { INPUT_PR_NUMBER_WIDTH: '-1' }, { INPUT_SEQUENCE_WIDTH: '2.5' }, { INPUT_PR_PREFIX: 'invalid..prefix' }
    ]) {
        assert.equal(stamp({ ...inputs, ...invalid }).status, 1);
    }
});

test('a repository without a release starts at its first version', t => {
    const { git, commit, stamp } = repository(t);
    const next = { INPUT_PR_BASE: 'next' };
    const master = { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/master' };
    const twoPart = { INPUT_VERSION_FORMAT: 'major.minor' };
    // A PR on the next version previews the first release, and the first build on master is that release.
    for (const event of ['pull_request', 'pull_request_target', 'workflow_run']) {
        assert.deepEqual(stamp({ ...next, GITHUB_EVENT_NAME: event }), { status: 0, stderr: '', output: 'version=0.0.1-PR003-04' });
    }
    assert.equal(stamp({ ...next, INPUT_SEQUENCE: '' }).output, 'version=0.0.1-PR003-01');
    for (const event of ['push', 'workflow_dispatch']) {
        assert.deepEqual(stamp({ ...master, GITHUB_EVENT_NAME: event }), { status: 0, stderr: '', output: 'version=0.0.1' });
    }
    assert.equal(stamp({ ...twoPart, ...next }).output, 'version=0.1-PR003-04');
    assert.equal(stamp({ ...twoPart, ...master }).output, 'version=0.1');
    // A PR on the current version has no release to name and keeps the base it always had.
    assert.equal(stamp({}).output, 'version=0.0.1-PR003-04');
    assert.equal(stamp(twoPart).output, 'version=0.0-PR003-04');
    // An explicit base version is a release to count from.
    assert.equal(stamp({ ...next, INPUT_BASE_VERSION: '0.0.1' }).output, 'version=0.0.2-PR003-04');
    assert.equal(stamp({ ...master, INPUT_BASE_VERSION: '0.0.1' }).output, 'version=0.0.2');
    // So is the first release tag: from then on the next version is one step above the latest release.
    git('tag', '0.0.1');
    assert.equal(stamp(next).output, 'version=0.0.2-PR003-04');
    assert.equal(stamp({}).output, 'version=0.0.1-PR003-04');
    commit();
    assert.equal(stamp(master).output, 'version=0.0.2');
});

test('PR tags never set the version of a repository without a release', t => {
    const { git, commit, stamp } = repository(t);
    // Tags of open PRs, left by a version of this action that numbered such a repository from 0.0.2.
    for (const tag of ['0.0.2-PR003-01', '0.0.2-PR003-02', '0.0.2-PR005-01']) {
        git('tag', tag);
    }
    const counted = { INPUT_PR_BASE: 'next', INPUT_SEQUENCE: '' };
    const master = { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/master' };
    // The PR moves to the first version and keeps its own count, so its next tag is a new name.
    assert.equal(stamp(counted).output, 'version=0.0.1-PR003-03');
    assert.equal(stamp(master).output, 'version=0.0.1');
    // To keep counting from 0.0.2 instead, the repository needs the release tag 0.0.1.
    git('tag', '0.0.1');
    assert.equal(stamp(counted).output, 'version=0.0.2-PR003-03');
    commit();
    assert.equal(stamp(master).output, 'version=0.0.2');
});

test('master tagging publishes once and a rerun reuses that commit’s release tag', t => {
    const { dir, git, commit, stamp } = repository(t);
    const origin = join(dir, 'origin.git');
    git('init', '--bare', origin);
    git('remote', 'add', 'origin', origin);
    const settings = { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/master', INPUT_PUSH_TAG: 'true' };
    const first = stamp(settings);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.output, 'version=0.0.1');
    git('fetch', '--tags', 'origin');
    assert.equal(stamp({ ...settings, GITHUB_EVENT_NAME: 'workflow_dispatch' }).output, 'version=0.0.1');
    assert.equal(git('rev-list', '-1', '0.0.1'), git('rev-parse', 'HEAD'));
    // The next commit on master is the second release.
    commit();
    assert.equal(stamp(settings).output, 'version=0.0.2');
    assert.equal(git('ls-remote', '--tags', 'origin', '0.0.2').split(/\s+/)[0], git('rev-parse', 'HEAD'));
    assert.equal(stamp({ ...settings, GITHUB_REF: 'refs/heads/feature' }).status, 1);
});
