/* Jobs: the dashboard's units of collection, one running at a time, the
 * others queued. A job has a source and is recorded from start to end, so
 * it can be reported in a methods section:
 *
 * - a hashtag job first searches TikTok's hashtag page (in its own window)
 *   and freezes what it found, with TikTok's ranks, as its sampling frame
 *   (frame.jsonl); then it collects the comments of every video in it, or
 *   waits for the researcher to review and select them first;
 * - a video-links job collects the comments of a pasted list of videos.
 *
 * Collecting works through the videos one by one: for each, the comment
 * loader runs in the background and the outcome is recorded. A job owns a folder in
 * Downloads (tidaltales-comments/runs/<name>/) that fills as it goes:
 * sample.txt and run.json when its videos are known (frame.jsonl for a
 * hashtag job, candidates.jsonl for a list), comments/<id>.jsonl and
 * report.json after each video, comments.jsonl, comments_apify.json and the
 * final run.json when it is done. The jobs are stored in the local
 * database, so a browser restart pauses a job instead of losing it.
 * `batch` is the job the engine is working on. Nothing leaves the browser.
 */
// Least squares fit of ms = fixed + perComment × count over [count, ms]
// pairs, both kept at 0 or more; null without two videos to go by.
function timeModel(points) {
    if (points.length < 2) return null;
    const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;
    const x = mean(points.map(([count]) => count)), y = mean(points.map(([, ms]) => ms));
    const spread = points.reduce((sum, [count]) => sum + (count - x) ** 2, 0);
    let perComment = spread ? points.reduce((sum, [count, ms]) => sum + (count - x) * (ms - y), 0) / spread : 0;
    perComment = Math.max(0, perComment);
    let fixed = y - perComment * x;
    // A negative intercept means the counts explain everything.
    if (fixed < 0) { fixed = 0; perComment = y / (x || 1); }
    return {fixed, perComment};
}

Object.assign(zeeschuimer, {
    batch: null,
    jobs: [],
    // Live counts of the videos loading now (not saved): video id → counts.
    batch_live: new Map(),
    // Pauses are jittered and generous: TikTok rate-limits fast clients, and
    // the account doing the collection is the user's own.
    BATCH_PAUSE_MS: [4000, 8000],
    // Videos whose comments load at the same time, and video pages the first
    // pass fetches at the same time. Measured: one video at a time spends
    // ~95 s on ~950 comments, mostly waiting on single requests, so a 223-video
    // job took ~6 h. Each video keeps its own request pacing; after an HTTP
    // 403/429 all of them pause together (DIRECT_COOLDOWN_MS).
    // ponytail: fixed counts; make them settings if TikTok limits them.
    BATCH_PARALLEL: 3,
    MEDIA_PARALLEL: 4,
    BATCH_RATE_LIMIT_WAIT_MS: 10 * 60 * 1000,
    BATCH_MAX_ATTEMPTS: 3,
    // A video is given up only when its loader makes no progress (no new
    // request, comment or reply) for this long; a 60k-comment video needs
    // more than an hour, and the loader's own retries wait up to ~8 min.
    BATCH_STALL_MS: 15 * 60 * 1000,
    SEARCH_POLL_MS: 2000,

    sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    },

    // Jobs come from the 'jobs' setting; before 2.23 there was a single
    // collection run (the 'batch' setting), which becomes the first job.
    async batch_restore() {
        const [saved, legacy] = await Promise.all([db.settings.get('jobs'), db.settings.get('batch')]);
        this.jobs = saved && Array.isArray(saved.value) ? saved.value
            : legacy && legacy.value && Array.isArray(legacy.value.items) ? [legacy.value] : [];
        for (const job of this.jobs) {
            job.type = job.type || 'links';
            job.events = job.events || {captchas: 0, rateLimits: 0};
            // The tab and loader did not survive the restart; the video that
            // was running (or the search) is retried when the user resumes.
            for (const item of job.items) if (item.state === 'running') item.state = 'pending';
            if (['running', 'searching'].includes(job.state)) {
                job.state = 'paused';
                job.message = 'Interrupted by a browser restart. Press Resume to continue.';
            }
            job.tabId = null;
        }
        this.batch = this.jobs[this.jobs.length - 1] || null;
        await this.batch_save();
    },

    // Every job state change is saved, so the toolbar badge follows here.
    batch_save() {
        this.batch_badge();
        return db.settings.put({key: 'jobs', value: this.jobs});
    },

    job(id) {
        const job = this.jobs.find(entry => entry.id === id);
        if (!job) throw new Error('This job no longer exists.');
        return job;
    },

    // The job that is searching or collecting, if any.
    job_active() {
        return this.jobs.find(job => ['running', 'searching'].includes(job.state)) || null;
    },

    // Progress on the toolbar icon: "12/50" while running (orange) or paused
    // (red), "✓" when done, nothing for a job that has not started. A
    // captcha in a loader's tab takes precedence: "!" until it is solved.
    batch_badge() {
        browser.browserAction.setTitle({title: this.captcha_tab != null ? 'TikTok shows a captcha: solve it in the TikTok tab' : null});
        if (this.captcha_tab != null) {
            browser.browserAction.setBadgeText({text: '!'});
            browser.browserAction.setBadgeBackgroundColor({color: '#c62828'});
            return;
        }
        const status = this.batch_status();
        const shown = status && ['running', 'paused', 'done'].includes(status.state);
        const text = !shown ? '' : status.state === 'done' ? '✓' : `${status.done + status.failed + status.skipped}/${status.total}`;
        browser.browserAction.setBadgeText({text});
        browser.browserAction.setBadgeBackgroundColor({color: {running: '#c65f1c', paused: '#c62828', done: '#28645d'}[status && status.state] || '#c65f1c'});
    },

    async known_author(videoId) {
        const row = await db.items.where({item_id: videoId}).filter(item => item.source_platform === 'tiktok.com').first();
        const author = row && row.data && row.data.author;
        return author && (author.uniqueId || author.unique_id) || null;
    },

    // Accepts TikTok video or photo URLs, or bare video IDs, one per line. A
    // bare ID gets its author from the database (e.g. a hashtag candidate),
    // else the placeholder "_": TikTok's API needs only the ID, and a job
    // without a tab never opens the URL. A tab opening /@_/video/<id>
    // relies on TikTok resolving it (not verified).
    async parse_links(text) {
        const items = [];
        const unknown = [];
        const seen = new Set();
        for (const line of String(text || '').split(/\r?\n/)) {
            const entry = line.trim();
            if (!entry) continue;
            let author = null, kind = 'video', videoId = null;
            const match = entry.match(/tiktok\.com\/@([^/?#\s]+)\/(video|photo)\/(\d+)/);
            if (match) {
                try { author = decodeURIComponent(match[1]); } catch (_) { author = match[1]; }
                kind = match[2];
                videoId = match[3];
            } else if (/^\d+$/.test(entry)) {
                if (seen.has(entry)) continue;
                videoId = entry;
                author = await this.known_author(entry) || '_';
            }
            if (!videoId || !author) { unknown.push(entry); continue; }
            if (seen.has(videoId)) continue;
            seen.add(videoId);
            items.push(this.job_item(videoId, `https://www.tiktok.com/@${encodeURIComponent(author)}/${kind}/${videoId}`));
        }
        if (!items.length) throw new Error('No usable TikTok video URLs or video IDs in the list.');
        return {items, unknown};
    },

    job_item(videoId, url) {
        return {videoId, url, state: 'pending', attempts: 0};
    },

    // A new job, added to the list. `limits` are Apify's per-video limits:
    // top-level comments, and replies per comment (0: no replies); empty or
    // missing means all.
    job_add({type, name, limits = {}, items = [], state, search = null}) {
        const limit = value => value === '' || value == null || !(Number(value) >= 0) ? null : Math.floor(Number(value));
        const base = this.run_name(name, search ? search.tag : 'run');
        let runName = base;
        for (let n = 2; this.jobs.some(job => job.name === runName); n++) runName = `${base}-${n}`;
        const job = {id: `job-${Date.now()}-${this.jobs.length + 1}`, type, name: runName, folder: `tidaltales-comments/runs/${runName}`,
            createdAt: Date.now(), startedAt: null, finishedAt: null, state, message: '', tabId: null, waitUntil: null,
            items, search, sample: type === 'links' ? {rule: 'video links', size: items.length} : null,
            limits: {commentsPerVideo: limit(limits.commentsPerVideo) || null, repliesPerComment: limit(limits.repliesPerComment)},
            events: {captchas: 0, rateLimits: 0}};
        this.jobs.push(job);
        return job;
    },

    // The dashboard's new job, queued behind the running one.
    async job_create({source, text, tag, maxVideos, review, name, limits}) {
        await this.batch_ready;
        let job, unknown = [];
        if (source === 'hashtag') {
            const clean = String(tag || '').trim().replace(/^#/, '').toLowerCase();
            if (!/^[\p{L}\p{N}_]+$/u.test(clean)) throw new Error('Enter one hashtag, for example #bundestag.');
            const settings = this.capture_settings;
            if (settings.paused || !settings.modules.tiktok) throw new Error('Turn on collecting videos (and resume capture) first.');
            job = this.job_add({type: 'hashtag', name, limits, state: 'queued',
                search: {tag: clean, maxVideos: Number(maxVideos) > 0 ? Math.floor(Number(maxVideos)) : null, review: Boolean(review)}});
        } else {
            const parsed = await this.parse_links(text);
            unknown = parsed.unknown;
            job = this.job_add({type: 'links', name, limits, items: parsed.items, state: 'queued'});
            await this.run_start_files(job);
        }
        await this.batch_save();
        await this.jobs_next();
        return {id: job.id, name: job.name, videos: job.items.length, unknown, state: job.state};
    },

    // Starts the oldest queued job unless one is active.
    async jobs_next() {
        if (this.job_active()) return;
        const next = this.jobs.find(job => job.state === 'queued');
        if (next) await this.job_start(next.id);
    },

    // Starts or resumes a job: a hashtag job without its frame searches,
    // any other collects. While another job is active it is queued instead.
    async job_start(id) {
        await this.batch_ready;
        const job = this.job(id);
        const active = this.job_active();
        if (active && active !== job) {
            job.state = 'queued';
            job.message = 'Starts when the running job is done.';
            await this.batch_save();
            return this.batch_status(job);
        }
        this.batch = job;
        if (job.type === 'hashtag' && !job.frame) {
            this.batch_run = this.job_search(job).catch(async error => {
                job.state = 'paused';
                job.message = `The search stopped: ${error && error.message || error}`;
                await this.batch_save();
            });
            return this.batch_status(job);
        }
        return this.collect_start(job);
    },

    // What the add-on, browser and settings were, for the methods section.
    client_info() {
        return {plugin_version: browser.runtime.getManifest().version, user_agent: navigator.userAgent, language: navigator.language,
            time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone};
    },

    job_begin(job, state, message) {
        Object.assign(job, {state, message, startedAt: job.startedAt || Date.now(), client: job.client || this.client_info()});
    },

    // A hashtag job's search: the comment loader scrolls TikTok's tag page in
    // its own window, as on a tag page the user opened (TikTok's hashtag
    // endpoints refuse unsigned requests), and the listed videos are
    // captured as hashtag candidates. The window stays visible, so the user
    // sees the search (and any captcha). The frame is what this search
    // stored, in TikTok's order; it does not change afterwards.
    async job_search(job) {
        const search = job.search;
        this.job_begin(job, 'searching', 'Opening TikTok\'s hashtag page…');
        search.startedAt = Date.now();
        search.found = 0;
        await this.batch_save();
        let status = null, closed = false;
        try {
            job.tabId = await this.open_window(job.tabId, `https://www.tiktok.com/tag/${encodeURIComponent(search.tag)}`);
            await this.sleep(1500);
            status = await this.loader_command(job.tabId, {action: 'start', options: {max: search.maxVideos || 0}});
            while (status && status.state === 'running' && job.state === 'searching') {
                search.found = status.videos || 0;
                job.message = status.message || '';
                await this.sleep(this.SEARCH_POLL_MS);
                status = await this.loader_command(job.tabId, {action: 'status'});
            }
        } catch (_) {
            closed = true;
        }
        // Paused (or removed) meanwhile: the loader stops; Resume searches anew.
        if (job.state !== 'searching') {
            if (!closed) await this.loader_command(job.tabId, {action: 'stop'}).catch(() => {});
            return;
        }
        search.endedAt = Date.now();
        search.message = closed ? 'The TikTok window was closed during the search.' : status && status.message || '';
        await this.job_freeze(job);
        if (!job.items.length) {
            Object.assign(job, {state: 'done', finishedAt: Date.now(), message: `No videos found. ${search.message}`.trim()});
            await this.run_write('run.json', JSON.stringify(this.run_manifest(job), null, 2), job);
            await this.batch_save();
            return this.jobs_next();
        }
        await this.run_start_files(job);
        if (search.review) {
            job.state = 'review';
            job.message = `${job.items.length} videos found. Check them under Results, then collect their comments.`;
            await this.batch_save();
            return this.jobs_next();
        }
        return this.collect_start(job);
    },

    // The frame: the candidates this search stored (rows are numbered as
    // they are stored, so their order is TikTok's), each video once.
    async job_freeze(job) {
        const {tag, startedAt, maxVideos} = job.search;
        const rows = (await db.items.where('[candidate_hashtag+item_id]').between([tag, Dexie.minKey], [tag, Dexie.maxKey]).toArray())
            .filter(row => row.timestamp_collected >= startedAt && !isComment(row)).sort((a, b) => a.id - b.id);
        const ranks = new Map();
        for (const row of rows) if (!ranks.has(row.item_id)) ranks.set(row.item_id, ranks.size + 1);
        const latest = new Map(latestById(rows).map(row => [row.item_id, row]));
        let frame = [...ranks.keys()].map(videoId => ({videoId, rank: ranks.get(videoId), url: videoCard(latest.get(videoId)).url}));
        if (maxVideos) frame = frame.slice(0, maxVideos);
        job.frame = frame;
        job.search.found = frame.length;
        job.items = frame.map(entry => this.job_item(entry.videoId, entry.url));
        job.hashtags = [tag];
        job.sample = {rule: 'all videos found', size: frame.length};
        const kept = new Set(frame.map(entry => entry.videoId));
        const records = hashtagCandidates(rows).filter(record => kept.has(record.post_id))
            .map(record => ({rank: ranks.get(record.post_id), ...record})).sort((a, b) => a.rank - b.rank);
        if (records.length) await this.run_write('frame.jsonl', jsonl(records), job);
    },

    // A reviewed hashtag job collects the selected videos (or all of them).
    async job_collect(id, videoIds) {
        const job = this.job(id);
        if (job.state !== 'review') throw new Error('This job is not waiting for a review.');
        if (videoIds && videoIds.length) {
            const wanted = new Set(videoIds.map(String));
            job.items = job.items.filter(item => wanted.has(item.videoId));
            if (!job.items.length) throw new Error('None of the selected videos belongs to this job.');
            job.sample = {rule: `selected by the researcher from ${job.frame.length} found`, size: job.items.length};
            await this.run_write('sample.txt', job.items.map(item => item.url).join('\n') + '\n', job);
        }
        job.state = 'queued';
        job.message = '';
        await this.batch_save();
        await this.jobs_next();
        return `${job.name}: collecting the comments of ${job.items.length} videos.`;
    },

    // Removes a job from the list; its files and collected data stay.
    async job_remove(id) {
        const job = this.job(id);
        if (['running', 'searching'].includes(job.state)) throw new Error('Pause the job before removing it.');
        this.jobs = this.jobs.filter(entry => entry !== job);
        if (this.batch === job) this.batch = this.jobs[this.jobs.length - 1] || null;
        await this.batch_save();
    },

    // Shows the window of a searching job (or the tab of a job's video).
    async job_show(id) {
        const job = this.job(id);
        try { await this.show_tab(job.tabId); }
        catch (_) { throw new Error('The TikTok window of this job was closed.'); }
    },

    // A run's name is its folder name: letters, digits, ".", "-" and "_".
    // Without one, the start time names it.
    run_name(name, prefix = 'run') {
        const clean = value => String(value || '').trim().replace(/[^\w.-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 60);
        return clean(name) || `${clean(prefix) || 'run'}-${new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-')}`;
    },

    // What the sample was drawn from and how the job is set up. A list's
    // candidates are every hashtag candidate in the database; a hashtag
    // job's frame is its search (frame.jsonl).
    async run_start_files(job = this.batch) {
        await this.run_write('sample.txt', job.items.map(item => item.url).join('\n') + '\n', job);
        if (job.type !== 'hashtag') {
            const ids = new Set(job.items.map(item => item.videoId));
            const candidates = hashtagCandidates(await db.items.orderBy('[candidate_hashtag+item_id]').toArray());
            job.hashtags = [...new Set(candidates.filter(record => ids.has(record.post_id)).flatMap(record => record.matched_hashtags))].sort();
            if (candidates.length) await this.run_write('candidates.jsonl', jsonl(candidates), job);
        }
        await this.batch_save();
        await this.run_write('run.json', JSON.stringify(this.run_manifest(job), null, 2), job);
    },

    // All of the job's comments in one file, in Apify's format too, and the
    // final run.json.
    async run_finish_files(job = this.batch) {
        const rows = await db.items.where('data.aweme_id').anyOf(job.items.map(item => item.videoId)).toArray();
        await this.run_write('comments.jsonl', jsonl(seminarComments(rows, this.run_id(job)).records), job);
        await this.run_save_apify(job.id, rows);
        await this.run_write('run.json', JSON.stringify(this.run_manifest(job), null, 2), job);
    },

    // comments_apify.json: the job's comments so far, as Apify's TikTok
    // Comments Scraper exports them (the video rows supply the authors).
    async run_save_apify(id, rows = null) {
        const job = this.job(id);
        const ids = job.items.map(item => item.videoId);
        rows = rows || await db.items.where('data.aweme_id').anyOf(ids).toArray();
        const videos = await db.items.where('item_id').anyOf(ids).toArray();
        const comments = commentsForExport([...videos, ...rows]);
        const saved = await this.run_write('comments_apify.json', JSON.stringify(comments, null, 2), job);
        return saved ? `Saved ${comments.length} comments to the job's folder as comments_apify.json.` : job.saveError;
    },

    // The loader's options for the engine job's videos.
    run_options() {
        const {commentsPerVideo, repliesPerComment} = this.batch.limits || {};
        return {max: commentsPerVideo || 0, includeReplies: repliesPerComment !== 0, maxReplies: repliesPerComment || 0};
    },

    run_id(job = this.batch) {
        return `tidaltales-comments-${job.name}`;
    },

    // For the methods section: what the job was, when, with which version,
    // client and settings, from which frame and sample, and how it went.
    run_manifest(job = this.batch) {
        const status = this.batch_status(job);
        const iso = time => time ? new Date(time).toISOString() : null;
        const search = job.search && {hashtag: job.search.tag, max_videos: job.search.maxVideos, review: job.search.review,
            started_at: iso(job.search.startedAt), ended_at: iso(job.search.endedAt), found: job.frame ? job.frame.length : null,
            message: job.search.message || null};
        return {run: job.name, run_id: this.run_id(job), type: job.type, plugin_version: browser.runtime.getManifest().version,
            created_at: iso(job.createdAt), started_at: iso(job.startedAt), finished_at: iso(job.finishedAt), hashtags: job.hashtags || [],
            search: search || null, sample: job.sample || null,
            limits: job.limits || {commentsPerVideo: null, repliesPerComment: null},
            videos: {total: status.total, done: status.done, failed: status.failed, skipped: status.skipped,
                // The first pass: video pages fetched (metadata and files) before any comments.
                saved_first: status.media, first_pass_complete: Boolean(job.mediaDone)},
            comments: {collected: status.collected, tiktok_count: status.expected},
            events: {captchas: job.events.captchas, rate_limit_waits: job.events.rateLimits},
            client: job.client || null, settings: this.capture_settings_snapshot(),
            pacing: {videos_in_parallel: this.BATCH_PARALLEL, first_pass_pages_in_parallel: this.MEDIA_PARALLEL, pause_between_videos_ms: this.BATCH_PAUSE_MS, pause_between_requests_ms: [300, 700], reply_threads_in_parallel: tidalReplyParallel,
                rate_limit_wait_ms: this.BATCH_RATE_LIMIT_WAIT_MS, max_attempts: this.BATCH_MAX_ATTEMPTS,
                cooldown_after_403_429_ms: this.DIRECT_COOLDOWN_MS}};
    },

    // Writes a file into the job's folder; a failure stays in the status.
    // Returns whether it was saved.
    async run_write(name, text, job = this.batch) {
        const result = await tidalStorage.saveText(`${job.folder}/${name}`, text);
        // Kept apart from the message, which later steps overwrite.
        if (result.status !== 'complete') {
            job.saveError = `Could not save ${name} to Downloads (${result.error || result.status}). Export from the popup before closing Firefox.`;
        }
        return result.status === 'complete';
    },

    // Shows the job's folder in the file manager, by its run.json.
    async run_show_folder(id) {
        const job = this.job(id);
        const wanted = `${job.folder}/run.json`;
        const files = await browser.downloads.search({query: [job.name]});
        const file = files.find(item => item.exists !== false && String(item.filename).replace(/\\/g, '/').endsWith(wanted));
        if (!file) throw new Error('Nothing of this job is saved in Downloads yet.');
        await browser.downloads.show(file.id);
    },

    async collect_start(job) {
        if (!job.items.some(item => item.state === 'pending')) throw new Error('Every video in this job has been processed.');
        this.batch = job;
        this.job_begin(job, 'running', '');
        await this.batch_save();
        this.batch_run = this.batch_loop().catch(async error => {
            job.state = 'paused';
            job.message = `Stopped: ${error && error.message || error}`;
            await this.batch_save();
        });
        return this.batch_status(job);
    },

    // Pauses a job: a search stops, a collection finishes its current
    // request and retries the video later.
    async batch_pause(id) {
        await this.batch_ready;
        const job = this.job(id);
        if (!['running', 'searching', 'queued'].includes(job.state)) return this.batch_status(job);
        job.state = 'paused';
        job.message = job.frame || job.type !== 'hashtag' ? 'Paused. The current video will be retried when you resume.' : 'Paused. Resume searches again.';
        // batch_process and job_search notice within a second and stop the loader.
        await this.batch_save();
        return this.batch_status(job);
    },

    // First pass of a collection: each video's page once, so the metadata
    // and the video file of the whole sample are saved within minutes,
    // before the hours its comments take (a video deleted meanwhile stays in
    // the sample). The comment pass fetches the page again for TikTok's
    // comment count; the file is not downloaded twice (see parse_request).
    // Jobs from before 2.26 start this pass for their remaining videos.
    async batch_media(job) {
        const todo = job.items.filter(item => item.state === 'pending' && !item.mediaAt);
        let next = 0, refused = false;
        const worker = async () => {
            while (job.state === 'running' && !refused && next < todo.length) {
                const item = todo[next++];
                const page = await this.direct_get({path: new URL(item.url).pathname}, {id: -1, url: item.url}).catch(() => null);
                // A refusal (rate limit) ends this pass; the comment pass, which
                // retries with pauses, fetches the remaining pages itself.
                if (page && [403, 429].includes(page.status)) { refused = true; return; }
                item.mediaAt = Date.now();
                await this.batch_save();
                const [min, max] = this.BATCH_PAUSE_MS;
                await this.batch_wait((min + Math.random() * (max - min)) / 2);
            }
        };
        await Promise.all(Array.from({length: this.MEDIA_PARALLEL}, worker));
        if (job.state === 'running') job.mediaDone = true;
    },

    // Each video's comment count from its stored metadata (the first pass or
    // the search), for the job's total and its time left.
    async batch_expect(job) {
        for (const item of job.items) {
            if (item.expected != null) continue;
            const rows = await db.items.where('item_id').equals(item.videoId).filter(row => !isComment(row)).toArray();
            const latest = latestById(rows)[0];
            item.expected = latest ? videoCard(latest).comments || 0 : null;
        }
    },

    // The job's downloaded files (video, cover, metadata), from Firefox's
    // download list: their number and size in bytes.
    async job_files(id) {
        const ids = new Set(this.job(id).items.map(item => item.videoId));
        const sizes = new Map();
        for (const file of await browser.downloads.search({query: ['tidaltales-comments'], state: 'complete'})) {
            const name = String(file.filename || '').replace(/\\/g, '/');
            const match = name.match(/\/tiktok\/[^/]+\/(\d+)(?:_[^/]*)?\.\w+$/);
            if (match && ids.has(match[1]) && file.exists !== false) sizes.set(name, Number(file.fileSize || file.totalBytes) || 0);
        }
        return {files: sizes.size, bytes: [...sizes.values()].reduce((sum, size) => sum + size, 0)};
    },

    async batch_loop() {
        const job = this.batch;
        if (!job.mediaDone) await this.batch_media(job);
        await this.batch_expect(job);
        await Promise.all(Array.from({length: this.BATCH_PARALLEL}, () => this.batch_worker(job)));
        if (job.state !== 'running' || job.items.some(item => ['pending', 'running'].includes(item.state))) return;
        job.state = 'done';
        job.message = 'All videos processed.';
        job.finishedAt = Date.now();
        await this.batch_save();
        await this.run_finish_files(job);
        await this.batch_save();
        return this.jobs_next();
    },

    // Takes the next pending video until none is left. batch_process marks
    // it running before its first await, so workers never share a video.
    async batch_worker(job) {
        while (job.state === 'running') {
            const item = job.items.find(entry => entry.state === 'pending');
            if (!item) return;
            const settings = this.capture_settings;
            if (settings.paused || !settings.modules.tiktok || !settings.modules.comments) {
                job.state = 'paused';
                job.message = 'Turn on TikTok Videos and Comments capture (and resume capture), then resume the job.';
                await this.batch_save();
                return;
            }
            await this.batch_process(item);
            await this.batch_save();
            await this.batch_autosave(item);
            const [min, max] = this.BATCH_PAUSE_MS;
            await this.batch_wait(min + Math.random() * (max - min));
        }
    },

    // Sleeps in short steps so a pause takes effect quickly.
    async batch_wait(ms) {
        const until = Date.now() + ms;
        while (this.batch && this.batch.state === 'running' && Date.now() < until) {
            await this.sleep(Math.min(1000, Math.max(0, until - Date.now())));
        }
    },

    // Loads `url` in tab `tabId` if it still exists, else in a new unfocused
    // window the user can watch (which Firefox does not throttle), and waits
    // for it. Returns the tab's id.
    async open_window(tabId, url) {
        let tab = null;
        if (tabId != null) {
            try { tab = await browser.tabs.get(tabId); } catch (_) { tab = null; }
        }
        const loaded = this.wait_for_tab_load();
        tab = tab ? await browser.tabs.update(tab.id, {url})
            : (await browser.windows.create({url, focused: false, width: 520, height: 900})).tabs[0];
        await loaded(tab.id);
        return tab.id;
    },

    // The tab where a loader waits for a captcha to be solved (see
    // comment-loader.js), or null. Each captcha counts for the active job.
    captcha_tab: null,
    captcha_seen(tabId, on) {
        const active = this.job_active();
        if (on && this.captcha_tab !== tabId && active) active.events.captchas++;
        if (on) this.captcha_tab = tabId;
        else if (this.captcha_tab === tabId) this.captcha_tab = null;
        this.batch_badge();
    },
    async captcha_show() {
        if (this.captcha_tab != null) await this.show_tab(this.captcha_tab);
    },

    async show_tab(tabId) {
        const tab = await browser.tabs.update(tabId, {active: true});
        await browser.windows.update(tab.windowId, {focused: true});
    },


    // Resolves when the tab finishes loading, or after 45 s; the loader copes
    // with a page that is still settling.
    wait_for_tab_load() {
        let target = null;
        let done;
        const finished = new Promise(resolve => { done = resolve; });
        const listener = (tabId, change) => { if (tabId === target && change.status === 'complete') done(); };
        browser.tabs.onUpdated.addListener(listener);
        return async tabId => {
            target = tabId;
            await Promise.race([finished, this.sleep(45000)]);
            browser.tabs.onUpdated.removeListener(listener);
        };
    },

    // The comment loader runs here in the background for the video's ID: no
    // tab, no page load. Returns the loader's command function.
    batch_controller(item) {
        const loader = tidalCommentLoaderFactory(this.video_env(item));
        return message => loader.command(message);
    },

    // The loader's page interface for a video loaded here in the background
    // (a job's video, or an open video, see loader_command): its requests
    // are stored as if captured on the video's page (tab id -1).
    video_env(item) {
        const page = {id: -1, url: item.url};
        return {
            now: () => Date.now(), path: () => new URL(item.url).pathname,
            videoId: () => item.videoId, hashtag: () => null,
            fetchPage: (path, params, flags) => this.direct_get({path, params, ...flags}, page),
            known: videoId => this.known_comments(videoId),
            saveProgress: (videoId, threads, cursor) => this.video_progress_save(videoId, threads, cursor),
            apiDelay: () => 300 + Math.random() * 400,
            sleep: ms => this.sleep(ms)
        };
    },

    async batch_process(item) {
        item.state = 'running';
        item.attempts += 1;
        item.startedAt = Date.now();
        await this.batch_save();
        let status = null;
        try {
            const command = await this.batch_controller(item);
            status = await command({action: 'start', options: this.run_options()});
            const progress = () => status ? [status.requests, status.comments, status.replies].join('/') : '';
            let last = progress(), lastChange = Date.now();
            while (status && status.state === 'running' && this.batch.state === 'running' && Date.now() - lastChange < this.BATCH_STALL_MS) {
                await this.sleep(1000);
                status = await command({action: 'status'});
                // The current video's live counts for the dashboard (not saved).
                if (status) this.batch_live.set(item.videoId, {comments: status.comments || 0, replies: status.replies || 0, requests: status.requests || 0});
                if (progress() !== last) [last, lastChange] = [progress(), Date.now()];
            }
            if (status && status.state === 'running') {
                await command({action: 'stop'});
                if (this.batch.state !== 'running') { item.state = 'pending'; return; }
                status.message = `No progress for ${this.BATCH_STALL_MS / 60000} minutes, so the video was stopped.`;
            }
        } catch (error) {
            status = {message: `Could not process the video: ${error && error.message || error}`};
        }
        if (this.batch.state !== 'running') { item.state = 'pending'; return; }
        const video = await db.items.where({item_id: item.videoId})
            .filter(row => row.source_platform === 'tiktok.com' && row.download_status !== 'not_applicable').first();
        Object.assign(item, {
            endedAt: Date.now(), video: Boolean(video), mode: status && status.mode || null,
            comments: status && status.comments || 0, replies: status && status.replies || 0,
            saved: status && status.saved || 0, total: status && status.total || null, requests: status && status.requests || 0,
            // The loader's last error says why (TikTok's answer), for the report.
            message: status ? [status.message, status.lastError].filter(Boolean).join(' ') : ''
        });
        // Private or deleted: the real cause, not "failed".
        if (status && status.skipped) { item.state = 'skipped'; item.reason = status.skipped; return; }
        const refused = /stopped answering/.test(item.message) || /^Could not process/.test(item.message);
        if (!refused) {
            item.state = video ? 'done' : 'failed';
            if (!video) item.message = `${item.message} The video's metadata was not captured.`.trim();
            return;
        }
        if (item.attempts >= this.BATCH_MAX_ATTEMPTS) {
            item.state = 'failed';
            this.batch.state = 'paused';
            this.batch.message = 'TikTok keeps refusing requests. Resume later; the failed video stays in the report.';
            return;
        }
        // Most likely a rate limit: wait, then retry the same video.
        item.state = 'pending';
        this.batch.waitUntil = Date.now() + this.BATCH_RATE_LIMIT_WAIT_MS;
        this.batch.events.rateLimits++;
        this.batch.message = 'TikTok is limiting requests; waiting before retrying.';
        await this.batch_save();
        await this.batch_wait(this.BATCH_RATE_LIMIT_WAIT_MS);
        this.batch.waitUntil = null;
        if (this.batch.state === 'running') this.batch.message = '';
    },

    // After each video, its comments (comments.jsonl format) and the report
    // go to the run's folder. A temporarily loaded add-on can lose its
    // database when Firefox closes; these files stay.
    async batch_autosave(item) {
        const rows = await db.items.where('data.aweme_id').equals(item.videoId).toArray();
        const {records} = seminarComments(rows, this.run_id());
        if (records.length) await this.run_write(`comments/${item.videoId}.jsonl`, jsonl(records));
        await this.run_write('report.json', JSON.stringify(this.batch, null, 2));
    },

    // A job's progress. collected/expected: comments and replies loaded, and
    // TikTok's count for the videos handled so far (its coverage).
    batch_status(batch = this.batch) {
        if (!batch) return null;
        const count = state => batch.items.filter(item => item.state === state).length;
        const finished = batch.items.filter(item => item.endedAt && item.startedAt);
        const averageMs = finished.length ? finished.reduce((sum, item) => sum + item.endedAt - item.startedAt, 0) / finished.length : null;
        const running = batch.items.filter(item => item.state === 'running');
        const live = running.map(item => this.batch_live.get(item.videoId)).filter(Boolean);
        const sum = (list, value) => list.reduce((total, entry) => total + (Number(value(entry)) || 0), 0);
        const parallel = this.BATCH_PARALLEL;
        // First pass: one page per video, timed by when each was saved.
        const saved = batch.items.map(item => item.mediaAt).filter(Boolean).sort((a, b) => a - b);
        const firstSpan = saved.length > 1 ? saved[saved.length - 1] - saved[0] : 0;
        const firstRate = firstSpan ? (saved.length - 1) / firstSpan : null; // videos per ms
        const firstLeft = batch.items.filter(item => item.state === 'pending' && !item.mediaAt).length;
        // Comment pass: rates over the time the finished videos took, times
        // the videos loading side by side (requests only for videos that
        // recorded them, from 2.28 on).
        const timed = batch.items.filter(item => item.endedAt && item.startedAt);
        const busyMs = sum(timed, item => item.endedAt - item.startedAt) / parallel;
        const requested = timed.filter(item => item.requests != null);
        const requestMs = sum(requested, item => item.endedAt - item.startedAt) / parallel;
        // Time left: a video takes a fixed time plus a time per comment
        // TikTok counts, fitted to the videos done (TikTok lists big videos
        // first, so comments alone underestimate many small ones), applied to
        // the counts the metadata gives for the videos left.
        const fit = timeModel(timed.filter(item => item.total != null).map(item => [item.total, item.endedAt - item.startedAt]));
        const loadedNow = new Map(running.map(item => [item, this.batch_live.get(item.videoId)]));
        const workLeft = fit && sum(batch.items.filter(item => ['pending', 'running'].includes(item.state)), item => {
            const counts = loadedNow.get(item);
            return fit.fixed * (counts ? 0.5 : 1) + fit.perComment * Math.max(0, (item.expected || 0) - (counts ? counts.comments + counts.replies : 0));
        });
        const message = [batch.message, batch.saveError].filter(Boolean).join(' ');
        const handled = batch.items.filter(item => item.endedAt);
        return {id: batch.id, name: batch.name, type: batch.type, state: batch.state, message, total: batch.items.length,
            createdAt: batch.createdAt, startedAt: batch.startedAt || null, finishedAt: batch.finishedAt || null,
            search: batch.search || null, sample: batch.sample || null, limits: batch.limits || null, events: batch.events,
            client: batch.client || null, folder: batch.folder,
            collected: handled.reduce((sum, item) => sum + (item.comments || 0) + (item.replies || 0), 0),
            expected: handled.reduce((sum, item) => sum + (item.total || 0), 0),
            done: count('done'), failed: count('failed'), skipped: count('skipped'), pending: count('pending') + running.length,
            current: running.map(item => item.videoId), averageMs, parallel, waitUntil: batch.waitUntil, now: Date.now(),
            // TikTok's comment count of every video in the job, from the metadata.
            expectedAll: sum(batch.items, item => item.total || item.expected),
            firstPass: {saved: saved.length, requests: saved.length, startedAt: saved[0] || null, endedAt: batch.mediaDone ? saved[saved.length - 1] || null : null,
                perMinute: firstRate && firstRate * 60000, etaMs: firstRate && firstLeft ? firstLeft / firstRate : null},
            commentPass: {requests: sum(batch.items, item => item.requests) + sum(live, counts => counts.requests),
                perMinute: busyMs ? sum(timed, item => (item.comments || 0) + (item.replies || 0)) / busyMs * 60000 : null,
                requestsPerSecond: requestMs ? sum(requested, item => item.requests) / requestMs * 1000 : null,
                etaMs: workLeft ? workLeft / parallel : null},
            // 'media' while the first pass saves the videos, then 'comments'.
            phase: batch.mediaDone ? 'comments' : 'media',
            media: batch.items.filter(item => item.mediaAt).length,
            // The videos loading now: comments and replies so far.
            live: running.length ? {videos: running.length, loaded: sum(live, counts => counts.comments + counts.replies)} : null};
    },

    // Every job for the dashboard, newest first.
    jobs_status() {
        return this.jobs.map(job => this.batch_status(job)).reverse();
    }
});
zeeschuimer.batch_ready = zeeschuimer.ready.then(() => zeeschuimer.batch_restore());
zeeschuimer.batch_ready.catch(error => console.error('Tidal Tales batch restore failed:', error));
