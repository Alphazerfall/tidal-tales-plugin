/* Loads data for the open TikTok page so the extension can capture it:
 * - on a video page, the video's metadata and all of its comments;
 * - on a hashtag page (/tag/<name>), every video TikTok lists for the hashtag
 *   (stored as sampling candidates by the extension).
 *
 * Two modes:
 * - API (fast): request TikTok's video detail, comment and reply endpoints
 *   page by page from inside the tab, as TikTok's own web page does. They go
 *   through the page's own XMLHttpRequest, so TikTok's script signs them as it
 *   signs the page's requests. Every page is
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
        commentCount: '[data-e2e="comment-count"], [data-e2e="browse-comment-count"]',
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
    const PAGE_REQUEST_WAIT_S = 10;
    const PAGE_GET_TIMEOUT_MS = 15000;
    // Share of TikTok's comment count that counts as complete; the count is
    // cached by TikTok and includes comments it no longer serves.
    const COMPLETE_SHARE = 0.98;
    const REFUSED = 'TikTok stopped answering (rate limit or captcha). Wait a while, then start again.';

    // Scroll rounds without new comments before the list counts as finished. A
    // captcha or rate limit also looks like a stall, so the message says so.
    // Rounds alternate between the end and a step back (NUDGE_PX), so this
    // gives TikTok five chances to load more, about 15-20 s.
    const STALL_ROUNDS = 10;
    const NUDGE_PX = 600;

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
            let why = 'no response';
            for (let attempt = 0; attempt <= RETRIES; attempt++) {
                if (attempt) {
                    update({retries: status.retries + 1});
                    await env.sleep(2000 * attempt);
                }
                update({requests: status.requests + 1});
                let page = null;
                try { page = await env.fetchPage(path, params); } catch (error) { why = String(error && error.message || error); continue; }
                let data = null;
                try { data = page && page.text ? JSON.parse(page.text) : null; } catch (_) { /* refusal */ }
                const code = data && typeof data === 'object' ? (data.status_code != null ? data.status_code : data.statusCode) : 1;
                if (data && typeof data === 'object' && (code == null || Number(code) === 0)) {
                    await deliver(page);
                    return data;
                }
                why = refusal(page, data, code);
            }
            update({lastError: `TikTok's answer to ${path}: ${why}.`});
            return null;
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
        }

        function collected() {
            return status.comments + status.replies;
        }

        async function loadReplies(videoId, commentId, startPath) {
            let cursor = 0;
            for (;;) {
                await env.sleep(env.apiDelay());
                const reason = interrupted(startPath);
                if (reason) return reason;
                const page = await request(REPLY_LIST, {item_id: videoId, comment_id: commentId, cursor, count: PAGE_SIZE});
                if (!page) return REFUSED;
                countPage(page.comments, commentId);
                const next = Number(page.cursor);
                if (!page.has_more || !(next > cursor)) return null;
                cursor = next;
            }
        }

        function stopState(reason) {
            return reason === 'Stopped.' ? 'stopped' : 'done';
        }

        // One walk through the top-level list, loading the reply threads that
        // `wantReplies` selects. Returns null when the list ended, otherwise
        // the reason it stopped early.
        async function walkComments(videoId, first, options, startPath, wantReplies) {
            let page = first;
            let cursor = 0;
            for (;;) {
                const comments = Array.isArray(page.comments) ? page.comments : [];
                countPage(comments, null);
                if (options.includeReplies) {
                    for (const comment of comments) {
                        const expected = Number(comment && comment.reply_comment_total) || 0;
                        if (!expected || comment.cid == null || !wantReplies(String(comment.cid), expected)) continue;
                        const reason = await loadReplies(videoId, String(comment.cid), startPath);
                        if (reason) return reason;
                    }
                }
                if (status.comments >= options.max) return 'Reached the comment limit.';
                const next = Number(page.cursor);
                if (!page.has_more || !(next > cursor)) return null;
                cursor = next;
                await env.sleep(env.apiDelay());
                const reason = interrupted(startPath);
                if (reason) return reason;
                page = await request(COMMENT_LIST, {aweme_id: videoId, cursor, count: PAGE_SIZE});
                if (!page) return REFUSED;
            }
        }

        function incomplete() {
            return Boolean(status.total) && collected() < status.total * COMPLETE_SHARE;
        }

        // TikTok's comment count includes replies. If the first pass falls
        // short, a second pass re-reads the list (new or reordered comments)
        // and every reply thread that returned fewer replies than announced.
        async function runApi(videoId, first, options, startPath) {
            let reason = await walkComments(videoId, first, options, startPath, () => true);
            if (!reason && options.includeReplies && options.max === Infinity && incomplete()) {
                update({pass: 2, message: 'Checking for comments missed in the first pass…'});
                await env.sleep(env.apiDelay());
                const again = await request(COMMENT_LIST, {aweme_id: videoId, cursor: 0, count: PAGE_SIZE});
                reason = again ? await walkComments(videoId, again, options, startPath,
                    (parentId, expected) => thread(parentId).size < expected) : REFUSED;
            }
            if (reason) return finish(stopState(reason), reason);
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
                includeReplies: rawOptions.includeReplies !== false,
                // The extension always sends its "Direct requests" setting
                // (off by default); without it the loader tries direct first.
                direct: rawOptions.direct !== false
            };
            const tag = env.hashtag();
            const videoId = env.videoId();
            if (!options.direct) {
                // Scrolling only: the page sends its own requests, which the
                // extension captures. The target comes from the page.
                if (videoId) update({total: env.pageCommentCount(videoId)});
                update({mode: 'scroll', message: tag ? 'Scrolling the hashtag page…' : 'Scrolling the comments…'});
                return runScroll(tag ? SCROLL_JOBS.hashtag : SCROLL_JOBS.comments, options, startPath);
            }
            if (tag) return runHashtag(tag, options, startPath);
            if (videoId) {
                // The video's own metadata, so it is captured even when the page
                // got it from an earlier (filtered) feed or profile response. Its
                // comment count is the collection target. A refusal here only
                // matters for the comments below.
                update({requests: status.requests + 1, message: 'Loading the video details…'});
                try {
                    const page = await env.fetchPage(VIDEO_DETAIL, {itemId: videoId});
                    if (page && page.text) {
                        await deliver(page);
                        update({total: commentCount(JSON.parse(page.text).itemInfo.itemStruct)});
                    }
                } catch (_) { /* optional */ }
                if (!status.total) update({total: env.pageCommentCount(videoId)});
                // Direct requests copy the page's own request parameters. Right
                // after a video opens the page has not asked for comments yet,
                // so give it a few seconds.
                for (let i = 0; i < PAGE_REQUEST_WAIT_S && !env.pageRequestSeen(); i++) {
                    update({message: 'Waiting for the page to load its comments…'});
                    await env.sleep(1000);
                }
            }
            const first = videoId ? await request(COMMENT_LIST, {aweme_id: videoId, cursor: 0, count: PAGE_SIZE}) : null;
            if (first) {
                const total = Number(first.total);
                if (!status.total && Number.isFinite(total) && total > 0) update({total});
                update({mode: 'api', message: 'Loading comments directly from TikTok…'});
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
            topIds = new Set();
            threads = new Map();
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
        if (page.status >= 400) return `HTTP ${page.status}`;
        if (!page.text) return 'empty response';
        if (!data || typeof data !== 'object') return 'not JSON';
        const text = data.status_msg || data.statusMsg;
        return `status code ${code}${text ? ` (${String(text).slice(0, 80)})` : ''}`;
    }

    // TikTok's comment count for a video item (stats or statsV2), or null.
    function commentCount(item) {
        const stats = item && (item.statsV2 || item.stats) || {};
        const count = Number(stats.commentCount);
        return Number.isFinite(count) && count > 0 ? count : null;
    }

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

        // The page's most recent comment or hashtag request. An observer is
        // used because Firefox stops filling performance.getEntries() after 250
        // resources, which TikTok reaches quickly; observers still see them.
        let latestPageRequest = null;
        try {
            new window.PerformanceObserver(list => {
                for (const entry of list.getEntries()) if (PAGE_REQUEST.test(String(entry.name))) latestPageRequest = entry.name;
            }).observe({type: 'resource', buffered: true});
        } catch (_) { /* direct requests then use the minimal parameters */ }

        // TikTok loads more when the end of a list comes into view. If the
        // list is already at its end (a load was slow or failed), scrolling
        // there again changes nothing, so step back up this round; the next
        // round brings the end into view again.
        function toEnd(target) {
            if (!target) return;
            const atEnd = target.scrollTop + target.clientHeight >= target.scrollHeight - 5;
            target.scrollTop = atEnd ? Math.max(0, target.scrollHeight - target.clientHeight - NUDGE_PX) : target.scrollHeight;
        }

        // Reuse the parameters of the page's own request (device and session
        // identifiers, msToken), which makes a direct request look ordinary.
        function pageParams() {
            const params = {aid: '1988', app_name: 'tiktok_web', device_platform: 'web_pc'};
            try {
                if (latestPageRequest) {
                    for (const [key, value] of new URL(latestPageRequest).searchParams) {
                        if (!PER_REQUEST_PARAMS.has(key)) params[key] = value;
                    }
                }
            } catch (_) { /* fall back to the minimal parameters */ }
            return params;
        }

        // TikTok's security script signs the page's own API requests (X-Bogus,
        // X-Gnarly) by hooking its XMLHttpRequest; unsigned requests get an
        // empty answer. So requests go through the page's XMLHttpRequest
        // (reachable via wrappedJSObject in Firefox) and are signed the same
        // way. ponytail: assumes the hook is on XMLHttpRequest; if TikTok moves
        // it to fetch only, call the page's fetch here instead.
        const PageXHR = window.wrappedJSObject && window.wrappedJSObject.XMLHttpRequest;
        // Polled instead of event listeners: callbacks handed to the page's
        // (wrapped) XMLHttpRequest were never called back, which left the
        // loader hanging. The timeout keeps a lost request from blocking it.
        async function pageGet(url) {
            const xhr = new PageXHR();
            xhr.open('GET', url);
            xhr.withCredentials = true;
            xhr.send();
            const deadline = Date.now() + PAGE_GET_TIMEOUT_MS;
            while (xhr.readyState !== 4) {
                if (Date.now() > deadline) {
                    try { xhr.abort(); } catch (_) { /* already gone */ }
                    throw new Error('no answer within 15 s');
                }
                await new Promise(resolve => setTimeout(resolve, 100));
            }
            if (!xhr.status) throw new Error('network error');
            return {status: xhr.status, text: String(xhr.responseText || '')};
        }
        // Without wrappedJSObject: content.fetch sends with the page's origin,
        // a plain content-script fetch would carry the extension's.
        async function plainGet(url) {
            const init = {credentials: 'include'};
            const response = await (typeof content !== 'undefined' && content && typeof content.fetch === 'function'
                ? content.fetch(url, init) : fetch(url, init));
            return {status: response.status, text: await response.text()};
        }

        return {
            now: () => Date.now(),
            path: () => window.location.pathname,
            videoId: () => (window.location.pathname.match(/^\/@[^/]+\/(?:video|photo)\/(\d+)/) || [])[1] || null,
            hashtag() {
                const match = window.location.pathname.match(/^\/tag\/([^/]+)/);
                try { return match ? decodeURIComponent(match[1]).toLowerCase() : null; } catch (_) { return null; }
            },
            // From the page: its rehydration data (only if it describes this
            // video; TikTok switches videos without reloading), else the count
            // shown next to the comment icon, which may be rounded ("14.1K").
            pageCommentCount(videoId) {
                try {
                    const script = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
                    const item = JSON.parse(script.textContent).__DEFAULT_SCOPE__['webapp.video-detail'].itemInfo.itemStruct;
                    if (String(item.id) === videoId && commentCount(item)) return commentCount(item);
                } catch (_) { /* fall back to the visible count */ }
                const shown = document.querySelector(SELECTORS.commentCount);
                return shown ? parseCount(shown.textContent) : null;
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
            pageRequestSeen: () => Boolean(latestPageRequest),
            async fetchPage(path, params) {
                const url = new URL(path, window.location.origin);
                for (const [key, value] of Object.entries(Object.assign(pageParams(), params))) url.searchParams.set(key, String(value));
                const response = await (PageXHR ? pageGet : plainGet)(url.href);
                // An error status keeps its code (for the status line) but no body.
                return {url: url.href, status: response.status, text: response.status < 400 ? response.text : ''};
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
    if (typeof document !== 'undefined' && !root.tidalCommentLoader) {
        root.tidalCommentLoader = createLoader(domEnv(document, window));
    }
})(globalThis);
