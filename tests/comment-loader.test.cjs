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
        pageCommentCount: () => null,
        scrollPage: () => { env.rounds++; env.videos = Math.min(total, (env.videos || 0) + perScroll); },
        fetchPage: async () => null,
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

function videoPage(item) {
    const json = JSON.stringify({__DEFAULT_SCOPE__: {'webapp.video-detail': {itemInfo: {itemStruct: item}}}});
    return `<html><script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${json}</script></html>`;
}

// A fake comment API: `total` top-level comments, every third one with
// `replies` replies. The video detail announces `announced` comments (by
// default exactly what exists). `firstWalkStopsAt` ends the first walk of the
// top-level list early, as TikTok sometimes does.
function apiEnv({total = 120, replies = 0, failAfter = Infinity, pageSize = 50, announced, firstWalkStopsAt = Infinity, falseEndAt = null, holeAt = null} = {}) {
    const env = fakeEnv();
    const count = announced !== undefined ? announced : total + Math.ceil(total / 3) * replies;
    env.videoId = () => '700';
    env.requests = [];
    let walks = 0;
    // The background reports how many items it stored from each page.
    const page = (path, data) => ({url: path, text: JSON.stringify(data), stored: (data.comments || []).length});
    env.fetchPage = async (path, params) => {
        // The video's public page, with its details in the rehydration JSON.
        if (path === '/@a/video/1') return {url: path, stored: 1, text: videoPage({id: '700', stats: {commentCount: count}})};
        env.requests.push([path, params]);
        if (env.requests.length > failAfter) return null;
        const cursor = Number(params.cursor);
        if (path.endsWith('/reply/')) {
            const n = Math.min(pageSize, Number(params.count) || pageSize, replies - cursor);
            return page(path, {status_code: 0, comments: Array.from({length: n}, (_, i) => ({cid: `${params.comment_id}-r${cursor + i}`})),
                cursor: cursor + n, has_more: cursor + n < replies ? 1 : 0});
        }
        if (cursor === 0) walks++;
        // An empty page that claims the end, with comments after it.
        if (cursor === holeAt) return page(path, {status_code: 0, total: count, cursor: cursor + pageSize, has_more: 0, comments: []});
        const end = walks === 1 ? Math.min(total, firstWalkStopsAt) : total;
        const n = Math.max(0, Math.min(pageSize, end - cursor));
        return page(path, {status_code: 0, total: count, cursor: cursor + n, has_more: cursor + n < end && cursor !== falseEndAt ? 1 : 0,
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
    assert.equal(env.rounds, 10);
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
    // The last request confirms the end: a page without comments.
    assert.deepEqual(top.map(([, params]) => params.cursor), [0, 50, 100, 120]);
    assert.equal(env.rounds, 0);
    // Every page, including the video's own page, is stored; "saved" counts the video too.
    assert.deepEqual([status.saved, status.total, status.requests, status.retries], [120 + 40 * 60 + 1, 120 + 40 * 60, env.requests.length + 1, 0]);
    assert.ok(status.endedAt > status.startedAt);
});

test('API mode loads at most maxReplies replies per comment', async () => {
    const env = apiEnv({total: 120, replies: 60});
    const loader = factory()(env);
    loader.command({action: 'start', options: {maxReplies: 10}});
    const status = await settle(loader);
    // 40 threads, one request of 10 each; no second pass for the "missing" rest.
    assert.deepEqual([status.comments, status.replies, env.requests.filter(([path]) => path.endsWith('/reply/')).length], [120, 400, 40]);
    assert.equal(status.message, 'Loaded 120 comments and 400 replies (at most 10 per comment, as set for this run).');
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
    // The click is acknowledged at once, even if a request is still open.
    assert.equal(second.command({action: 'stop'}).message, 'Stopping…');
    assert.equal((await settle(second)).state, 'stopped');
});

test('API refusal at start falls back to scrolling; refusal mid-run stops with a hint', async () => {
    const refused = apiEnv({failAfter: 0});
    Object.assign(refused, {comments: 0});
    const loader = factory()(refused);
    loader.command({action: 'start'});
    const fallback = await settle(loader);
    assert.equal(fallback.mode, 'scroll');
    // The first request and its six retries (2 s up to 5 min apart live).
    assert.equal(refused.requests.length, 7);
    assert.ok(refused.rounds > 0);

    // The refusal reason is shown, so a live failure can be diagnosed.
    assert.match(fallback.lastError, /comment\/list\/: no response/);

    const limited = apiEnv({total: 500, failAfter: 2});
    const second = factory()(limited);
    second.command({action: 'start', options: {includeReplies: false}});
    const status = await settle(second);
    assert.equal(status.comments, 100);
    assert.match(status.message, /stopped answering/);
});

test('refused direct requests are described in the status', async () => {
    const empty = apiEnv();
    empty.fetchPage = async path => path.startsWith('/@') ? null : {url: path, status: 200, text: ''};
    const second = factory()(empty);
    second.command({action: 'start'});
    assert.match((await settle(second)).lastError, /empty response/);

    const coded = apiEnv();
    coded.fetchPage = async path => ({url: path, status: 200, text: JSON.stringify({status_code: 10201, status_msg: 'Verify'})});
    const third = factory()(coded);
    third.command({action: 'start'});
    assert.match((await settle(third)).lastError, /status code 10201 \(Verify\)/);
});

test('with direct requests off the loader scrolls at once and takes the target from the page', async () => {
    const env = apiEnv();
    Object.assign(env, {comments: 0});
    env.pageCommentCount = () => 598;
    const loader = factory()(env);
    loader.command({action: 'start', options: {direct: false}});
    const status = await settle(loader);
    assert.deepEqual([status.mode, status.total, status.requests, env.requests.length], ['scroll', 598, 0, 0]);
    assert.ok(env.rounds > 0);
});

test('API mode stops when the cursor does not advance', async () => {
    const env = apiEnv();
    env.fetchPage = async () => ({url: 'x', text: JSON.stringify({status_code: 0, comments: [{cid: '1'}], cursor: 0, has_more: 1})});
    const loader = factory()(env);
    loader.command({action: 'start'});
    assert.equal((await settle(loader)).message, 'All comments loaded.');
});

// TikTok's hashtag endpoints refuse unsigned requests, so the hashtag job
// scrolls the tag page even with direct requests on, and sends none.
test('hashtag job scrolls the tag page and honours the video limit', async () => {
    const env = fakeEnv({total: 500, perScroll: 30});
    env.page = '/tag/bundestag';
    env.hashtag = () => 'bundestag';
    env.fetchPage = async () => { throw new Error('no direct request expected'); };
    const loader = factory()(env);
    assert.equal(loader.command({action: 'start', options: {max: 50}}).job, 'hashtag');
    const status = await settle(loader);
    assert.deepEqual([status.mode, status.videos, status.message], ['scroll', 60, 'Reached the video limit.']);
});

test('a captcha pauses scrolling without counting as a stall, and is reported', async () => {
    const env = fakeEnv({total: 60});
    env.page = '/tag/afd';
    env.hashtag = () => 'afd';
    let checks = 0;
    env.captcha = () => ++checks <= 15;   // longer than STALL_ROUNDS
    // Behind the captcha nothing loads.
    const scrollPage = env.scrollPage;
    env.scrollPage = () => { if (checks > 15) scrollPage(); };
    env.reported = [];
    env.reportCaptcha = on => env.reported.push(on);
    const loader = factory()(env);
    loader.command({action: 'start'});
    const status = await settle(loader);
    assert.deepEqual([status.videos, status.captcha, env.reported], [60, false, [true, false]]);
});

test('a has_more of 0 on a page with comments does not end the list', async () => {
    const env = apiEnv({total: 200, falseEndAt: 100});
    const loader = factory()(env);
    loader.command({action: 'start'});
    const status = await settle(loader);
    assert.deepEqual([status.comments, status.pass, status.message], [200, undefined, 'All comments loaded.']);
});

test('an empty page with has_more 0 before TikTok\'s total does not end the list', async () => {
    const env = apiEnv({total: 250, holeAt: 100});
    const loader = factory()(env);
    loader.command({action: 'start'});
    const status = await settle(loader);
    // The hole's 50 positions hold nothing; everything after it is loaded.
    assert.equal(status.comments, 200);
    assert.ok(env.requests.some(([, params]) => Number(params.cursor) === 200));
});

test('reply threads load three at a time while the next page loads', async () => {
    const env = apiEnv({total: 120, replies: 60});
    let inFlight = 0, most = 0;
    const fetch = env.fetchPage;
    env.fetchPage = async (path, params) => {
        inFlight++; most = Math.max(most, inFlight);
        await new Promise(resolve => setImmediate(resolve));
        try { return await fetch(path, params); } finally { inFlight--; }
    };
    const loader = factory()(env);
    loader.command({action: 'start'});
    const status = await settle(loader);
    assert.deepEqual([status.comments, status.replies, status.message], [120, 40 * 60, 'All comments loaded.']);
    assert.equal(most, 4);
    // The fake clock advances a second per reading, so the run spans minutes.
    assert.equal(typeof status.recentPerMinute, 'number');
});

test('a later run skips threads read to their end before, and records new ones', async () => {
    const env = apiEnv({total: 6, replies: 4});
    // Thread 0 was finished by an earlier run (TikTok served 1 of 4 replies).
    env.known = async () => ({top: [], replies: {0: ['0-x']}, finished: ['0']});
    const saved = [];
    env.saveProgress = async (videoId, ids) => { saved.push(...ids); };
    const loader = factory()(env);
    loader.command({action: 'start'});
    await settle(loader);
    const threads = env.requests.filter(([path]) => path.endsWith('/reply/')).map(([, params]) => params.comment_id);
    assert.deepEqual([...new Set(threads)], ['3']);
    assert.deepEqual(saved, ['3']);
});

test('a later run continues at the saved list position and saves its own', async () => {
    const env = apiEnv({total: 200});
    env.known = async () => ({top: [], replies: {}, finished: [], cursor: 100});
    const cursors = [];
    env.saveProgress = async (videoId, threads, cursor) => { if (cursor) cursors.push(cursor); };
    const loader = factory()(env);
    loader.command({action: 'start'});
    const status = await settle(loader);
    const walk = env.requests.filter(([path]) => path === '/api/comment/list/').map(([, params]) => params.cursor);
    // From 100 to the end; the first 100 were missing, so the second pass reads from the top.
    assert.deepEqual(walk, [100, 150, 200, 0, 50, 100, 150, 200]);
    assert.deepEqual([status.comments, status.pass], [200, 2]);
    assert.deepEqual(cursors.slice(0, 2), [150, 200]);
});

test('a short first pass triggers a second pass that fills the gap', async () => {
    const env = apiEnv({total: 120, replies: 0, firstWalkStopsAt: 100});
    const loader = factory()(env);
    loader.command({action: 'start'});
    const status = await settle(loader);
    assert.deepEqual([status.comments, status.total, status.pass, status.message], [120, 120, 2, 'All comments loaded.']);
    // The second walk starts from the top again; already-seen comments are not double-counted.
    assert.deepEqual(env.requests.map(([, params]) => params.cursor), [0, 50, 100, 0, 50, 100, 120]);
});

test('a persistent gap is reported as coverage, and limits skip the second pass', async () => {
    const env = apiEnv({total: 100, replies: 0, announced: 130});
    const loader = factory()(env);
    loader.command({action: 'start'});
    const status = await settle(loader);
    assert.equal(status.comments, 100);
    assert.match(status.message, /^Loaded 100 of 130 \(76%\)\. TikTok did not return the rest/);

    const limited = apiEnv({total: 100, replies: 0, announced: 130});
    const second = factory()(limited);
    second.command({action: 'start', options: {max: 1000}});
    await settle(second);
    assert.equal(limited.requests.length, 3);
});

test('the comment target falls back to the page when the detail request fails', async () => {
    const env = apiEnv({total: 10});
    const original = env.fetchPage;
    env.fetchPage = async (path, params) => path.startsWith('/@') ? null : original(path, params);
    env.pageCommentCount = () => 1308;
    const loader = factory()(env);
    loader.command({action: 'start', options: {includeReplies: false}});
    assert.equal((await settle(loader)).total, 1308);
});

test('visible comment counts are parsed in English and German formats', () => {
    const context = {};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'content', 'comment-loader.js'), 'utf8'), context);
    const parse = context.tidalParseCount;
    assert.deepEqual(['1308', '1.308', '14.1K', '1,2 Tsd.', '2 Mio.', '1308 Kommentare', ''].map(parse),
        [1308, 1308, 14100, 1200, 2000000, 1308, null]);
});

test('reply threads already stored are not requested again', async () => {
    const env = apiEnv({total: 120, replies: 60});
    // Thread "0" is complete in the database from an earlier, interrupted run.
    env.known = async () => ({top: ['0'], replies: {'0': Array.from({length: 60}, (_, i) => `0-r${i}`)}});
    const loader = factory()(env);
    loader.command({action: 'start'});
    const status = await settle(loader);
    assert.equal(env.requests.some(([path, params]) => path.endsWith('/reply/') && params.comment_id === '0'), false);
    assert.deepEqual([status.comments, status.replies, status.known, status.message], [120, 40 * 60, 61, 'All comments loaded.']);
});

test('a temporary refusal mid-run is waited out at the same position', async () => {
    const env = apiEnv({total: 200});
    const original = env.fetchPage;
    let calls = 0;
    // The 3rd to 5th comment requests are refused, then TikTok answers again.
    env.fetchPage = async (path, params) => path.startsWith('/@') || ![3, 4, 5].includes(++calls) ? original(path, params) : null;
    const loader = factory()(env);
    loader.command({action: 'start', options: {includeReplies: false}});
    const status = await settle(loader);
    assert.deepEqual([status.comments, status.retries, status.message], [200, 3, 'All comments loaded.']);
    assert.deepEqual(env.requests.map(([, params]) => params.cursor), [0, 50, 100, 150, 200]);
});

test('Stop works during a long retry wait', async () => {
    const env = apiEnv({total: 200, failAfter: 1});
    const loader = factory()(env);
    loader.command({action: 'start', options: {includeReplies: false}});
    // Wait until the loader announces a long wait, then stop it.
    for (let i = 0; i < 1000 && !/trying again in 30 s/.test(loader.command({action: 'status'}).warning || ''); i++) await new Promise(r => setImmediate(r));
    loader.command({action: 'stop'});
    const status = await settle(loader);
    assert.deepEqual([status.state, status.message], ['stopped', 'Stopped.']);
});
