/* Loads data for the open TikTok page so the extension can capture it:
 * - on a video page, the video's metadata and all of its comments;
 * - on a hashtag page (/tag/<name>), every video TikTok lists for the hashtag
 *   (stored as sampling candidates by the extension).
 *
 * Two modes:
 * - API (fast): request TikTok's video detail, comment and reply endpoints
 *   page by page from inside the tab, as TikTok's own web page does. Firefox's
 *   content.fetch sends them with the page's origin and cookies. Every page is
 *   handed straight to the extension's capture code, which reports how many
 *   items it stored.
 * - Scroll (fallback): if TikTok refuses the direct requests (for example
 *   because it starts requiring signed URLs), scroll the comment list and
 *   expand reply threads so the page issues its own signed requests, which the
 *   extension's response listener captures.
 *
 * Injected on demand (popup button, or automatically when a video opens) via
 * tabs.executeScript. Re-injection is harmless: the loader installs once per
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
        reply: '[data-e2e="comment-level-2"]',
        openComments: '[data-e2e="comment-icon"]',
        replyButtonArea: '[class*="ViewRepliesContainer"], [class*="ReplyActionContainer"], [class*="ViewMoreReplies"]'
    };
    // English and German UI labels for "View N replies" / "View more" and "Hide".
    const EXPAND_TEXT = /\b(view|show|load)\b|antwort|weitere|mehr/i;
    const HIDE_TEXT = /\bhide\b|ausblenden|verbergen/i;

    const VIDEO_DETAIL = '/api/item/detail/';
    const COMMENT_LIST = '/api/comment/list/';
    const REPLY_LIST = '/api/comment/list/reply/';
    const CHALLENGE_DETAIL = '/api/challenge/detail/';
    const CHALLENGE_ITEMS = '/api/challenge/item_list/';
    const PAGE_SIZE = 50;
    const HASHTAG_PAGE_SIZE = 30;
    // Query parameters that are per-request or signatures; everything else is
    // copied from the page's own most recent comment or hashtag request.
    const PER_REQUEST_PARAMS = new Set(['X-Bogus', 'X-Gnarly', '_signature', 'cursor', 'count', 'aweme_id', 'item_id',
        'itemId', 'comment_id', 'challengeID', 'challengeName']);
    const PAGE_REQUEST = /\/api\/(?:comment\/list|challenge\/item_list)\//;
    const RETRIES = 2;
    const REFUSED = 'TikTok stopped answering (rate limit or captcha). Wait a while, then start again.';

    // Scroll rounds without new comments before the list counts as finished. A
    // captcha or rate limit also looks like a stall, so the message says so.
    const STALL_ROUNDS = 6;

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
            update({state, message, endedAt: env.now()});
        }

        // Hand a fetched page to the extension; a failure is reported in the
        // status but does not stop loading.
        async function deliver(page) {
            try {
                const stored = await env.deliver(page.url, page.text);
                update({saved: status.saved + (Number(stored) || 0)});
            } catch (error) {
                update({lastError: `Saving failed: ${error && error.message || error}`});
            }
        }

        // An empty body, invalid JSON or a non-zero status_code is TikTok's
        // way of refusing; retry with backoff before giving up.
        async function request(path, params) {
            for (let attempt = 0; attempt <= RETRIES; attempt++) {
                if (attempt) {
                    update({retries: status.retries + 1});
                    await env.sleep(2000 * attempt);
                }
                update({requests: status.requests + 1});
                let page = null;
                try { page = await env.fetchPage(path, params); } catch (_) { /* treated as a refusal */ }
                let data = null;
                try { data = page && page.text ? JSON.parse(page.text) : null; } catch (_) { /* refusal */ }
                const code = data && typeof data === 'object' ? (data.status_code != null ? data.status_code : data.statusCode) : 1;
                if (data && typeof data === 'object' && (code == null || Number(code) === 0)) {
                    await deliver(page);
                    return data;
                }
            }
            return null;
        }

        function interrupted(startPath) {
            if (stopRequested) return 'Stopped.';
            if (env.path() !== startPath) return 'The page changed, so loading stopped.';
            return null;
        }

        async function loadReplies(videoId, commentId, startPath) {
            let cursor = 0;
            for (;;) {
                await env.sleep(env.apiDelay());
                const reason = interrupted(startPath);
                if (reason) return reason;
                const page = await request(REPLY_LIST, {item_id: videoId, comment_id: commentId, cursor, count: PAGE_SIZE});
                if (!page) return REFUSED;
                update({replies: status.replies + (Array.isArray(page.comments) ? page.comments.length : 0)});
                const next = Number(page.cursor);
                if (!page.has_more || !(next > cursor)) return null;
                cursor = next;
            }
        }

        function stopState(reason) {
            return reason === 'Stopped.' ? 'stopped' : 'done';
        }

        async function runApi(videoId, first, options, startPath) {
            let page = first;
            let cursor = 0;
            for (;;) {
                const comments = Array.isArray(page.comments) ? page.comments : [];
                update({comments: status.comments + comments.length});
                if (options.includeReplies) {
                    for (const comment of comments) {
                        if (!(Number(comment && comment.reply_comment_total) > 0) || comment.cid == null) continue;
                        const reason = await loadReplies(videoId, String(comment.cid), startPath);
                        if (reason) return finish(stopState(reason), reason);
                    }
                }
                if (status.comments >= options.max) return finish('done', 'Reached the comment limit.');
                const next = Number(page.cursor);
                if (!page.has_more || !(next > cursor)) return finish('done', 'All comments loaded.');
                cursor = next;
                await env.sleep(env.apiDelay());
                const reason = interrupted(startPath);
                if (reason) return finish(stopState(reason), reason);
                page = await request(COMMENT_LIST, {aweme_id: videoId, cursor, count: PAGE_SIZE});
                if (!page) return finish('done', REFUSED);
            }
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

        // TikTok's hashtag video list is ranked and capped by TikTok; "total"
        // is its overall video count for the hashtag, usually far higher.
        async function runHashtag(tag, options, startPath) {
            let info = env.challengeInfo();
            if (!info) {
                const detail = await request(CHALLENGE_DETAIL, {challengeName: tag});
                const challenge = detail && detail.challengeInfo;
                if (challenge && challenge.challenge && challenge.challenge.id != null) {
                    info = {id: String(challenge.challenge.id), total: videoCount(challenge)};
                }
            }
            let page = info ? await request(CHALLENGE_ITEMS, {challengeID: info.id, cursor: 0, count: HASHTAG_PAGE_SIZE}) : null;
            if (!page) {
                update({mode: 'scroll', message: 'Direct loading was refused; scrolling the hashtag page instead…'});
                return runScroll(SCROLL_JOBS.hashtag, options, startPath);
            }
            update({mode: 'api', total: info.total, message: `Collecting videos for #${tag}…`});
            let cursor = 0;
            for (;;) {
                update({videos: status.videos + (Array.isArray(page.itemList) ? page.itemList.length : 0)});
                if (status.videos >= options.max) return finish('done', 'Reached the video limit.');
                const next = Number(page.cursor);
                if (!page.hasMore || !(next > cursor)) return finish('done', `TikTok lists no more videos for #${tag}.`);
                cursor = next;
                await env.sleep(env.apiDelay());
                const reason = interrupted(startPath);
                if (reason) return finish(stopState(reason), reason);
                page = await request(CHALLENGE_ITEMS, {challengeID: info.id, cursor, count: HASHTAG_PAGE_SIZE});
                if (!page) return finish('done', REFUSED);
            }
        }

        async function run(rawOptions, startPath) {
            const options = {
                max: Number(rawOptions.max) > 0 ? Number(rawOptions.max) : Infinity,
                includeReplies: rawOptions.includeReplies !== false
            };
            const tag = env.hashtag();
            if (tag) return runHashtag(tag, options, startPath);
            const videoId = env.videoId();
            if (videoId) {
                // The video's own metadata, so it is captured even when the page
                // got it from an earlier (filtered) feed or profile response.
                // A refusal here only matters for the comments below.
                try {
                    const page = await env.fetchPage(VIDEO_DETAIL, {itemId: videoId});
                    update({requests: status.requests + 1});
                    if (page && page.text) await deliver(page);
                } catch (_) { /* optional */ }
            }
            const first = videoId ? await request(COMMENT_LIST, {aweme_id: videoId, cursor: 0, count: PAGE_SIZE}) : null;
            if (first) {
                const total = Number(first.total);
                update({mode: 'api', total: Number.isFinite(total) && total > 0 ? total : null,
                    message: 'Loading comments directly from TikTok…'});
                return runApi(videoId, first, options, startPath);
            }
            update({mode: 'scroll', message: 'Direct loading was refused; scrolling the comments instead…'});
            return runScroll(SCROLL_JOBS.comments, options, startPath);
        }

        function begin(message) {
            stopRequested = false;
            running = true;
            runPath = env.path();
            status = {state: 'running', job: env.hashtag() ? 'hashtag' : 'comments', mode: null, videoId: env.videoId(),
                hashtag: env.hashtag(), videos: 0, comments: 0, replies: 0, total: null,
                saved: 0, requests: 0, retries: 0, startedAt: env.now(), endedAt: null, lastError: null, message: 'Starting…'};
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
                stopRequested = true;
                pendingStart = null;
            }
            return Object.assign({}, status, {now: env.now()});
        }

        return {command};
    }

    function videoCount(challengeInfo) {
        const stats = challengeInfo.statsV2 || challengeInfo.stats || {};
        const count = Number(stats.videoCount);
        return Number.isFinite(count) && count > 0 ? count : null;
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

        // Reuse the parameters of the page's own comment request (device and
        // session identifiers), which makes a direct request look ordinary.
        function pageParams() {
            const params = {aid: '1988', app_name: 'tiktok_web', device_platform: 'web_pc'};
            let latest = null;
            try {
                for (const entry of window.performance.getEntriesByType('resource')) {
                    if (PAGE_REQUEST.test(String(entry.name))) latest = entry.name;
                }
                if (latest) {
                    for (const [key, value] of new URL(latest).searchParams) {
                        if (!PER_REQUEST_PARAMS.has(key)) params[key] = value;
                    }
                }
            } catch (_) { /* fall back to the minimal parameters */ }
            return params;
        }

        // content.fetch (Firefox) sends the request as the page would; a plain
        // content-script fetch would carry the extension's origin instead.
        const pageFetch = typeof content !== 'undefined' && content && typeof content.fetch === 'function'
            ? (url, init) => content.fetch(url, init) : (url, init) => fetch(url, init);

        return {
            now: () => Date.now(),
            path: () => window.location.pathname,
            videoId: () => (window.location.pathname.match(/^\/@[^/]+\/(?:video|photo)\/(\d+)/) || [])[1] || null,
            hashtag() {
                const match = window.location.pathname.match(/^\/tag\/([^/]+)/);
                try { return match ? decodeURIComponent(match[1]).toLowerCase() : null; } catch (_) { return null; }
            },
            // The tag page embeds the challenge ID in its rehydration data.
            challengeInfo() {
                try {
                    const script = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
                    const scope = JSON.parse(script.textContent).__DEFAULT_SCOPE__;
                    const info = scope['webapp.challenge-detail'].challengeInfo;
                    return info.challenge.id != null ? {id: String(info.challenge.id), total: videoCount(info)} : null;
                } catch (_) { return null; }
            },
            async fetchPage(path, params) {
                const url = new URL(path, window.location.origin);
                for (const [key, value] of Object.entries(Object.assign(pageParams(), params))) url.searchParams.set(key, String(value));
                const response = await pageFetch(url.href, {credentials: 'include'});
                if (!response.ok) return null;
                return {url: url.href, text: await response.text()};
            },
            deliver: (url, text) => browser.runtime.sendMessage({type: 'tidal-loader-page', url, body: text}),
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
            scroll() {
                const comments = all(SELECTORS.topComment);
                const last = comments[comments.length - 1];
                const container = scrollableAncestor(last);
                if (container) container.scrollTop = container.scrollHeight;
                else window.scrollTo(0, document.documentElement.scrollHeight);
                if (last) last.scrollIntoView({block: 'end'});
            },
            scrollPage: () => window.scrollTo(0, document.documentElement.scrollHeight),
            // Jittered pauses: short between API pages, human-paced for scrolling.
            apiDelay: () => 300 + Math.random() * 400,
            delay: () => 1200 + Math.random() * 1000,
            sleep: ms => new Promise(resolve => setTimeout(resolve, ms))
        };
    }

    root.tidalCommentLoaderFactory = createLoader;
    if (typeof document !== 'undefined' && !root.tidalCommentLoader) {
        root.tidalCommentLoader = createLoader(domEnv(document, window));
    }
})(globalThis);
