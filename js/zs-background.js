/* Capture only supported platforms; downloads remain entirely local. */
window.db = new Dexie('zeeschuimer-items');
db.version(1).stores({
    items: '++id, item_id, nav_index, source_platform',
    uploads: '++id', nav: '++id, tab_id, session', settings: 'key'
});
// 2.9: indexes for the popup's counts and the batch's per-video comment
// files. Adding indexes keeps the stored rows; Firefox builds them once.
db.version(2).stores({
    items: '++id, item_id, nav_index, source_platform, download_status, data._tt_type, data.aweme_id, [candidate_hashtag+item_id]'
});
// 2.11: unique comments per video for the dashboard (a re-run stores a
// comment again, so counting rows overcounts).
db.version(3).stores({
    items: '++id, item_id, nav_index, source_platform, download_status, data._tt_type, data.aweme_id, [candidate_hashtag+item_id], [data.aweme_id+item_id]'
});
// 2.14: unique videos per download status for the counts, and one row per
// comment. Earlier versions stored a comment again on every visit and every
// resumed run; the upgrade keeps the newest copy of each (once, at start).
db.version(4).stores({
    items: '++id, item_id, nav_index, source_platform, download_status, data._tt_type, data.aweme_id, [candidate_hashtag+item_id], [data.aweme_id+item_id], [download_status+item_id]'
}).upgrade(tx => dedupeComments(tx.table('items')));

// 2.16: drops [data.aweme_id+item_id]. Walking its keys to count comments
// per video took 15 s with 36k comments (measured), and the dashboard did
// that every 3 s, which held up the loader's writes. With one row per
// comment, the data.aweme_id index counts them exactly.
db.version(5).stores({
    items: '++id, item_id, nav_index, source_platform, download_status, data._tt_type, data.aweme_id, [candidate_hashtag+item_id], [download_status+item_id]'
});
// 2.22: commenters' avatar thumbnails (100x100 JPEG, a few KB), one per
// TikTok user id: TikTok's signed avatar links expire about a day after
// capture, so the comment viewer shows the stored copy.
db.version(6).stores({avatars: 'key'});

// Deletes all but the newest row of each comment; returns how many went.
async function dedupeComments(items) {
    const newest = new Map();
    const remove = [];
    await items.where('data._tt_type').equals('comment').each(row => {
        const key = `${row.source_platform}|${row.item_id}`;
        const kept = newest.get(key);
        const mine = {id: row.id, time: row.timestamp_collected || 0};
        if (!kept) newest.set(key, mine);
        else if (mine.time >= kept.time) { remove.push(kept.id); newest.set(key, mine); }
        else remove.push(mine.id);
    });
    await items.bulkDelete(remove);
    return remove.length;
}

window.zeeschuimer = {
    modules: {}, session: null, tab_url_map: {}, queue: Promise.resolve(), download_jobs: new Map(),
    capture_settings: null, capture_revision: 0, settings_queue: Promise.resolve(),
    capture_defaults: {paused: false,
        // TikTok only; Instagram switches saved by versions before 2.8 are
        // ignored when the settings load.
        modules: {tiktok: true, comments: true},
        // TikTok options: capture only the video in the address bar (not feeds,
        // suggestions or preloads), and start the comment loader when one opens.
        // cookielessRequests replaces 2.5's directRequests (page requests with
        // cookies, off by default); the new key lets the new default apply.
        options: {openVideoOnly: true, autoLoadComments: true, cookielessRequests: true}},
    autoloaded: {},
    // IDs of restricted videos seen this session; their comments are dropped.
    restricted_videos: new Set(),
    register_module(name, domain, callback) {
        this.modules[domain] = {name, callback};
    },
    async init() {
        let loadedCaptureSettings;
        await db.transaction('rw', db.settings, db.nav, db.items, async () => {
            const savedCaptureSettings = await db.settings.get('capture-settings');
            loadedCaptureSettings = this.validate_capture_settings(savedCaptureSettings && savedCaptureSettings.value);
            const session = await db.settings.get('session');
            this.session = (session ? session.value : 0) + 1;
            await db.settings.put({key: 'session', value: this.session});
            await db.nav.clear();
            // A stopped background page loses its in-memory download queue.
            await db.items.toCollection().modify(row => {
                if (row.download_status === 'pending') {
                    row.download_status = 'failed';
                    row.download_error = 'Capture interrupted by browser restart; revisit the item to retry.';
                }
            });
        });
        // Do not expose settings until the initialization transaction commits.
        this.capture_settings = loadedCaptureSettings;
    },
    validate_capture_settings(value) {
        const defaults = this.capture_defaults;
        const saved = value && typeof value === 'object' ? value : {};
        const group = name => {
            const stored = saved[name] && typeof saved[name] === 'object' ? saved[name] : {};
            return Object.fromEntries(Object.entries(defaults[name]).map(([key, enabled]) =>
                [key, typeof stored[key] === 'boolean' ? stored[key] : enabled]));
        };
        return {
            paused: typeof saved.paused === 'boolean' ? saved.paused : defaults.paused,
            modules: group('modules'),
            options: group('options')
        };
    },
    capture_settings_snapshot() {
        return {paused: this.capture_settings.paused, modules: {...this.capture_settings.modules},
            options: {...this.capture_settings.options}};
    },
    async getCaptureSettings() {
        await this.ready;
        return this.capture_settings_snapshot();
    },
    async setCaptureSettings(patch) {
        await this.ready;
        const update = async () => {
            if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new TypeError('Capture settings must be an object.');
            if ('paused' in patch && typeof patch.paused !== 'boolean') throw new TypeError('paused must be a boolean.');
            for (const group of ['modules', 'options']) {
                if (group in patch && (!patch[group] || typeof patch[group] !== 'object' || Array.isArray(patch[group]))) {
                    throw new TypeError(`${group} must be an object.`);
                }
                for (const [name, enabled] of Object.entries(patch[group] || {})) {
                    if (!Object.prototype.hasOwnProperty.call(this.capture_defaults[group], name) || typeof enabled !== 'boolean') {
                        throw new TypeError(`Invalid capture ${group === 'modules' ? 'module' : 'option'} setting: ${name}`);
                    }
                }
            }
            const next = {paused: 'paused' in patch ? patch.paused : this.capture_settings.paused,
                modules: {...this.capture_settings.modules, ...patch.modules},
                options: {...this.capture_settings.options, ...patch.options}};
            // Keep the working settings unchanged if persistence fails.
            await db.settings.put({key: 'capture-settings', value: next});
            this.capture_settings = next;
            this.capture_revision += 1;
            return this.capture_settings_snapshot();
        };
        const result = this.settings_queue.then(update);
        this.settings_queue = result.catch(() => {});
        return result;
    },
    platform_for_url(url) {
        try {
            const host = new URL(url).hostname;
            if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) return 'tiktok.com';
        } catch (_) { /* Ignore malformed request URLs. */ }
        return null;
    },
    // The video or photo post shown on a TikTok item page, e.g. /@user/video/<id>.
    tiktok_video_id(url) {
        if (this.platform_for_url(url) !== 'tiktok.com') return null;
        try {
            const match = new URL(url).pathname.match(/^\/@[^/]+\/(?:video|photo)\/(\d+)/);
            return match ? match[1] : null;
        } catch (_) { return null; }
    },
    // The hashtag of a TikTok tag page, e.g. /tag/bundestag -> "bundestag".
    tiktok_hashtag(url) {
        if (this.platform_for_url(url) !== 'tiktok.com') return null;
        try {
            const match = new URL(url).pathname.match(/^\/tag\/([^/]+)/);
            return match ? decodeURIComponent(match[1]).toLowerCase() : null;
        } catch (_) { return null; }
    },
    platform_enabled(platform) {
        if (!this.capture_settings || this.capture_settings.paused) return false;
        return platform === 'tiktok.com' && (this.capture_settings.modules.tiktok || this.capture_settings.modules.comments);
    },
    // How an item is captured: null (skipped), 'full' (stored, media
    // downloaded), or 'candidate' (TikTok video listed on a hashtag page while
    // "only the open video" is on: stored as metadata for sampling, no media).
    capture_mode(platform, item, pageUrl) {
        if (!this.platform_enabled(platform)) return null;
        const comment = String(item && item._tt_type || '').toLowerCase() === 'comment';
        const settings = this.capture_settings;
        if (!(comment ? settings.modules.comments : settings.modules.tiktok)) return null;
        // Private, secret or friends-only posts, and comments on them, are
        // never stored. The video's details arrive before its comments.
        if (comment ? this.restricted_videos.has(String(item.aweme_id)) : tidalRestricted(item)) {
            if (!comment) this.restricted_videos.add(String(item.id));
            return null;
        }
        if (!settings.options.openVideoOnly) return 'full';
        const openId = this.tiktok_video_id(pageUrl);
        if (openId) return String(comment ? item.aweme_id : item.id) === openId ? 'full' : null;
        return !comment && this.tiktok_hashtag(pageUrl) ? 'candidate' : null;
    },
    enqueue(operation) {
        const work = this.queue.then(() => this.ready).then(operation);
        this.queue = work.catch(error => console.error('Tidal Tales capture failed:', error));
        return work;
    },
    listener(details) {
        // Extension downloads have no browsing tab and must never be captured again.
        if (details.tabId < 0) return {};
        const platform = this.platform_for_url(details.url);
        if (!this.platform_enabled(platform)) return {};
        const captureRevision = this.capture_revision;
        let filter;
        try { filter = browser.webRequest.filterResponseData(details.requestId); }
        catch (error) { console.error('Unable to inspect response:', error); return {}; }
        const decoder = new TextDecoder('utf-8');
        let response = '';
        let bytes = 0;
        let oversized = false;
        filter.ondata = event => {
            filter.write(event.data);
            bytes += event.data.byteLength;
            if (bytes > 32 * 1024 * 1024) { oversized = true; response = ''; }
            if (!oversized) response += decoder.decode(event.data, {stream: true});
        };
        filter.onstop = () => {
            // Release the page response before database or download work starts.
            filter.disconnect();
            if (!oversized) {
                response += decoder.decode();
                const captured = response;
                zeeschuimer.enqueue(() => zeeschuimer.parse_request(
                    captured, details.originUrl || details.url, details.url, details.tabId, captureRevision
                )).catch(() => {});
            }
            response = '';
        };
        filter.onerror = () => { response = ''; };
        return {};
    },
    // Returns how many parsed items are now in the database (new, updated or
    // unchanged), so the comment loader can report what was actually kept.
    async parse_request(response, source_platform_url, source_url, tabId, captureRevision = this.capture_revision) {
        if (captureRevision !== this.capture_revision || this.capture_settings.paused) return 0;
        let stored = 0;
        // Batch requests made in the background have no tab (-1).
        if (tabId >= 0) {
            try { source_platform_url = (await browser.tabs.get(tabId)).url || source_platform_url; }
            catch (_) { /* A tab may close while its response is finishing. */ }
        }
        source_platform_url = source_platform_url || source_url;
        const oldURL = this.tab_url_map[tabId];
        if (oldURL && oldURL !== source_platform_url) await this.nav_handler(tabId);
        this.tab_url_map[tabId] = source_platform_url;
        const hashtag = this.tiktok_hashtag(source_platform_url);
        let nav = await db.nav.where({tab_id: tabId, session: this.session}).first();
        if (!nav) {
            nav = {tab_id: tabId, session: this.session, index: 0};
            nav.id = await db.nav.add(nav);
        }
        const nav_index = `${this.session}:${tabId}:${nav.index}`;
        for (const [platform, module] of Object.entries(this.modules)) {
            if (captureRevision !== this.capture_revision || !this.platform_enabled(platform)) continue;
            let items;
            try { items = await module.callback(response, source_platform_url, source_url); }
            catch (error) { console.error(`Unable to parse ${module.name}:`, error); continue; }
            for (const item of items || []) {
                if (captureRevision !== this.capture_revision || !this.capture_mode(platform, item, source_platform_url)) continue;
                const item_id = String(item.id || item.pk || '');
                if (!item_id) continue;
                stored++;
                // Serialized response processing makes this check and insert atomic
                // relative to other capture jobs, and scopes IDs by platform.
                // A video gets a row per visit (an observation); a comment has
                // one row, which later captures update.
                const existing = item._tt_type === 'comment'
                    ? await db.items.where('item_id').equals(item_id)
                        .filter(row => row.source_platform === platform && Boolean(row.data) && row.data._tt_type === 'comment').first()
                    : await db.items.where({item_id, nav_index}).filter(row => row.source_platform === platform).first();
                if (existing && JSON.stringify(existing.data) === JSON.stringify(item)) continue;
                // Detail responses may add media URLs missing from a profile grid.
                const data = existing ? {...existing.data} : {};
                for (const [key, value] of Object.entries(item)) {
                    if (value != null && (!Array.isArray(value) || value.length || !data[key])) data[key] = value;
                }
                if (existing && JSON.stringify(existing.data) === JSON.stringify(data)) continue;
                // Settings may change while the duplicate lookup is awaiting IndexedDB.
                const mode = captureRevision === this.capture_revision && this.capture_mode(platform, item, source_platform_url);
                if (!mode) continue;
                // Comments and hashtag candidates live only in the database and
                // the exports; a file per comment would flood the download queue,
                // and candidate media is only downloaded for the drawn sample.
                const metadataOnly = item._tt_type === 'comment' || mode === 'candidate';
                const row = {nav_index, item_id, timestamp_collected: Date.now(),
                    source_platform: platform, source_platform_url, source_url,
                    user_agent: navigator.userAgent, data,
                    download_status: metadataOnly ? 'not_applicable' : 'pending', local_files: []};
                if (hashtag && item._tt_type !== 'comment') row.candidate_hashtag = hashtag;
                if (existing) { row.id = existing.id; await db.items.update(row.id, row); }
                else row.id = await db.items.add(row);
                if (item._tt_type === 'comment') this.queue_avatar(item.user);
                if (metadataOnly) continue;
                // Downloads have a separate bounded queue and cannot block capture.
                const previous = this.download_jobs.get(row.id) || Promise.resolve();
                const job = previous.then(() => tidalStorage.save(row)).then(result => db.items.update(row.id, result))
                    .catch(error => db.items.update(row.id, {download_status: 'failed', download_error: String(error)}))
                    .catch(error => console.error('Unable to record download status:', error));
                this.download_jobs.set(row.id, job);
                job.finally(() => { if (this.download_jobs.get(row.id) === job) this.download_jobs.delete(row.id); });
            }
        }
        return stored;
    },
    // Counts for the popup, read from indexes only: it polls every 2 s, and
    // loading every row (each with a comment's raw JSON) slows down as the
    // collection grows. Media are captured videos, counted once however often
    // they were visited; comments and hashtag candidates are stored as
    // 'not_applicable'. A video counts as saved if any visit saved it.
    async collection_stats() {
        await this.ready;
        const statusIds = range => db.items.where('[download_status+item_id]').between(...range).keys();
        const [total, comments, metadataOnly, below, above, candidateKeys] = await Promise.all([
            db.items.count(), db.items.where('data._tt_type').equals('comment').count(),
            db.items.where('download_status').equals('not_applicable').count(),
            statusIds([[Dexie.minKey, Dexie.minKey], ['not_applicable', Dexie.minKey]]),
            statusIds([['not_applicable', Dexie.maxKey], [Dexie.maxKey, Dexie.maxKey]]),
            db.items.orderBy('[candidate_hashtag+item_id]').keys()]);
        const keys = [...below, ...above];
        const ids = status => new Set(keys.filter(([value]) => status.includes(value)).map(([, id]) => id));
        const complete = ids(['complete']);
        const pending = [...ids(['pending'])].filter(id => !complete.has(id));
        const issues = [...ids(['failed', 'partial', 'error'])].filter(id => !complete.has(id) && !pending.includes(id));
        // Rows from early versions without a download status are not in the
        // index; each counts as one unverified video.
        const legacy = total - metadataOnly - keys.length;
        const media = new Set(keys.map(([, id]) => id)).size + legacy;
        return {total, media, comments, candidates: new Set(candidateKeys.map(key => key[1])).size,
            downloads: {complete: complete.size, pending: pending.length, issues: issues.length,
                unknown: media - complete.size - pending.length - issues.length}};
    },
    // The dashboard's stored hashtags: every hashtag with candidates (from
    // all searches), how many, and when they were first and last found.
    async dashboard_hashtags() {
        await this.ready;
        const tags = new Map();
        for (const row of await db.items.orderBy('[candidate_hashtag+item_id]').toArray()) {
            const tag = tags.get(row.candidate_hashtag) || {tag: row.candidate_hashtag, ids: new Set(), first: Infinity, last: 0};
            tag.ids.add(row.item_id);
            tag.first = Math.min(tag.first, row.timestamp_collected || Infinity);
            tag.last = Math.max(tag.last, row.timestamp_collected || 0);
            tags.set(row.candidate_hashtag, tag);
        }
        return [...tags.values()].map(({tag, ids, first, last}) => ({tag, videos: ids.size, first: Number.isFinite(first) ? first : null, last: last || null}))
            .sort((a, b) => a.tag.localeCompare(b.tag));
    },
    // The dashboard's video cards (see videoCard in exports.js): a hashtag's
    // candidates from all searches ({tag}), a job's videos ({job: id},
    // including ones not captured yet; while it searches, what the search
    // stored so far) or every stored video.
    async dashboard_videos(view) {
        await this.ready;
        let rows;
        const job = view && view.job ? this.jobs.find(entry => entry.id === view.job) : null;
        const tagRows = tag => db.items.where('[candidate_hashtag+item_id]').between([tag, Dexie.minKey], [tag, Dexie.maxKey]).toArray();
        if (view && view.tag) rows = await tagRows(view.tag);
        else if (job && job.type === 'hashtag' && !job.frame) {
            rows = job.search.startedAt ? (await tagRows(job.search.tag)).filter(row => row.timestamp_collected >= job.search.startedAt) : [];
        } else if (job) rows = await db.items.where('item_id').anyOf(job.items.map(item => item.videoId)).toArray();
        else if (view && view.job) rows = [];
        else rows = await db.items.where('data._tt_type').equals('video').toArray();
        const videos = rows.filter(row => row.source_platform === 'tiktok.com' && !isComment(row));
        // Rows are numbered as they are stored, so the first row of a video
        // is its place in TikTok's list (the hashtag page's ranking).
        const first = new Map();
        for (const row of videos) if (!first.has(row.item_id) || row.id < first.get(row.item_id)) first.set(row.item_id, row.id);
        // A frozen frame keeps its own ranks.
        const frame = new Map(job && job.frame ? job.frame.map(entry => [entry.videoId, entry.rank]) : []);
        const cards = latestById(videos).map(row => ({...videoCard(row), rank: frame.get(row.item_id) || first.get(row.item_id) || 0}));
        if (job && (job.frame || job.type !== 'hashtag')) {
            const known = new Set(cards.map(card => card.id));
            for (const item of job.items) if (!known.has(item.videoId)) cards.push({...videoCard({item_id: item.videoId, data: {}}, item.url), rank: frame.get(item.videoId) || Infinity});
        }
        return cards;
    },
    // The comment viewer's data for one video (see commentThreads in
    // exports.js), with its card when the video itself was captured.
    async video_comments(videoId) {
        await this.ready;
        const id = String(videoId);
        const [comments, videos] = await Promise.all([db.items.where('data.aweme_id').equals(id).toArray(),
            db.items.where('item_id').equals(id).filter(row => row.source_platform === 'tiktok.com' && !isComment(row)).toArray()]);
        const video = latestById(videos)[0];
        // The newest job that handled the video.
        const item = this.jobs.flatMap(job => job.items).reverse().find(entry => entry.videoId === id && entry.endedAt);
        // Comments captured before 2.22 get their avatars now, if TikTok's
        // links still work.
        for (const row of comments) this.queue_avatar(row.data.user);
        const result = commentThreads(comments);
        const uids = [...new Set(result.threads.flatMap(thread => [thread, ...thread.replies]).map(comment => comment.uid).filter(Boolean))];
        const avatars = {};
        (await db.avatars.bulkGet(uids)).forEach(row => { if (row) avatars[row.key] = row.blob; });
        return {video: video ? videoCard(video) : null, run: item ? {state: item.state, message: item.message || ''} : null, avatars, ...result};
    },

    // Avatar thumbnails are fetched once per user and session, AVATAR_PARALLEL
    // at a time, apart from the capture queue. A failed fetch is not retried
    // until the next session. Only TikTok's CDN hosts are fetched.
    AVATAR_PARALLEL: 2,
    avatar_seen: new Set(),
    avatar_queue: [],
    avatar_active: 0,
    queue_avatar(user) {
        const uid = user && user.uid != null ? String(user.uid) : '';
        const url = user ? displayUrl(user.avatar_thumb) : '';
        if (!uid || this.avatar_seen.has(uid) || !/^https:\/\/[\w.-]+\.tiktokcdn(-eu|-us)?\.com\//.test(url)) return;
        this.avatar_seen.add(uid);
        this.avatar_queue.push({uid, url});
        this.avatar_pump();
    },
    avatar_pump() {
        while (this.avatar_active < this.AVATAR_PARALLEL && this.avatar_queue.length) {
            this.avatar_active++;
            this.avatar_fetch(this.avatar_queue.shift()).catch(() => {}).finally(() => { this.avatar_active--; this.avatar_pump(); });
        }
    },
    async avatar_fetch({uid, url}) {
        if (await db.avatars.get(uid)) return;
        const response = await fetch(url, {credentials: 'omit', signal: AbortSignal.timeout(30000)});
        const blob = await response.blob();
        if (response.ok && /^image\//.test(blob.type) && blob.size < 200000) await db.avatars.put({key: uid, blob, fetchedAt: Date.now()});
    },
    // Live numbers for the dashboard's cards: comments stored (one row per
    // comment since 2.14; a count per video is an index count, ~ms), the
    // newest capture's download status, and the state in the current run.
    async dashboard_progress(ids, jobId) {
        await this.ready;
        const wanted = new Set(ids.map(String));
        const comments = {}, media = {}, run = {};
        const counts = await Promise.all([...wanted].map(id => db.items.where('data.aweme_id').equals(id).count()));
        [...wanted].forEach((id, index) => { if (counts[index]) comments[id] = counts[index]; });
        const captured = await db.items.where('item_id').anyOf([...wanted])
            .filter(row => row.source_platform === 'tiktok.com' && row.download_status !== 'not_applicable').toArray();
        for (const row of latestById(captured)) media[row.item_id] = row.download_status;
        const job = this.jobs.find(entry => entry.id === jobId);
        for (const item of job ? job.items : []) {
            if (wanted.has(item.videoId)) run[item.videoId] = {state: item.state, reason: item.reason || null, message: item.message || ''};
        }
        return {comments, media, run};
    },
    // TikTok endpoints the comment loader may request directly. TikTok
    // answers these unsigned requests when they carry no cookies, but sends an
    // empty body when they carry the browser's TikTok cookies; sending them
    // from here without cookies also keeps them apart from the user's account.
    DIRECT_PATHS: ['/api/comment/list/', '/api/comment/list/reply/'],
    // A video's public page, for its details (see the loader's run()). It is
    // requested with the browser's cookies, like opening the video: its video
    // URLs only download together with the tt_chain_token cookie that the
    // page's response sets (403 otherwise), and downloads send the browser's
    // cookies. A redirect is followed as long as it stays on TikTok.
    VIDEO_PAGE: /^\/@[\w.]+\/(?:video|photo)\/\d+$/,
    DIRECT_TIMEOUT_MS: 15000,
    // After an HTTP 403/429 every loader (tabs, auto-load, batch) holds its
    // direct requests for a while instead of each hammering on.
    DIRECT_COOLDOWN_MS: 5 * 60 * 1000,
    direct_cooldown_until: 0,
    // The page is stored here, as if the tab had loaded it: the response
    // listener ignores requests without a tab, so it never sees this one.
    async direct_get(message, tab) {
        const path = String(message && message.path || '');
        const videoPage = this.VIDEO_PAGE.test(path);
        if (!videoPage && !this.DIRECT_PATHS.includes(path)) throw new Error(`Unsupported TikTok request: ${path}`);
        const url = new URL(path, 'https://www.tiktok.com');
        const params = !videoPage && message.params && typeof message.params === 'object' ? message.params : {};
        if (!videoPage) url.searchParams.set('aid', '1988');
        for (const [key, value] of Object.entries(params)) {
            if (/^[A-Za-z_]+$/.test(key) && ['string', 'number'].includes(typeof value)) url.searchParams.set(key, String(value));
        }
        if (Date.now() < this.direct_cooldown_until) return {url: url.href, status: 429, text: '', stored: 0, cooldownUntil: this.direct_cooldown_until};
        const response = await fetch(url.href, {credentials: videoPage ? 'include' : 'omit',
            redirect: videoPage ? 'follow' : 'error', signal: AbortSignal.timeout(this.DIRECT_TIMEOUT_MS)});
        if (videoPage && this.platform_for_url(response.url || url.href) !== 'tiktok.com') {
            throw new Error(`The video page redirected away from TikTok: ${response.url}`);
        }
        if ([403, 429].includes(response.status)) this.direct_cooldown_until = Date.now() + this.DIRECT_COOLDOWN_MS;
        // An error status keeps its code (for the status line) but no body.
        const text = response.ok ? await response.text() : '';
        const stored = text ? await this.enqueue(() => this.parse_request(text, tab.url, url.href, tab.id)) : 0;
        return {url: url.href, status: response.status, text, stored};
    },
    // The detail page plays a video with this file. TikTok's embedded player
    // refuses extension pages, and extension pages may not open downloaded
    // files, so the file is fetched from TikTok again: with the browser's
    // TikTok cookies and TikTok as referrer (see onBeforeSendHeaders below),
    // as when the video plays on its page. A link that has expired (after
    // about two days) is renewed by fetching the video's page first.
    async video_file(videoId) {
        await this.ready;
        const id = String(videoId);
        const latest = async () => {
            const rows = await db.items.where('item_id').equals(id).filter(row => row.source_platform === 'tiktok.com' && !isComment(row)).toArray();
            const data = (latestById(rows)[0] || {}).data || {};
            const url = firstUrl(data.video && (data.video.playAddr || data.video.downloadAddr));
            const author = data.author && (data.author.uniqueId || data.author.unique_id);
            return {url: /^https:\/\/[\w.-]+\.tiktok\.com\/video\//.test(url || '') ? url : null, author: /^[\w.]+$/.test(author || '') ? author : '_'};
        };
        const usable = url => {
            const params = new URL(url).searchParams;
            const expires = Number(params.get('expire') || params.get('x-expires'));
            return !expires || expires * 1000 > Date.now() + 60 * 1000;
        };
        let {url, author} = await latest();
        if (!url || !usable(url)) {
            const page = `https://www.tiktok.com/@${author}/video/${id}`;
            await this.direct_get({path: new URL(page).pathname}, {id: -1, url: page});
            ({url} = await latest());
        }
        if (!url) throw new Error('TikTok sent no video file for this post.');
        const response = await fetch(url, {credentials: 'include', signal: AbortSignal.timeout(60 * 1000)});
        if (!response.ok) throw new Error(`TikTok refused the video file (HTTP ${response.status}).`);
        return response.blob();
    },
    // The newest stored capture of a video and its files, for the popup.
    async video_status(videoId) {
        const rows = await db.items.where({item_id: String(videoId)})
            .filter(row => row.source_platform === 'tiktok.com' && row.download_status !== 'not_applicable').toArray();
        const row = rows.sort((a, b) => (b.timestamp_collected || 0) - (a.timestamp_collected || 0))[0];
        return row ? {status: row.download_status, error: row.download_error || null,
            files: (row.local_files || []).map(({type, status, error}) => ({type, status, error: error || null}))} : null;
    },
    // Comment IDs of a video already stored, for the loader to skip reply
    // threads it already has: {top: [cid], replies: {parentCid: [cid]}}.
    async known_comments(videoId) {
        const rows = await db.items.where('data.aweme_id').equals(String(videoId)).toArray();
        const known = {top: [], replies: {}};
        for (const {data} of rows) {
            if (!data || data._tt_type !== 'comment' || data.cid == null) continue;
            const parent = data.reply_id != null && String(data.reply_id) !== '0' ? String(data.reply_id) : null;
            if (parent) (known.replies[parent] = known.replies[parent] || []).push(String(data.cid));
            else known.top.push(String(data.cid));
        }
        const [finished, cursor] = await Promise.all([db.settings.get(`finished-threads:${videoId}`), db.settings.get(`list-cursor:${videoId}`)]);
        known.finished = finished ? finished.value : [];
        known.cursor = cursor ? cursor.value : 0;
        return known;
    },
    // A loader's progress on a video, so a later run resumes it (see seed()
    // in the loader): reply threads read to their end, and the comment-list
    // position up to which every page and its threads are done. Kept in
    // settings and cleared with the collection (clear_collection).
    async video_progress_save(videoId, threadIds, cursor) {
        await db.transaction('rw', db.settings, async () => {
            if (threadIds && threadIds.length) {
                const key = `finished-threads:${videoId}`;
                const row = await db.settings.get(key);
                await db.settings.put({key, value: [...new Set([...(row ? row.value : []), ...threadIds.map(String)])]});
            }
            if (Number(cursor) > 0) await db.settings.put({key: `list-cursor:${videoId}`, value: Number(cursor)});
        });
    },
    // "Clear metadata": the collection and what the loaders remember about
    // it. Queued behind capture work, so no response is half-stored.
    clear_collection() {
        return this.enqueue(async () => {
            await db.items.clear();
            await db.avatars.clear();
            this.avatar_seen.clear();
            for (const prefix of ['finished-threads:', 'list-cursor:']) await db.settings.where('key').startsWith(prefix).delete();
        });
    },
    // Loaders of open videos with Direct requests on, keyed by video ID:
    // {loader, manual}. tab_videos: the video each tab's loader is for.
    video_loaders: {},
    tab_videos: {},
    // Commands the loader for a tab's page (popup, auto-load, hashtag search,
    // batch in a tab). With Direct requests on, a video's loader runs here in
    // the background, like a batch video (see video_env in batch.js): Firefox
    // throttles timers in background tabs (measured ~3 s per request there),
    // and TikTok moving the tab on to the next video does not stop it.
    // Hashtag pages and scroll mode need the page, so their loader runs
    // inside the tab; injecting it again is a no-op that returns its status.
    async loader_command(tabId, message) {
        const direct = Boolean(this.capture_settings && this.capture_settings.options.cookielessRequests);
        if (direct) {
            const url = (await browser.tabs.get(tabId)).url;
            const videoId = this.tiktok_video_id(url);
            if (videoId) return this.video_loader_command(tabId, videoId, url, message);
        }
        // Every start carries the Direct requests setting, whoever starts it
        // (popup, auto-load or batch).
        if (message.action === 'start') {
            message = Object.assign({}, message, {options: Object.assign({}, message.options, {direct})});
        }
        await browser.tabs.executeScript(tabId, {file: '/content/comment-loader.js'});
        const [status] = await browser.tabs.executeScript(tabId,
            {code: `tidalCommentLoader.command(${JSON.stringify(message)})`});
        return status;
    },
    // A loader started with the popup's button (manual) runs to its end. One
    // that auto-load started stops when its tab opens another video or
    // closes, as browsing past a video did when it ran in the tab.
    video_loader_command(tabId, videoId, url, message) {
        let entry = this.video_loaders[videoId];
        if (message.action === 'start') {
            const previous = this.tab_videos[tabId];
            if (previous && previous !== videoId) this.release_tab_loader(tabId);
            this.tab_videos[tabId] = videoId;
            if (!entry) {
                entry = this.video_loaders[videoId] = {manual: false,
                    loader: tidalCommentLoaderFactory(this.video_env({videoId, url: url.split(/[?#]/)[0]}))};
            }
            if (message.manual) entry.manual = true;
            return entry.loader.command({...message, options: {...message.options, direct: true}});
        }
        return entry ? entry.loader.command(message) : {state: 'idle'};
    },
    release_tab_loader(tabId) {
        const entry = this.video_loaders[this.tab_videos[tabId]];
        if (entry && !entry.manual) entry.loader.command({action: 'stop'});
        delete this.tab_videos[tabId];
    },
    async autoload_comments(details) {
        if (details.frameId !== 0) return;
        await this.ready;
        const settings = this.capture_settings;
        if (settings.paused || !settings.modules.comments || !settings.options.autoLoadComments) return;
        const videoId = this.tiktok_video_id(details.url);
        // TikTok can report one navigation more than once; start once per video.
        if (!videoId || this.autoloaded[details.tabId] === videoId) return;
        this.autoloaded[details.tabId] = videoId;
        try { await this.loader_command(details.tabId, {action: 'start'}); }
        catch (error) {
            delete this.autoloaded[details.tabId];
            console.error('Could not start the comment loader:', error);
        }
    },
    async nav_handler(details) {
        if (typeof details === 'object' && details.frameId !== undefined && details.frameId !== 0) return;
        const tabId = typeof details === 'object' ? details.tabId : details;
        const nav = await db.nav.where({session: this.session, tab_id: tabId}).first();
        if (nav) await db.nav.update(nav.id, {index: nav.index + 1});
        else await db.nav.add({session: this.session, tab_id: tabId, index: 0});
        delete this.tab_url_map[tabId];
    }
};
zeeschuimer.ready = zeeschuimer.init();
zeeschuimer.ready.catch(error => console.error('Tidal Tales database initialization failed:', error));
// TikTok's video servers answer 403 without TikTok as referrer (probed).
// Only the add-on's own requests (video_file) are changed.
browser.webRequest.onBeforeSendHeaders.addListener(details => {
    if (details.tabId !== -1 || !String(details.originUrl || '').startsWith(browser.runtime.getURL(''))) return {};
    const requestHeaders = details.requestHeaders.filter(header => header.name.toLowerCase() !== 'referer');
    requestHeaders.push({name: 'Referer', value: 'https://www.tiktok.com/'});
    return {requestHeaders};
}, {urls: ['https://*.tiktok.com/video/*']}, ['blocking', 'requestHeaders']);
browser.webRequest.onBeforeRequest.addListener(details => zeeschuimer.listener(details), {
    urls: ['https://*.tiktok.com/*'],
    types: ['main_frame', 'xmlhttprequest']
}, ['blocking']);
browser.webNavigation.onCommitted.addListener(details => {
    zeeschuimer.enqueue(() => zeeschuimer.nav_handler(details)).catch(() => {});
    // A full load (including a reload) is a fresh page without a loader.
    if (details.frameId === 0) delete zeeschuimer.autoloaded[details.tabId];
    zeeschuimer.autoload_comments(details);
}, {url: [{hostSuffix: 'tiktok.com'}]});
// TikTok switches videos without reloading the page.
browser.webNavigation.onHistoryStateUpdated.addListener(details => zeeschuimer.autoload_comments(details),
    {url: [{hostSuffix: 'tiktok.com'}]});
browser.runtime.onMessage.addListener((message, sender) => {
    // Only the extension's own loader, running in a TikTok tab.
    if (!message || sender.id !== browser.runtime.id || !sender.tab) return undefined;
    if (message.type === 'tidal-direct-get') return zeeschuimer.direct_get(message, sender.tab);
    if (message.type === 'tidal-known-comments') return zeeschuimer.known_comments(message.videoId);
    if (message.type === 'tidal-captcha') return zeeschuimer.captcha_seen(sender.tab.id, Boolean(message.on));
    if (message.type === 'tidal-video-progress') {
        return zeeschuimer.video_progress_save(String(message.videoId), Array.isArray(message.threads) ? message.threads : [], message.cursor);
    }
    return undefined;
});
browser.tabs.onRemoved.addListener(tabId => {
    zeeschuimer.captcha_seen(tabId, false);
    zeeschuimer.release_tab_loader(tabId);
    delete zeeschuimer.tab_url_map[tabId];
    delete zeeschuimer.autoloaded[tabId];
});
