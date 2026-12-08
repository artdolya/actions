const { pullRequestTagPattern } = require('../../version/stamp/tag-format');

module.exports = async function tagPullRequest({github, context, core}, version, options = {}) {
    const {pull_request, workflow_run, repository} = context.payload;
    const candidate = pull_request ?? workflow_run.pull_requests[0];
    const expected = candidate.head;
    const tags = await github.paginate(github.rest.repos.listTags, {...context.repo, per_page: 100});
    const {data: pr} = await github.rest.pulls.get({...context.repo, pull_number: candidate.number});

    if (pr.state !== 'open' || pr.base.repo.id !== repository.id || pr.base.ref !== repository.default_branch ||
        !pr.head.repo || pr.head.repo.id !== expected.repo?.id || pr.head.ref !== expected.ref || pr.head.sha !== expected.sha) {
        core.info(`PR #${pr.number} closed, changed target, or moved since this run.`);
        return '';
    }
    if (workflow_run && (pr.head.repo.id !== repository.id || pr.head.sha !== workflow_run.head_sha ||
        pr.head.ref !== workflow_run.head_branch)) {
        core.info(`The build did not validate the current head of PR #${pr.number}.`);
        return '';
    }

    const pattern = pullRequestTagPattern(pr.number, options);
    const existing = tags.filter(tag => tag.commit.sha === pr.head.sha && pattern.test(tag.name))
        .sort((a, b) => b.name.localeCompare(a.name, 'en', {numeric: true}))[0];
    if (existing) {
        core.info(`Already tagged ${pr.head.sha} as ${existing.name}.`);
        return existing.name;
    }

    await github.rest.git.createRef({...context.repo, ref: `refs/tags/${version}`, sha: pr.head.sha});
    core.info(`Tagged ${pr.head.sha} as ${version}.`);
    return version;
};
