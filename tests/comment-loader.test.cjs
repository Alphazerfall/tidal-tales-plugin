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
        videoId: () => null,
        hashtag: () => null,
        challengeInfo: () => null,
        scrollPage: () => { env.rounds++; env.videos = Math.min(total, (env.videos || 0) + perScroll); },
        fetchPage: async () => null,
        delivered: [],
        deliver: async (url, text) => { env.delivered.push(url); return (JSON.parse(text).comments || []).length; },
        clock: 0,
        now: () => (env.clock += 1000),
        apiDelay: () => 0,
        counts: () => ({comments: env.comments, replies: env.replies, videos: env.videos || 0}),
        openComments: () => { env.opened++; },
        expandReplies: () => { env.expanded++; env.replies = Math.min(replies, env.replies + 5); },
        scroll: () => { env.rounds++; env.comments = Math.min(total, env.comments + perScroll); },
        delay: () => 0,
        // Yield a macrotask, as a real timer does, so status checks can interleave.
        sleep: () => new Promise(resolve => setImmediate(resolve))
    };
    return env;
}

// A fake comment API: `total` top-level comments, every third one with `replies` replies.
function apiEnv({total = 120, replies = 0, failAfter = Infinity, pageSize = 50} = {}) {
    const env = fakeEnv();
    env.videoId = () => '700';
    env.requests = [];
    const page = (path, data) => ({url: path, text: JSON.stringify(data)});
    env.fetchPage = async (path, params) => {
        if (path === '/api/item/detail/') return page(path, {statusCode: 0, itemInfo: {itemStruct: {id: '700'}}});
        env.requests.push([path, params]);
        if (env.requests.length > failAfter) return null;
        const cursor = Number(params.cursor);
        if (path.endsWith('/reply/')) {
            const n = Math.min(pageSize, replies - cursor);
            return page(path, {status_code: 0, comments: Array.from({length: n}, (_, i) => ({cid: `r${cursor + i}`})),
                cursor: cursor + n, has_more: cursor + n < replies ? 1 : 0});
        }
        const n = Math.min(pageSize, total - cursor);
        return page(path, {status_code: 0, total: total + 40 * replies, cursor: cursor + n, has_more: cursor + n < total ? 1 : 0,
            comments: Array.from({length: n}, (_, i) => ({cid: String(cursor + i), reply_comment_total: (cursor + i) % 3 ? 0 : replies}))});
    };
    return env;
}

async function settle(loader) {
    for (let i = 0; i < 10000; i++) {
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
    loader.command({action: 'start', options: {max: 45, includeReplies: false}});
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

test('API mode pages through comments and replies until has_more ends', async () => {
    const env = apiEnv({total: 120, replies: 60});
    const loader = factory()(env);
    loader.command({action: 'start'});
    const status = await settle(loader);
    assert.deepEqual([status.state, status.mode, status.comments, status.message], ['done', 'api', 120, 'All comments loaded.']);
    // 40 of the 120 comments have 60 replies each, fetched in pages of 50.
    assert.equal(status.replies, 40 * 60);
    const top = env.requests.filter(([path]) => !path.endsWith('/reply/'));
    assert.deepEqual(top.map(([, params]) => params.cursor), [0, 50, 100]);
    assert.equal(env.rounds, 0);
    // Every page, including the video detail, is handed to the extension.
    assert.equal(env.delivered[0], '/api/item/detail/');
    assert.equal(env.delivered.length, env.requests.length + 1);
    assert.deepEqual([status.saved, status.total, status.requests, status.retries], [120 + 40 * 60, 120 + 40 * 60, env.requests.length + 1, 0]);
    assert.ok(status.endedAt > status.startedAt);
});

test('starting on another video in the same tab finishes the old run first', async () => {
    const env = apiEnv({total: 1e9});
    const loader = factory()(env);
    loader.command({action: 'start', options: {includeReplies: false}});
    await new Promise(resolve => setImmediate(resolve));
    env.page = '/@a/video/2';
    env.videoId = () => '2';
    loader.command({action: 'start', options: {includeReplies: false, max: 100}});
    const status = await settle(loader);
    assert.deepEqual([status.videoId, status.message], ['2', 'Reached the comment limit.']);
});

test('API mode respects the limit, skips replies, and stops on request', async () => {
    const env = apiEnv({total: 1000, replies: 5});
    const loader = factory()(env);
    loader.command({action: 'start', options: {max: 60, includeReplies: false}});
    const status = await settle(loader);
    assert.deepEqual([status.comments, status.replies, status.message], [100, 0, 'Reached the comment limit.']);

    const endless = apiEnv({total: 1e9});
    const second = factory()(endless);
    second.command({action: 'start', options: {includeReplies: false}});
    await new Promise(resolve => setImmediate(resolve));
    second.command({action: 'stop'});
    assert.equal((await settle(second)).state, 'stopped');
});

test('API refusal at start falls back to scrolling; refusal mid-run stops with a hint', async () => {
    const refused = apiEnv({failAfter: 0});
    Object.assign(refused, {comments: 0});
    const loader = factory()(refused);
    loader.command({action: 'start'});
    const fallback = await settle(loader);
    assert.equal(fallback.mode, 'scroll');
    assert.equal(refused.requests.length, 3);
    assert.ok(refused.rounds > 0);

    const limited = apiEnv({total: 500, failAfter: 2});
    const second = factory()(limited);
    second.command({action: 'start', options: {includeReplies: false}});
    const status = await settle(second);
    assert.equal(status.comments, 100);
    assert.match(status.message, /stopped answering/);
});

test('API mode stops when the cursor does not advance', async () => {
    const env = apiEnv();
    env.fetchPage = async () => ({url: 'x', text: JSON.stringify({status_code: 0, comments: [{cid: '1'}], cursor: 0, has_more: 1})});
    const loader = factory()(env);
    loader.command({action: 'start'});
    assert.equal((await settle(loader)).message, 'All comments loaded.');
});

// A fake hashtag page whose item list yields `total` videos in pages of 30.
function hashtagEnv({total = 70, embedded = true, refuse = false} = {}) {
    const env = fakeEnv({total});
    env.page = '/tag/bundestag';
    env.hashtag = () => 'bundestag';
    env.challengeInfo = () => embedded ? {id: '42', total: 123456} : null;
    env.requests = [];
    env.fetchPage = async (path, params) => {
        env.requests.push([path, params]);
        if (refuse) return null;
        const body = path === '/api/challenge/detail/'
            ? {statusCode: 0, challengeInfo: {challenge: {id: '42'}, statsV2: {videoCount: '999'}}}
            : (() => {
                const cursor = Number(params.cursor);
                const n = Math.min(30, total - cursor);
                return {statusCode: 0, itemList: Array.from({length: n}, (_, i) => ({id: String(cursor + i)})),
                    cursor: cursor + n, hasMore: cursor + n < total};
            })();
        return {url: path, text: JSON.stringify(body)};
    };
    return env;
}

test('hashtag job pages through the video list and reports the TikTok total', async () => {
    const env = hashtagEnv({total: 70});
    const loader = factory()(env);
    assert.equal(loader.command({action: 'start'}).job, 'hashtag');
    const status = await settle(loader);
    assert.deepEqual([status.mode, status.videos, status.total, status.message],
        ['api', 70, 123456, 'TikTok lists no more videos for #bundestag.']);
    assert.deepEqual(env.requests.map(([, params]) => [params.challengeID, params.cursor]), [['42', 0], ['42', 30], ['42', 60]]);
    assert.equal(env.delivered.length, 3);
});

test('hashtag job looks up the challenge ID, honours the limit, and falls back to scrolling', async () => {
    const lookup = hashtagEnv({total: 500, embedded: false});
    const loader = factory()(lookup);
    loader.command({action: 'start', options: {max: 50}});
    const status = await settle(loader);
    assert.equal(lookup.requests[0][0], '/api/challenge/detail/');
    assert.deepEqual([status.videos, status.total, status.message], [60, 999, 'Reached the video limit.']);

    const refused = hashtagEnv({total: 45, refuse: true});
    const second = factory()(refused);
    second.command({action: 'start'});
    const fallback = await settle(second);
    assert.deepEqual([fallback.mode, fallback.videos], ['scroll', 45]);
    assert.match(fallback.message, /No more videos appeared/);
});
