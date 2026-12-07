/* Loads all comments of an open TikTok video so the extension's existing
 * response listener captures them; this script never stores or sends
 * comment data itself.
 *
 * Two modes:
 * - API (fast): request TikTok's comment and reply list endpoints page by
 *   page from inside the tab, as the page itself does. Firefox's
 *   content.fetch sends them with the page's origin and cookies.
 * - Scroll (fallback): if TikTok refuses the direct request (for example
 *   because it starts requiring signed URLs), scroll the comment list and
 *   expand reply threads so the page issues its own signed requests.
 *
 * Injected on demand from the popup via tabs.executeScript. Re-injection is
 * harmless: the loader installs once per page and keeps its status.
 */
(function (root) {
    'use strict';

    // TikTok markup changes often. Keep every selector and UI-text pattern here.
    // data-e2e attributes are TikTok's test hooks and are the most stable choice;
    // the reply-button container is matched by its generated class-name stem.
    const SELECTORS = {
        topComment: '[data-e2e="comment-level-1"]',
        reply: '[data-e2e="comment-level-2"]',
        openComments: '[data-e2e="comment-icon"]',
        replyButtonArea: '[class*="ViewRepliesContainer"], [class*="ReplyActionContainer"], [class*="ViewMoreReplies"]'
    };
    // English and German UI labels for "View N replies" / "View more" and "Hide".
    const EXPAND_TEXT = /\b(view|show|load)\b|antwort|weitere|mehr/i;
    const HIDE_TEXT = /\bhide\b|ausblenden|verbergen/i;

    const COMMENT_LIST = '/api/comment/list/';
    const REPLY_LIST = '/api/comment/list/reply/';
    const PAGE_SIZE = 50;
    // Query parameters that are per-request or signatures; everything else is
    // copied from the page's own most recent comment request.
    const PER_REQUEST_PARAMS = new Set(['X-Bogus', 'X-Gnarly', '_signature', 'cursor', 'count', 'aweme_id', 'item_id', 'comment_id']);
    const RETRIES = 2;

    // Scroll rounds without new comments before the list counts as finished. A
    // captcha or rate limit also looks like a stall, so the message says so.
    const STALL_ROUNDS = 6;

    function createLoader(env) {
        let status = {state: 'idle', mode: null, comments: 0, replies: 0, message: ''};
        let stopRequested = false;
        let running = false;

        function update(values) {
            status = Object.assign({}, status, values);
        }

        function finish(state, message) {
            update({state, message});
        }

        // An empty body, invalid JSON or a non-zero status_code is TikTok's
        // way of refusing; retry with backoff before giving up.
        async function request(path, params) {
            for (let attempt = 0; attempt <= RETRIES; attempt++) {
                if (attempt) await env.sleep(2000 * attempt);
                let page = null;
                try { page = await env.fetchJson(path, params); } catch (_) { /* treated as a refusal */ }
                if (page && typeof page === 'object' && (page.status_code == null || Number(page.status_code) === 0)) return page;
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
                if (!page) return 'TikTok stopped answering (rate limit or captcha). Wait a while, then start again.';
                update({replies: status.replies + (Array.isArray(page.comments) ? page.comments.length : 0)});
                const next = Number(page.cursor);
                if (!page.has_more || !(next > cursor)) return null;
                cursor = next;
            }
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
                        if (reason) return finish(reason === 'Stopped.' ? 'stopped' : 'done', reason);
                    }
                }
                if (status.comments >= options.maxComments) return finish('done', 'Reached the comment limit.');
                const next = Number(page.cursor);
                if (!page.has_more || !(next > cursor)) return finish('done', 'All comments loaded.');
                cursor = next;
                await env.sleep(env.apiDelay());
                const reason = interrupted(startPath);
                if (reason) return finish(reason === 'Stopped.' ? 'stopped' : 'done', reason);
                page = await request(COMMENT_LIST, {aweme_id: videoId, cursor, count: PAGE_SIZE});
                if (!page) return finish('done', 'TikTok stopped answering (rate limit or captcha). Wait a while, then start again.');
            }
        }

        async function runScroll(options, startPath) {
            let stalls = 0;
            if (env.counts().comments === 0) env.openComments();
            while (!stopRequested) {
                if (env.path() !== startPath) return finish('stopped', 'The page changed, so loading stopped.');
                const before = env.counts();
                if (before.comments >= options.maxComments) return finish('done', 'Reached the comment limit.');
                if (options.includeReplies) env.expandReplies();
                env.scroll();
                await env.sleep(env.delay());
                const after = env.counts();
                update({comments: after.comments, replies: after.replies});
                // Only growth resets the stall counter: a button that does
                // nothing when clicked must not keep the loop alive forever.
                stalls = after.comments > before.comments || after.replies > before.replies ? 0 : stalls + 1;
                if (stalls >= STALL_ROUNDS) {
                    return finish('done', 'No more comments appeared. If TikTok shows a captcha, solve it and start again.');
                }
            }
            finish('stopped', 'Stopped.');
        }

        async function run(rawOptions) {
            const options = {
                maxComments: Number(rawOptions.maxComments) > 0 ? Number(rawOptions.maxComments) : Infinity,
                includeReplies: rawOptions.includeReplies !== false
            };
            const startPath = env.path();
            const videoId = env.videoId();
            const first = videoId ? await request(COMMENT_LIST, {aweme_id: videoId, cursor: 0, count: PAGE_SIZE}) : null;
            if (first) {
                update({mode: 'api', message: 'Loading comments directly from TikTok…'});
                return runApi(videoId, first, options, startPath);
            }
            update({mode: 'scroll', message: 'Direct loading was refused; scrolling the comments instead…'});
            return runScroll(options, startPath);
        }

        function command(message) {
            const action = message && message.action;
            if (action === 'start' && !running) {
                stopRequested = false;
                running = true;
                status = {state: 'running', mode: null, comments: 0, replies: 0, message: 'Starting…'};
                run(message.options || {})
                    .catch(error => finish('error', String(error && error.message || error)))
                    .finally(() => { running = false; });
            } else if (action === 'stop' && running) {
                stopRequested = true;
            }
            return Object.assign({}, status);
        }

        return {command};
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
                    if (String(entry.name).includes(COMMENT_LIST)) latest = entry.name;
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
            path: () => window.location.pathname,
            videoId: () => (window.location.pathname.match(/\/video\/(\d+)/) || [])[1] || null,
            async fetchJson(path, params) {
                const url = new URL(path, window.location.origin);
                for (const [key, value] of Object.entries(Object.assign(pageParams(), params))) url.searchParams.set(key, String(value));
                const response = await pageFetch(url.href, {credentials: 'include'});
                if (!response.ok) return null;
                const text = await response.text();
                return text ? JSON.parse(text) : null;
            },
            counts: () => ({comments: all(SELECTORS.topComment).length, replies: all(SELECTORS.reply).length}),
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
