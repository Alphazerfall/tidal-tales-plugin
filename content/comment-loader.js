/* Loads all comments of an open TikTok video by scrolling the comment list
 * and expanding reply threads, so the page itself issues its signed comment
 * API requests. The extension's existing response listener captures them;
 * this script never reads, stores, or sends comment data.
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

    // Rounds without new comments before the list counts as finished. A
    // captcha or rate limit also looks like a stall, so the message says so.
    const STALL_ROUNDS = 6;

    function createLoader(env) {
        let status = {state: 'idle', comments: 0, replies: 0, message: ''};
        let stopRequested = false;
        let running = false;

        function finish(state, message) {
            status = Object.assign({}, status, {state, message});
        }

        async function run(options) {
            const maxComments = Number(options.maxComments) > 0 ? Number(options.maxComments) : Infinity;
            const includeReplies = options.includeReplies !== false;
            const startPath = env.path();
            let stalls = 0;
            if (env.counts().comments === 0) env.openComments();
            while (!stopRequested) {
                if (env.path() !== startPath) return finish('stopped', 'The page changed, so loading stopped.');
                const before = env.counts();
                if (before.comments >= maxComments) return finish('done', 'Reached the comment limit.');
                if (includeReplies) env.expandReplies();
                env.scroll();
                await env.sleep(env.delay());
                const after = env.counts();
                status = Object.assign({}, status, {comments: after.comments, replies: after.replies});
                // Only growth resets the stall counter: a button that does
                // nothing when clicked must not keep the loop alive forever.
                stalls = after.comments > before.comments || after.replies > before.replies ? 0 : stalls + 1;
                if (stalls >= STALL_ROUNDS) {
                    return finish('done', 'No more comments appeared. If TikTok shows a captcha, solve it and start again.');
                }
            }
            finish('stopped', 'Stopped.');
        }

        function command(message) {
            const action = message && message.action;
            if (action === 'start' && !running) {
                stopRequested = false;
                running = true;
                status = {state: 'running', comments: 0, replies: 0, message: 'Loading comments…'};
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

        return {
            path: () => window.location.pathname,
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
            // Human-paced, jittered delay to stay below TikTok's rate limits.
            delay: () => 1200 + Math.random() * 1000,
            sleep: ms => new Promise(resolve => setTimeout(resolve, ms))
        };
    }

    root.tidalCommentLoaderFactory = createLoader;
    if (typeof document !== 'undefined' && !root.tidalCommentLoader) {
        root.tidalCommentLoader = createLoader(domEnv(document, window));
    }
})(globalThis);
