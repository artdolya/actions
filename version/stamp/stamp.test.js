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
    for (const inputs of [{ INPUT_PR_NUMBER: '' }, { INPUT_PR_NUMBER: '0' }, { INPUT_SEQUENCE: '' }, { INPUT_PUSH_TAG: 'true' }]) {
        const result = stamp({ GITHUB_EVENT_NAME: 'workflow_run', ...inputs });
        assert.equal(result.status, 1);
        assert.equal(result.output, '');
    }
});

test('master tagging publishes once and a rerun reuses that commit’s release tag', t => {
    const { dir, git, stamp } = repository(t);
    const origin = join(dir, 'origin.git');
    git('init', '--bare', origin);
    git('remote', 'add', 'origin', origin);
    const settings = { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/master', INPUT_PUSH_TAG: 'true' };
    const first = stamp(settings);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.output, 'version=0.0.2');
    git('fetch', '--tags', 'origin');
    assert.equal(stamp({ ...settings, GITHUB_EVENT_NAME: 'workflow_dispatch' }).output, 'version=0.0.2');
    assert.equal(git('rev-list', '-1', '0.0.2'), git('rev-parse', 'HEAD'));
    assert.equal(stamp({ ...settings, GITHUB_REF: 'refs/heads/feature' }).status, 1);
});
