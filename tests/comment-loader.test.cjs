const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Loads the loop logic without a DOM; the real selectors need a live Firefox check.
function factory() {
    const context = {};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'content', 'comment-loader.js'), 'utf8'), context);
    assert.equal(context.tidalCommentLoader, undefined);
    return context.tidalCommentLoaderFactory;
}

// A fake page that grows by `perScroll` comments until `total` is reached.
function fakeEnv({total = 50, perScroll = 20, replies = 0} = {}) {
    const env = {comments: 0, replies: 0, expanded: 0, opened: 0, page: '/@a/video/1', rounds: 0,
        path: () => env.page,
        counts: () => ({comments: env.comments, replies: env.replies}),
        openComments: () => { env.opened++; },
        expandReplies: () => { env.expanded++; env.replies = Math.min(replies, env.replies + 5); },
        scroll: () => { env.rounds++; env.comments = Math.min(total, env.comments + perScroll); },
        delay: () => 0,
        sleep: () => Promise.resolve()
    };
    return env;
}

async function settle(loader) {
    for (let i = 0; i < 1000; i++) {
        const status = loader.command({action: 'status'});
        if (status.state !== 'running') return status;
        await new Promise(resolve => setImmediate(resolve));
    }
    throw new Error('loader did not finish');
}

test('loads until the list stops growing and reports counts', async () => {
    const env = fakeEnv({total: 50, replies: 12});
    const loader = factory()(env);
    assert.equal(loader.command({action: 'start'}).state, 'running');
    const status = await settle(loader);
    assert.deepEqual([status.state, status.comments, status.replies], ['done', 50, 12]);
    assert.equal(env.opened, 1);
    assert.match(status.message, /captcha/);
});

test('respects the comment limit and skips replies when asked', async () => {
    const env = fakeEnv({total: 500});
    const loader = factory()(env);
    loader.command({action: 'start', options: {maxComments: 45, includeReplies: false}});
    const status = await settle(loader);
    assert.equal(status.state, 'done');
    assert.equal(status.message, 'Reached the comment limit.');
    assert.equal(env.comments, 60);
    assert.equal(env.expanded, 0);
});

test('stops on request and when the page changes', async () => {
    const env = fakeEnv({total: 1e9});
    const loader = factory()(env);
    loader.command({action: 'start'});
    // A second start while running does not restart the loop.
    loader.command({action: 'start'});
    loader.command({action: 'stop'});
    assert.equal((await settle(loader)).state, 'stopped');

    const moved = fakeEnv({total: 1e9});
    const second = factory()(moved);
    second.command({action: 'start'});
    moved.page = '/@a/video/2';
    assert.match((await settle(second)).message, /page changed/);
});

test('clicking reply buttons without growth still counts as a stall', async () => {
    const env = fakeEnv({total: 0});
    const loader = factory()(env);
    loader.command({action: 'start'});
    assert.equal((await settle(loader)).state, 'done');
    assert.equal(env.rounds, 6);
});
