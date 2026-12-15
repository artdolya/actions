const { execFileSync } = require('node:child_process');

function releasePattern(versionFormat = 'major.minor.patch') {
    switch (versionFormat) {
        case 'major.minor.patch': return /^\d+\.\d+\.\d+$/;
        case 'major.minor': return /^\d+\.\d+$/;
        default: throw new Error('version_format must be major.minor or major.minor.patch.');
    }
}

function nextVersion(version) {
    return version.replace(/\d+$/, last => String(BigInt(last) + 1n));
}

function width(value, name) {
    if (!/^\d+$/.test(value) || Number(value) > 255) {
        throw new Error(name + ' must be an integer from 0 to 255.');
    }
    return Math.max(1, Number(value));
}

function decimal(value, name) {
    if (!/^\d+$/.test(value)) throw new Error(name + ' must be a decimal integer.');
    return String(value).replace(/^0+(?=\d)/, '');
}

function pullRequestLabel(number, { prPrefix = 'PR', prNumberWidth = 3 }) {
    const pr = decimal(number, 'pr_number');
    if (pr === '0') throw new Error('pr_number must be positive.');
    // Ask Git to validate the prefix in its actual position inside a tag.
    try {
        execFileSync('git', ['check-ref-format', 'refs/tags/1.0-' + prPrefix + '1-1'], { stdio: 'ignore' });
    } catch {
        throw new Error('pr_prefix must produce a valid Git tag.');
    }
    return prPrefix + pr.padStart(width(prNumberWidth, 'pr_number_width'), '0');
}

function formatPullRequestTag(base, prNumber, sequence, options = {}) {
    const label = pullRequestLabel(prNumber, options);
    const digits = width(options.sequenceWidth ?? 2, 'sequence_width');
    return base + '-' + label + '-' + decimal(sequence, 'sequence').padStart(digits, '0');
}

function pullRequestTagPattern(prNumber, options = {}) {
    const base = releasePattern(options.versionFormat).source.slice(1, -1);
    const label = pullRequestLabel(prNumber, options).replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
    const digits = width(options.sequenceWidth ?? 2, 'sequence_width');
    // Once a sequence exceeds its padding, it can grow but cannot gain extra leading zeroes.
    const sequence = '(?:[0-9]{' + digits + '}|[1-9][0-9]{' + digits + ',})';
    return new RegExp('^' + base + '-' + label + '-' + sequence + '$');
}

// A pull request counts its own builds: one more than the highest sequence among its tags, or 1.
function nextPullRequestSequence(tags, prNumber, options = {}) {
    const pattern = pullRequestTagPattern(prNumber, options);
    let highest = 0n;
    for (const tag of tags) {
        if (!pattern.test(tag)) continue;
        const sequence = BigInt(tag.slice(tag.lastIndexOf('-') + 1));
        if (sequence > highest) highest = sequence;
    }
    return String(highest + 1n);
}

// Reads any pull request's tag: the release it is a candidate for, the pull request and the build. Other names give null.
function parsePullRequestTag(tag, options = {}) {
    const base = releasePattern(options.versionFormat).source.slice(1, -1);
    const prefix = String(options.prPrefix ?? 'PR').replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
    // A padded number keeps its width. A longer one has no leading zero.
    const padded = digits => '(?:[0-9]{' + digits + '}|[1-9][0-9]{' + digits + ',})';
    const number = padded(width(options.prNumberWidth ?? 3, 'pr_number_width'));
    const sequence = padded(width(options.sequenceWidth ?? 2, 'sequence_width'));
    const match = new RegExp('^(' + base + ')-' + prefix + '(' + number + ')-(' + sequence + ')$').exec(tag);
    return match && { base: match[1], number: Number(match[2]), sequence: BigInt(match[3]) };
}

// Orders two release versions of the same format by their numbers: negative, zero or positive.
function compareVersions(left, right) {
    const a = left.split('.').map(BigInt);
    const b = right.split('.').map(BigInt);
    for (let index = 0; index < Math.max(a.length, b.length); index++) {
        const difference = (a[index] ?? 0n) - (b[index] ?? 0n);
        if (difference !== 0n) return difference < 0n ? -1 : 1;
    }
    return 0;
}

module.exports = {
    releasePattern, nextVersion, formatPullRequestTag, pullRequestTagPattern, nextPullRequestSequence,
    parsePullRequestTag, compareVersions
};
