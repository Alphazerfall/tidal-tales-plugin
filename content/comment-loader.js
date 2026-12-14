/* Loads data for the open TikTok page so the extension can capture it:
 * - on a video page, the video's metadata and all of its comments;
 * - on a hashtag page (/tag/<name>), every video TikTok lists for the hashtag
 *   (stored as sampling candidates by the extension), always by scrolling:
 *   TikTok's hashtag endpoints answer unsigned requests with an empty body.
 *
 * Two modes:
 * - API (fast, "Direct requests"): request the video's public page (for its
 *   details), then TikTok's comment and reply endpoints page by page. The extension's background sends them
 *   without cookies, stores what each page contains and reports how many
 *   items it stored (see direct_get in zs-background.js).
 * - Scroll (fallback, or with Direct requests off): scroll the comment list
 *   and expand reply threads so the page issues its own signed requests,
 *   which the extension's response listener captures.
 *
 * Injected on demand (popup button, or automatically when a video opens) via
 * tabs.executeScript. The background also loads it, to run batch videos
 * without a tab (see batch_env in batch.js). Re-injection is harmless: the loader installs once per
 * page and keeps its status.
 */
(function (root) {
    'use strict';

    // TikTok markup changes often. Keep every selector and UI-text pattern here.
    // data-e2e attributes are TikTok's test hooks and are the most stable choice;
    // the reply-button container is matched by its generated class-name stem.
    const SELECTORS = {
        hashtagVideo: '[data-e2e="challenge-item"]',
        topComment: '[data-e2e="comment-level-1"]',
        commentCount: '[data-e2e="comment-count"], [data-e2e="browse-comment-count"]',
        reply: '[data-e2e="comment-level-2"]',
        openComments: '[data-e2e="comment-icon"]',
        replyButtonArea: '[class*="ViewRepliesContainer"], [class*="ReplyActionContainer"], [class*="ViewMoreReplies"]'
    };
    // English and German UI labels for "View N replies" / "View more" and "Hide".
    const EXPAND_TEXT = /\b(view|show|load)\b|antwort|weitere|mehr/i;
    const HIDE_TEXT = /\bhide\b|ausblenden|verbergen/i;

    // The video's public page (/@user/video/<id>; "_" works as the user).
    const VIDEO_PAGE = /^\/@[^/]+\/(?:video|photo)\/\d+/;
    const REHYDRATION = /<script[^>]+id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/;
    const COMMENT_LIST = '/api/comment/list/';
    const REPLY_LIST = '/api/comment/list/reply/';
    const PAGE_SIZE = 50;
    // Waits before retrying a refused request, at the same position: two
    // quick tries, then longer pauses, so a long run (a 60k-comment video
    // takes over an hour) survives a temporary rate limit, about 8 minutes
    // in all, instead of ending at the first refusal.
    const RETRY_WAITS = [2000, 4000, 30000, 60000, 120000, 300000];
    // Reply threads loaded at the same time. Down the list most threads hold
    // 1-3 replies but each costs a request, so one at a time drops to ~6
    // comments per request (measured on a 62k-comment video). A refusal
    // still pauses all of them (shared cool-down in zs-background.js).
    const REPLY_PARALLEL = 3;
    // The pace shown and used for "time left" covers this recent span: the
    // average since the start overstates it as threads get smaller.
    const RECENT_MS = 5 * 60 * 1000;
    // Share of TikTok's comment count that counts as complete; the count is
    // cached by TikTok and includes comments it no longer serves.
    const COMPLETE_SHARE = 0.98;
    const REFUSED = 'TikTok stopped answering (rate limit or captcha). Wait a while, then start again.';
    const SKIPPED = {
        private: 'Skipped: TikTok marks this post or its author as private or friends-only.',
        // Probed: TikTok's video page answers 10204 for a deleted or unknown ID.
        deleted: 'Skipped: TikTok says this video does not exist (deleted, or a wrong ID).'
    };

    // Scroll rounds without new comments before the list counts as finished. A
    // captcha or rate limit also looks like a stall, so the message says so.
    // Rounds alternate between the end and a step back (NUDGE_PX), so this
    // gives TikTok five chances to load more, about 15-20 s.
    const STALL_ROUNDS = 10;
    const NUDGE_PX = 600;
    // While TikTok shows a captcha the loader waits for the user to solve it
    // (it never solves one), checking this often.
    const CAPTCHA_WAIT_MS = 2000;
    const CAPTCHA = 'TikTok shows a captcha in this tab. Solve it there; loading continues by itself.';

    function createLoader(env) {
        let status = {state: 'idle'};
        let stopRequested = false;
        let running = false;
        let runPath = null;
        let pendingStart = null;

        function update(values) {
            status = Object.assign({}, status, values);
        }

        function finish(state, message) {
            setCaptcha(false);
            update({state, message, endedAt: env.now()});
        }

        // Tells the background (toolbar badge, dashboard) when a captcha
        // appears and goes.
        function setCaptcha(on) {
            if (Boolean(status.captcha) === on) return;
            update(on ? {captcha: true, message: CAPTCHA} : {captcha: false, message: 'Captcha solved; loading continues.'});
            if (env.reportCaptcha) env.reportCaptcha(on);
        }

        // The background stored the page's items when it fetched it.
        function countSaved(page) {
            update({saved: status.saved + (Number(page.stored) || 0)});
        }

        // An empty body, invalid JSON or a non-zero status_code is TikTok's
        // way of refusing; retry with backoff before giving up.
        async function request(path, params) {
            let why = 'no response';
            for (let attempt = 0; attempt <= RETRY_WAITS.length; attempt++) {
                if (attempt) {
                    const wait = RETRY_WAITS[attempt - 1];
                    update({retries: status.retries + 1});
                    // Apart from the message: parallel reply threads retry independently.
                    if (wait >= 30000) update({warning: `TikTok refused a request (${why}); trying again in ${wait / 1000} s…`});
                    if (!await pause(wait)) return null;
                }
                update({requests: status.requests + 1});
                let page = null;
                try { page = await env.fetchPage(path, params); } catch (error) { why = String(error && error.message || error); continue; }
                let data = null;
                try { data = page && page.text ? JSON.parse(page.text) : null; } catch (_) { /* refusal */ }
                const code = data && typeof data === 'object' ? (data.status_code != null ? data.status_code : data.statusCode) : 1;
                if (data && typeof data === 'object' && (code == null || Number(code) === 0)) {
                    if (status.warning) update({warning: null});
                    countSaved(page);
                    return data;
                }
                why = refusal(page, data, code);
            }
            update({lastError: `TikTok's answer to ${path}: ${why}.`});
            return null;
        }

        // Sleeps in 1 s steps so Stop works during a long wait; false if stopped.
        async function pause(ms) {
            for (let left = ms; left > 0 && !stopRequested; left -= 1000) await env.sleep(Math.min(1000, left));
            return !stopRequested;
        }

        function interrupted(startPath) {
            if (stopRequested) return 'Stopped.';
            if (env.path() !== startPath) return 'The page changed, so loading stopped.';
            return null;
        }

        // Unique IDs seen in this run. Passes overlap, and TikTok embeds a
        // preview reply in its parent comment, so page lengths overcount.
        let topIds = new Set();
        let threads = new Map();

        function thread(parentId) {
            if (!threads.has(parentId)) threads.set(parentId, new Set());
            return threads.get(parentId);
        }

        function countPage(comments, parentId) {
            for (const comment of Array.isArray(comments) ? comments : []) {
                if (!comment || comment.cid == null) continue;
                if (parentId) { thread(parentId).add(String(comment.cid)); continue; }
                topIds.add(String(comment.cid));
                for (const reply of Array.isArray(comment.reply_comment) ? comment.reply_comment : []) {
                    if (reply && reply.cid != null) thread(String(comment.cid)).add(String(reply.cid));
                }
            }
            let replies = 0;
            for (const ids of threads.values()) replies += ids.size;
            update({comments: topIds.size, replies});
            sample();
        }

        // [time, loaded] every 15 s or more, spanning about RECENT_MS.
        let samples = [];
        function sample() {
            const now = env.now(), loaded = collected();
            if (!samples.length || now - samples[samples.length - 1][0] >= 15000) samples.push([now, loaded]);
            while (samples.length > 1 && now - samples[1][0] >= RECENT_MS) samples.shift();
            const [time, count] = samples[0];
            if (now - time >= 60000) update({recentPerMinute: (loaded - count) / ((now - time) / 60000)});
        }

        // Loads the given reply threads, REPLY_PARALLEL at a time. Returns
        // null, or the reason one of them stopped (the others then stop too).
        async function loadThreads(videoId, ids, startPath, limit) {
            let next = 0, reason = null;
            const worker = async () => {
                while (!reason && next < ids.length) reason = await loadReplies(videoId, ids[next++], startPath, limit) || reason;
            };
            await Promise.all(Array.from({length: Math.min(REPLY_PARALLEL, ids.length)}, worker));
            return reason;
        }

        function collected() {
            return status.comments + status.replies;
        }

        async function loadReplies(videoId, commentId, startPath, limit) {
            let cursor = 0;
            for (;;) {
                await env.sleep(env.apiDelay());
                const reason = interrupted(startPath);
                if (reason) return reason;
                const count = Math.min(PAGE_SIZE, limit - thread(commentId).size);
                const page = await request(REPLY_LIST, {item_id: videoId, comment_id: commentId, cursor, count});
                if (!page) return interrupted(startPath) || REFUSED;
                countPage(page.comments, commentId);
                // A capped thread is not marked finished: a later run without
                // the limit loads the rest.
                if (thread(commentId).size >= limit) return null;
                const next = Number(page.cursor);
                if (!page.has_more || !(next > cursor)) {
                    finishedNow.push(commentId);
                    return null;
                }
                cursor = next;
            }
        }

        function skip(why) {
            update({skipped: why});
            return finish('done', SKIPPED[why]);
        }

        // Comments of this video already in the database: {top: [cid],
        // replies: {parentCid: [cid]}}.
        // Reply threads read to their end: by earlier runs (`finished`, from
        // the database; a later run skips them, even when TikTok served fewer
        // replies than it announces), and by this run since the last save.
        let finished = new Set();
        let finishedNow = [];
        // Where an earlier run's walk of the comment list got to: every page
        // before it and its reply threads were done. Positions shift as TikTok
        // re-ranks comments; the second pass, from the top, catches those.
        let resumeAt = 0;

        function seed(known) {
            if (!known) return;
            finished = new Set((known.finished || []).map(String));
            resumeAt = Number(known.cursor) > 0 ? Number(known.cursor) : 0;
            for (const cid of known.top || []) topIds.add(String(cid));
            for (const [parent, cids] of Object.entries(known.replies || {})) for (const cid of cids) thread(parent).add(String(cid));
            const replies = [...threads.values()].reduce((sum, ids) => sum + ids.size, 0);
            update({comments: topIds.size, replies, known: topIds.size + replies});
        }

        function stopState(reason) {
            return reason === 'Stopped.' ? 'stopped' : 'done';
        }

        // One walk through the top-level list, loading the reply threads that
        // `wantReplies` selects. Returns null when the list ended, otherwise
        // the reason it stopped early.
        async function walkComments(videoId, first, start, options, startPath, wantReplies) {
            let page = first;
            let cursor = start;
            for (;;) {
                const comments = Array.isArray(page.comments) ? page.comments : [];
                countPage(comments, null);
                const atLimit = status.comments >= options.max;
                const next = Number(page.cursor);
                // TikTok sometimes sends has_more 0 mid-list (probed: a
                // 62k-comment video "ended" at cursor 300, and the pages after
                // it held new comments up to cursor ~61,000), and even an empty
                // page with has_more 0 (probed: a 15.7k video, cursor 450 empty,
                // 500 onwards full). So the list ends only at a page without
                // comments at or past TikTok's total, the list's last position.
                const end = Number(page.total) || status.total || 0;
                const more = !atLimit && next > cursor && Boolean(page.has_more || comments.length || next < end);
                // The next page loads while this page's reply threads do.
                const nextPage = more ? env.sleep(env.apiDelay())
                    .then(() => interrupted(startPath) ? null : request(COMMENT_LIST, {aweme_id: videoId, cursor: next, count: PAGE_SIZE})) : null;
                let reason = null;
                if (options.includeReplies) {
                    const ids = comments.filter(comment => comment && comment.cid != null && Number(comment.reply_comment_total) > 0 &&
                        wantReplies(String(comment.cid), Math.min(Number(comment.reply_comment_total), options.maxReplies)))
                        .map(comment => String(comment.cid));
                    reason = await loadThreads(videoId, ids, startPath, options.maxReplies);
                }
                // This page and its threads are done (unless a thread stopped).
                if (env.saveProgress && (finishedNow.length || (more && !reason))) {
                    await env.saveProgress(videoId, finishedNow.splice(0), more && !reason ? next : null).catch(() => {});
                }
                page = await nextPage;
                if (reason) return reason;
                if (atLimit) return 'Reached the comment limit.';
                if (!more) return null;
                cursor = next;
                if (!page) return interrupted(startPath) || REFUSED;
                reason = interrupted(startPath);
                if (reason) return reason;
            }
        }

        function incomplete() {
            return Boolean(status.total) && collected() < status.total * COMPLETE_SHARE;
        }

        // TikTok's comment count includes replies. If the first pass falls
        // short, a second pass re-reads the list (new or reordered comments)
        // and every reply thread that returned fewer replies than announced.
        async function runApi(videoId, first, options, startPath) {
            // Threads already complete (from earlier runs, or the reply preview
            // TikTok embeds) are not requested again: a retried large video
            // resumes instead of starting over.
            const missing = (parentId, expected) => !finished.has(parentId) && thread(parentId).size < expected;
            let reason = await walkComments(videoId, first, resumeAt, options, startPath, missing);
            if (!reason && options.includeReplies && options.max === Infinity && options.maxReplies === Infinity && incomplete()) {
                update({pass: 2, message: 'Checking for comments missed in the first pass…'});
                await env.sleep(env.apiDelay());
                const again = await request(COMMENT_LIST, {aweme_id: videoId, cursor: 0, count: PAGE_SIZE});
                reason = again ? await walkComments(videoId, again, 0, options, startPath, missing) : interrupted(startPath) || REFUSED;
            }
            if (reason) return finish(stopState(reason), reason);
            if (options.includeReplies && options.maxReplies !== Infinity) {
                return finish('done', `Loaded ${status.comments} comments and ${status.replies} replies (at most ${options.maxReplies} per comment, as set for this run).`);
            }
            if (!incomplete()) return finish('done', 'All comments loaded.');
            finish('done', `Loaded ${collected()} of ${status.total} (${Math.floor(collected() / status.total * 100)}%). ` +
                'TikTok did not return the rest; these are probably deleted, hidden or filtered comments.');
        }

        // What scrolling loads and counts, per job. The first key is the one
        // the limit applies to.
        const SCROLL_JOBS = {
            comments: {keys: ['comments', 'replies'], noun: 'comments', limit: 'Reached the comment limit.',
                prepare: () => { if (env.counts().comments === 0) env.openComments(); },
                step: options => { if (options.includeReplies) env.expandReplies(); env.scroll(); }},
            hashtag: {keys: ['videos'], noun: 'videos', limit: 'Reached the video limit.', prepare: () => {}, step: () => env.scrollPage()}
        };

        async function runScroll(job, options, startPath) {
            let stalls = 0;
            job.prepare();
            while (!stopRequested) {
                if (env.path() !== startPath) return finish('stopped', 'The page changed, so loading stopped.');
                // A captcha hides the list; waiting for it is not a stall.
                if (env.captcha && env.captcha()) {
                    setCaptcha(true);
                    await env.sleep(CAPTCHA_WAIT_MS);
                    continue;
                }
                setCaptcha(false);
                const before = env.counts();
                if (before[job.keys[0]] >= options.max) return finish('done', job.limit);
                job.step(options);
                await env.sleep(env.delay());
                const after = env.counts();
                update(Object.fromEntries(job.keys.map(key => [key, after[key]])));
                // Only growth resets the stall counter: a button that does
                // nothing when clicked must not keep the loop alive forever.
                stalls = job.keys.some(key => after[key] > before[key]) ? 0 : stalls + 1;
                if (stalls >= STALL_ROUNDS) {
                    return finish('done', `No more ${job.noun} appeared. If TikTok shows a captcha, solve it and start again.`);
                }
            }
            finish('stopped', 'Stopped.');
        }

        async function run(rawOptions, startPath) {
            const options = {
                max: Number(rawOptions.max) > 0 ? Number(rawOptions.max) : Infinity,
                includeReplies: rawOptions.includeReplies !== false,
                // Replies per thread (Apify's maxRepliesPerComment); API mode only.
                maxReplies: Number(rawOptions.maxReplies) > 0 ? Number(rawOptions.maxReplies) : Infinity,
                // The extension always sends its "Direct requests" setting
                // (off by default); without it the loader tries direct first.
                direct: rawOptions.direct !== false
            };
            const tag = env.hashtag();
            const videoId = env.videoId();
            if (tag || !options.direct) {
                // Scrolling only: the page sends its own requests, which the
                // extension captures. The target comes from the page.
                if (videoId) update({total: env.pageCommentCount(videoId)});
                update({mode: 'scroll', message: tag ? 'Scrolling the hashtag page…' : 'Scrolling the comments…'});
                return runScroll(tag ? SCROLL_JOBS.hashtag : SCROLL_JOBS.comments, options, startPath);
            }
            if (videoId) {
                // The video's own metadata, so it is captured even when the page
                // got it from an earlier (filtered) feed or profile response. Its
                // comment count is the collection target. It comes from the
                // video's public page (requested with cookies, see VIDEO_PAGE in
                // zs-background.js): TikTok's detail API (/api/item/detail/)
                // answers cookieless requests with an empty body. A refusal here
                // only matters for the comments below.
                update({requests: status.requests + 1, message: 'Loading the video details…'});
                try {
                    const page = await env.fetchPage(env.path().match(VIDEO_PAGE)[0], {});
                    if (page && page.text) countSaved(page);
                    const detail = videoDetail(page.text.match(REHYDRATION)[1]);
                    const code = Number(detail.statusCode) || 0;
                    if (code === 10204) return skip('deleted');
                    // Other codes (region blocks, for example) are not mapped
                    // yet; TikTok's own words go into the status.
                    if (code) update({lastError: `TikTok's video page: status ${code}${detail.statusMsg ? ` (${detail.statusMsg})` : ''}.`});
                    const item = detail.itemInfo && detail.itemInfo.itemStruct;
                    if (item && String(item.id) === videoId) {
                        if (restricted(item)) return skip('private');
                        update({total: commentCount(item)});
                    }
                } catch (_) { /* optional */ }
                // What earlier runs stored counts as loaded; see `missing` in runApi.
                if (env.known) seed(await env.known(videoId).catch(() => null));
                if (!status.total) update({total: env.pageCommentCount(videoId)});
            }
            if (resumeAt) update({message: `Continuing at position ${resumeAt} of the comment list…`});
            const first = videoId ? await request(COMMENT_LIST, {aweme_id: videoId, cursor: resumeAt, count: PAGE_SIZE}) : null;
            if (first) {
                const total = Number(first.total);
                if (!status.total && Number.isFinite(total) && total > 0) update({total});
                update({mode: 'api', message: resumeAt ? `Loading comments directly from TikTok, from position ${resumeAt}…` : 'Loading comments directly from TikTok…'});
                return runApi(videoId, first, options, startPath);
            }
            // A batch run in the background has no page to scroll.
            if (!env.scroll) return finish('done', REFUSED);
            update({mode: 'scroll', message: 'Direct loading was refused; scrolling the comments instead…'});
            return runScroll(SCROLL_JOBS.comments, options, startPath);
        }

        function begin(message) {
            stopRequested = false;
            running = true;
            runPath = env.path();
            status = {state: 'running', job: env.hashtag() ? 'hashtag' : 'comments', mode: null, videoId: env.videoId(),
                hashtag: env.hashtag(), videos: 0, comments: 0, replies: 0, total: null,
                saved: 0, known: 0, requests: 0, retries: 0, startedAt: env.now(), endedAt: null, lastError: null, message: 'Starting…'};
            topIds = new Set();
            threads = new Map();
            samples = [];
            finished = new Set();
            finishedNow = [];
            resumeAt = 0;
            run(message.options || {}, runPath)
                .catch(error => finish('error', String(error && error.message || error)))
                .finally(() => {
                    running = false;
                    const next = pendingStart;
                    pendingStart = null;
                    if (next) begin(next);
                });
        }

        function command(message) {
            const action = message && message.action;
            if (action === 'start') {
                if (!running) begin(message);
                // A different video in the same tab (TikTok switches without
                // reloading): finish the current run, then start the new one.
                else if (env.path() !== runPath) { stopRequested = true; pendingStart = message; }
            } else if (action === 'stop' && running) {
                // Takes effect at the next check, after the current request.
                stopRequested = true;
                pendingStart = null;
                update({message: 'Stopping…'});
            }
            return Object.assign({}, status, {now: env.now()});
        }

        return {command};
    }

    // Short description of a refused direct request, shown in the status line
    // so a live failure can be diagnosed (HTTP error, empty body, error code).
    function refusal(page, data, code) {
        if (!page) return 'no response';
        if (page.cooldownUntil) return 'not sent: TikTok refused a request (HTTP 403/429) a moment ago, so requests pause for a few minutes';
        if (page.status >= 400) return `HTTP ${page.status}`;
        if (!page.text) return 'empty response';
        if (!data || typeof data !== 'object') return 'not JSON';
        const text = data.status_msg || data.statusMsg;
        return `status code ${code}${text ? ` (${String(text).slice(0, 80)})` : ''}`;
    }

    // Posts TikTok marks as private, secret or friends-only, or whose author's
    // account is private, are not collected (research ethics; the same rule
    // as the Tidal Tales 2.2.7 fork). The background uses it too.
    function restricted(item) {
        const author = item && item.author && typeof item.author === 'object' ? item.author : {};
        return Boolean(item) && [item.privateItem, item.secret, item.forFriend, author.privateAccount, author.secret].includes(true);
    }

    // The video described by a page's rehydration JSON, if it is `videoId`
    // (TikTok switches videos without reloading the page).
    function videoDetail(json) {
        return JSON.parse(json).__DEFAULT_SCOPE__['webapp.video-detail'];
    }
    function rehydratedItem(json, videoId) {
        const item = videoDetail(json).itemInfo.itemStruct;
        return String(item.id) === videoId ? item : null;
    }

    // A positive TikTok counter from statsV2 or stats, or null.
    function statCount(holder, key) {
        const stats = holder && (holder.statsV2 || holder.stats) || {};
        const count = Number(stats[key]);
        return Number.isFinite(count) && count > 0 ? count : null;
    }
    const commentCount = item => statCount(item, 'commentCount');

    // Reads "1308", "1,308", "14.1K", "1,2 Tsd." or "2 Mio." as a number.
    function parseCount(text) {
        // A unit only counts when no other letter follows ("1308 Kommentare").
        const match = String(text || '').replace(/\s+/g, ' ').match(/(\d+(?:[.,]\d+)*)\s*(k|tsd|mio|m)?\.?(?![a-zäöüß])/i);
        if (!match) return null;
        const unit = (match[2] || '').toLowerCase();
        let number = match[1];
        if (unit) number = number.replace(',', '.');
        else number = number.replace(/[.,]/g, '');
        const value = Number(number) * (unit.startsWith('k') || unit.startsWith('t') ? 1000 : unit.startsWith('m') ? 1e6 : 1);
        return Number.isFinite(value) && value > 0 ? Math.round(value) : null;
    }

    function domEnv(document, window) {
        const all = selector => Array.from(document.querySelectorAll(selector));

        function scrollableAncestor(element) {
            for (let node = element && element.parentElement; node; node = node.parentElement) {
                const overflow = window.getComputedStyle(node).overflowY;
                if ((overflow === 'auto' || overflow === 'scroll') && node.scrollHeight > node.clientHeight + 10) return node;
            }
            return null;
        }

        // TikTok loads more when the end of a list comes into view. If the
        // list is already at its end (a load was slow or failed), scrolling
        // there again changes nothing, so step back up this round; the next
        // round brings the end into view again.
        function toEnd(target) {
            if (!target) return;
            const atEnd = target.scrollTop + target.clientHeight >= target.scrollHeight - 5;
            target.scrollTop = atEnd ? Math.max(0, target.scrollHeight - target.clientHeight - NUDGE_PX) : target.scrollHeight;
        }

        return {
            now: () => Date.now(),
            path: () => window.location.pathname,
            // TikTok's captcha is a modal whose ids and classes contain
            // "captcha" (e.g. captcha-verify-container); matched loosely, and
            // only when it is actually shown at a usable size.
            captcha: () => all('[id*="captcha" i], [class*="captcha" i]').some(node => {
                const box = node.getBoundingClientRect();
                return box.width > 100 && box.height > 100;
            }),
            reportCaptcha: on => browser.runtime.sendMessage({type: 'tidal-captcha', on}).catch(() => {}),
            videoId: () => (window.location.pathname.match(/^\/@[^/]+\/(?:video|photo)\/(\d+)/) || [])[1] || null,
            hashtag() {
                const match = window.location.pathname.match(/^\/tag\/([^/]+)/);
                try { return match ? decodeURIComponent(match[1]).toLowerCase() : null; } catch (_) { return null; }
            },
            // From the page: its rehydration data (only if it describes this
            // video), else the count shown next to the comment icon, which may
            // be rounded ("14.1K"). A video page also holds the feed's other
            // videos, so only a count on screen belongs to the open one.
            pageCommentCount(videoId) {
                try {
                    const script = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
                    const count = commentCount(rehydratedItem(script.textContent, videoId));
                    if (count) return count;
                } catch (_) { /* fall back to the visible count */ }
                const shown = all(SELECTORS.commentCount).find(element => {
                    const box = element.getBoundingClientRect();
                    return box.width > 0 && box.bottom > 0 && box.top < window.innerHeight;
                });
                return shown ? parseCount(shown.textContent) : null;
            },
            // Sent by the extension's background, without cookies: TikTok
            // answers unsigned requests without a session but refuses unsigned
            // ones that carry the browser's TikTok cookies.
            fetchPage: (path, params) => browser.runtime.sendMessage({type: 'tidal-direct-get', path, params}),
            known: videoId => browser.runtime.sendMessage({type: 'tidal-known-comments', videoId}),
            saveProgress: (videoId, threads, cursor) => browser.runtime.sendMessage({type: 'tidal-video-progress', videoId, threads, cursor}),
            counts: () => ({comments: all(SELECTORS.topComment).length, replies: all(SELECTORS.reply).length,
                videos: all(SELECTORS.hashtagVideo).length}),
            openComments() {
                const button = document.querySelector(SELECTORS.openComments);
                if (button) button.click();
            },
            expandReplies() {
                // Click innermost labels only; the click bubbles to the handler.
                for (const area of all(SELECTORS.replyButtonArea)) {
                    for (const element of [area, ...area.querySelectorAll('*')]) {
                        if (element.children.length) continue;
                        const text = (element.textContent || '').trim();
                        if (text && text.length < 60 && EXPAND_TEXT.test(text) && !HIDE_TEXT.test(text)) element.click();
                    }
                }
            },
            // Scroll the comment panel to its very end, where TikTok's
            // infinite-scroll trigger sits. Only one scroll per round: a second
            // one (e.g. scrollIntoView on the last top-level comment) would jump
            // back above its expanded replies before TikTok notices the end.
            scroll() {
                const comments = all(SELECTORS.topComment);
                toEnd(scrollableAncestor(comments[comments.length - 1]) || document.scrollingElement);
            },
            scrollPage: () => toEnd(document.scrollingElement),
            // Jittered pauses: short between API pages, human-paced for scrolling.
            apiDelay: () => 300 + Math.random() * 400,
            delay: () => 1200 + Math.random() * 1000,
            sleep: ms => new Promise(resolve => setTimeout(resolve, ms))
        };
    }

    root.tidalCommentLoaderFactory = createLoader;
    root.tidalParseCount = parseCount;
    root.tidalRestricted = restricted;
    root.tidalReplyParallel = REPLY_PARALLEL;
    if (typeof document !== 'undefined' && !root.tidalCommentLoader) {
        root.tidalCommentLoader = createLoader(domEnv(document, window));
    }
})(globalThis);
