const { appendFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');

const { releasePattern, nextVersion, formatPullRequestTag, nextPullRequestSequence } = require('./tag-format');

function listTags(...filters) {
    const tags = execFileSync('git', ['tag', '--list', '--sort=-version:refname', ...filters], { encoding: 'utf8' });
    return tags.split(/\r?\n/);
}

function latestRelease(pattern, ...filters) {
    return listTags(...filters).find(tag => pattern.test(tag));
}

function serviceVersion() {
    const explicitBase = process.env.INPUT_BASE_VERSION;
    const versionFormat = process.env.INPUT_VERSION_FORMAT ?? 'major.minor.patch';
    const pattern = releasePattern(versionFormat);
    const initial = versionFormat === 'major.minor' ? '0.0' : '0.0.1';
    // Without a release tag there is nothing to bump: the next release is the first one. The initial
    // version only stands in as the base of a PR on the current version.
    const first = versionFormat === 'major.minor' ? '0.1' : '0.0.1';
    const nextRelease = release => release ? nextVersion(release) : first;
    const pushTag = (process.env.INPUT_PUSH_TAG || 'false').toLowerCase();
    const event = process.env.GITHUB_EVENT_NAME;
    const isPullRequest = ['pull_request', 'pull_request_target', 'workflow_run'].includes(event);
    const isMaster = (event === 'push' || event === 'workflow_dispatch') && process.env.GITHUB_REF === 'refs/heads/master';

    if (!isPullRequest && !isMaster) {
        throw new Error('Use this action on a pull request, its completed workflow run, a push to master, or a manual run on master.');
    }
    if (pushTag !== 'true' && pushTag !== 'false') {
        throw new Error('push_tag must be true or false.');
    }
    const publish = pushTag === 'true';
    if (publish && !isMaster) {
        throw new Error('A release tag can only be pushed on master.');
    }
    if (explicitBase && !pattern.test(explicitBase)) {
        throw new Error('base_version must have the form ' + versionFormat + '.');
    }

    const sha = process.env.GITHUB_SHA;
    if (isMaster && (publish || !explicitBase)) {
        const existing = latestRelease(pattern, '--points-at', sha);
        if (existing) {
            return existing;
        }
    }

    if (isPullRequest) {
        const release = explicitBase || latestRelease(pattern, '--merged', 'HEAD');
        const prBase = process.env.INPUT_PR_BASE ?? 'current';
        if (prBase !== 'current' && prBase !== 'next') {
            throw new Error('pr_base must be current or next.');
        }
        const prNumber = process.env.INPUT_PR_NUMBER;
        const options = {
            versionFormat,
            prPrefix: process.env.INPUT_PR_PREFIX,
            prNumberWidth: process.env.INPUT_PR_NUMBER_WIDTH,
            sequenceWidth: process.env.INPUT_SEQUENCE_WIDTH
        };
        const sequence = process.env.INPUT_SEQUENCE || nextPullRequestSequence(listTags(), prNumber, options);
        const base = prBase === 'next' ? nextRelease(release) : release || initial;
        return formatPullRequestTag(base, prNumber, sequence, options);
    }
    const version = nextRelease(explicitBase || latestRelease(pattern));
    if (publish) {
        execFileSync('git', ['push', 'origin', `${sha}:refs/tags/${version}`], { stdio: 'inherit' });
    }
    return version;
}

try {
    appendFileSync(process.env.GITHUB_OUTPUT, `version=${serviceVersion()}\n`);
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
