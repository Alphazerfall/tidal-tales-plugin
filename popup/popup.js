const CSV_HEADERS = [
    'Database ID', 'Platform', 'Content Type', 'Item ID', 'Collected At', 'Posted At',
    'Username', 'User ID', 'Caption', 'Permalink', 'Media Type', 'Duration (s)',
    'Expiration', 'Is Verified', 'Likes', 'Comments', 'Shares', 'Plays',
    'Download Status', 'JSON Paths', 'Image Paths', 'Video Paths', 'Other Local Paths',
    'File Statuses', 'Download Errors', 'Legacy Expected JSON Path',
    'Legacy Expected Image Path', 'Legacy Expected Video Path', 'Source Page URL',
    'Source Request URL', 'Raw Data JSON'
];

function valueAt(object, paths, fallback = '') {
    for (const path of paths) {
        let value = object;
        for (const key of path.split('.')) value = value != null ? value[key] : undefined;
        if (value !== undefined && value !== null && value !== '') return value;
    }
    return fallback;
}

function asText(value) {
    if (value == null) return '';
    if (['string', 'number', 'boolean'].includes(typeof value)) return String(value);
    try {
        return JSON.stringify(value);
    } catch (error) {
        return String(value);
    }
}

function isoDate(value, milliseconds = false) {
    if (value == null || value === '') return '';
    if (typeof value === 'string' && !/^\d+(\.\d+)?$/.test(value)) {
        const parsed = new Date(value);
        return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
    }
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return '';
    const date = new Date(milliseconds || numeric > 100000000000 ? numeric : numeric * 1000);
    return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function platformLabel(item) {
    if (item.source_platform === 'tiktok.com') return 'TikTok';
    if (['instagram.com', 'instagram-stories'].includes(item.source_platform)) return 'Instagram';
    return item.source_platform || 'Unknown';
}

function permalink(item, type) {
    const data = item.data || {};
    const explicit = valueAt(data, ['permalink', 'url', 'tiktok_url']);
    if (typeof explicit === 'string' && /^https?:\/\//i.test(explicit)) return explicit;
    if (item.source_platform === 'tiktok.com') {
        const username = valueAt(data, ['author.uniqueId', 'author.unique_id', 'username']);
        const id = valueAt(data, ['id', 'aweme_id', 'awemeId'], item.item_id);
        return username && id ? `https://www.tiktok.com/@${username}/video/${id}` : '';
    }
    if (item.source_platform === 'instagram.com' && ['Post', 'Reel'].includes(type)) {
        const code = valueAt(data, ['code', 'shortcode']);
        if (code) return `https://www.instagram.com/${type === 'Reel' ? 'reel' : 'p'}/${code}/`;
    }
    return '';
}

function contentType(item) {
    const data = item.data || {};
    const explicit = asText(data._tt_type).toLowerCase();
    if (explicit === 'comment') return 'TikTok comment';
    if (explicit.includes('story')) return 'Story';
    if (explicit.includes('reel')) return 'Reel';
    if (explicit.includes('tiktok') || explicit.includes('video')) {
        return item.source_platform === 'tiktok.com' ? 'TikTok video' : 'Reel';
    }
    if (explicit.includes('post') || explicit.includes('photo') || explicit.includes('carousel')) {
        return item.source_platform === 'tiktok.com' ? 'TikTok post' : 'Post';
    }
    if (item.source_platform === 'instagram-stories' || data.expiring_at || data.story_bloks_stickers) return 'Story';
    if (item.source_platform === 'tiktok.com') return 'TikTok video';
    const pageUrl = `${item.source_platform_url || ''} ${item.source_url || ''}`;
    if (/\/reels?\//i.test(pageUrl) || data.product_type === 'clips') return 'Reel';
    if (item.source_platform === 'instagram.com') return 'Post';
    return 'Unknown';
}

function classifyFile(file) {
    const type = asText(file && file.type).toLowerCase();
    const filename = asText(file && file.filename).toLowerCase();
    if (type.includes('json') || filename.endsWith('.json')) return 'json';
    if (type.includes('image') || /\.(jpe?g|png|webp|gif|avif)$/.test(filename)) return 'image';
    if (type.includes('video') || /\.(mp4|webm|mov|m4v)$/.test(filename)) return 'video';
    return 'other';
}

function fileDetails(item) {
    const files = Array.isArray(item.local_files) ? item.local_files.filter(file => file && typeof file === 'object') : [];
    const paths = {json: [], image: [], video: [], other: []};
    const statuses = [];
    const errors = [];
    for (const file of files) {
        const filename = asText(file.filename);
        const status = asText(file.status).toLowerCase();
        // Planned filenames only become local paths after Firefox confirms the
        // download, or an exact existing download is found.
        if (filename && ['complete', 'completed', 'downloaded', 'exists', 'existing'].includes(status)) {
            paths[classifyFile(file)].push(filename);
        }
        if (file.status) statuses.push(`${filename || classifyFile(file)}: ${asText(file.status)}`);
        if (file.error) errors.push(`${filename || classifyFile(file)}: ${asText(file.error)}`);
    }
    return {files, paths, statuses, errors};
}

function legacyExpectedPaths(item, type) {
    if (type !== 'Story' || Array.isArray(item.local_files)) return {};
    const data = item.data || {};
    const username = valueAt(data, ['user.username', 'username']);
    const id = valueAt(data, ['pk', 'id'], item.item_id);
    if (!username || !id) return {};
    const base = `tidaltales/${username}/${id}`;
    return {
        json: `${base}.json`,
        image: data.image_versions2 ? `${base}.jpg` : '',
        video: Array.isArray(data.video_versions) && data.video_versions.length ? `${base}.mp4` : ''
    };
}

function downloadStatus(item, details, hasLegacyPaths) {
    if (item.download_status != null && item.download_status !== '') return asText(item.download_status);
    if (details.errors.length) return 'failed';
    if (details.files.length) {
        const statuses = details.files.map(file => asText(file.status).toLowerCase());
        if (statuses.some(status => ['failed', 'error'].includes(status))) return 'failed';
        if (statuses.some(status => ['pending', 'started'].includes(status))) return 'pending';
        return statuses.every(status => ['complete', 'completed', 'downloaded', 'exists', 'existing', 'skipped'].includes(status))
            ? 'complete' : 'recorded';
    }
    return hasLegacyPaths ? 'unknown (legacy paths unverified)' : 'not recorded';
}

function toExportRow(item) {
    const data = item.data || {};
    const type = contentType(item);
    const details = fileDetails(item);
    const legacy = legacyExpectedPaths(item, type);
    return {
        'Database ID': item.id,
        'Platform': platformLabel(item),
        'Content Type': type,
        'Item ID': valueAt(data, ['pk', 'id', 'code'], item.item_id),
        'Collected At': isoDate(item.timestamp_collected, true),
        'Posted At': isoDate(valueAt(data, ['taken_at', 'taken_at_timestamp', 'createTime', 'create_time', 'unix_timestamp', 'timestamp'])),
        'Username': valueAt(data, ['user.username', 'owner.username', 'author.uniqueId', 'author.username', 'username', 'author']),
        'User ID': valueAt(data, ['user.pk', 'user.id', 'owner.id', 'author.id', 'authorId', 'author_id']),
        'Caption': asText(valueAt(data, ['caption.text', 'edge_media_to_caption.edges.0.node.text', 'caption', 'desc', 'body'])),
        'Permalink': permalink(item, type),
        'Media Type': asText(valueAt(data, ['media_type', '__typename', 'product_type', 'video.format'])),
        'Duration (s)': valueAt(data, ['video_duration', 'video.duration', 'duration']),
        'Expiration': isoDate(valueAt(data, ['expiring_at'])),
        'Is Verified': valueAt(data, ['user.is_verified', 'owner.is_verified', 'author.verified', 'verified']),
        'Likes': valueAt(data, ['like_count', 'edge_media_preview_like.count', 'edge_liked_by.count', 'stats.diggCount', 'likes', 'num_likes']),
        'Comments': valueAt(data, ['comment_count', 'edge_media_preview_comment.count', 'edge_media_to_comment.count', 'stats.commentCount', 'comments', 'num_comments']),
        'Shares': valueAt(data, ['stats.shareCount', 'share_count', 'shares']),
        'Plays': valueAt(data, ['play_count', 'view_count', 'video_view_count', 'stats.playCount', 'plays']),
        'Download Status': downloadStatus(item, details, Boolean(legacy.json || legacy.image || legacy.video)),
        'JSON Paths': details.paths.json.join('; '),
        'Image Paths': details.paths.image.join('; '),
        'Video Paths': details.paths.video.join('; '),
        'Other Local Paths': details.paths.other.join('; '),
        'File Statuses': details.statuses.join('; '),
        'Download Errors': [...details.errors, ...(item.download_error ? [asText(item.download_error)] : [])].join('; '),
        'Legacy Expected JSON Path': legacy.json || '',
        'Legacy Expected Image Path': legacy.image || '',
        'Legacy Expected Video Path': legacy.video || '',
        'Source Page URL': item.source_platform_url || '',
        'Source Request URL': item.source_url || '',
        'Raw Data JSON': asText(data)
    };
}

function isComment(item) {
    return contentType(item) === 'TikTok comment';
}

// A TikTok video seen only in a hashtag list: metadata for sampling, no media.
function isCandidateOnly(item) {
    return Boolean(item.candidate_hashtag) && item.download_status === 'not_applicable' && !isComment(item);
}

// One line per unique video seen on a hashtag page: TikTok's own item
// (unchanged apart from the plugin's internal marker) and every hashtag page
// it was listed on. Filtering and sampling happen in the analysis notebook.
function hashtagCandidates(items) {
    const hashtags = new Map();
    const seen = new Map();
    for (const item of items) {
        if (!item.candidate_hashtag || isComment(item)) continue;
        if (!hashtags.has(item.item_id)) hashtags.set(item.item_id, new Set());
        hashtags.get(item.item_id).add(item.candidate_hashtag);
        const times = seen.get(item.item_id) || [Infinity, -Infinity];
        seen.set(item.item_id, [Math.min(times[0], item.timestamp_collected || Infinity), Math.max(times[1], item.timestamp_collected || -Infinity)]);
    }
    return latestById(items.filter(item => item.candidate_hashtag && !isComment(item))).map(item => {
        const {_tt_type, ...post} = item.data || {};
        const [first, last] = seen.get(item.item_id);
        return {record_type: 'tiktok_candidate', post_id: asText(item.item_id),
            matched_hashtags: [...hashtags.get(item.item_id)].sort(),
            first_collected_at: Number.isFinite(first) ? isoSeconds(first, true) : null,
            last_collected_at: Number.isFinite(last) ? isoSeconds(last, true) : null, post};
    });
}

function firstUrl(value) {
    if (typeof value === 'string') return value;
    const list = value && (value.url_list || value.urlList);
    return Array.isArray(list) && typeof list[0] === 'string' ? list[0] : null;
}

function pageVideo(url) {
    try {
        const match = new URL(url).pathname.match(/^\/@([^/]+)\/video\/(\d+)/);
        return match ? {author: decodeURIComponent(match[1]), id: match[2]} : null;
    } catch (_) { return null; }
}

// Maps a raw TikTok comment to the dataset item shape of Apify's
// clockworks/tiktok-comments-scraper, so existing analysis scripts work.
// "input"/"submittedVideoUrl" are the page the comment was seen on, the
// passive-capture counterpart of Apify's start URL.
function toApifyComment(item, videoAuthors = {}) {
    const c = item.data || {};
    const user = c.user && typeof c.user === 'object' ? c.user : {};
    const text = typeof c.text === 'string' ? c.text : '';
    const videoId = c.aweme_id != null ? asText(c.aweme_id) : '';
    const page = pageVideo(item.source_platform_url);
    const author = videoAuthors[videoId] || (page && page.id === videoId ? page.author : '');
    // Assumption (verify live): TikTok resolves /@/video/<id> when the author
    // handle is unknown, i.e. the comment was captured off the video's own page
    // and the video itself was not captured.
    const videoWebUrl = videoId ? `https://www.tiktok.com/@${author}/video/${videoId}` : null;
    const mentions = (Array.isArray(c.text_extra) ? c.text_extra : [])
        .filter(extra => extra && extra.user_id && Number.isInteger(extra.start) && Number.isInteger(extra.end))
        .map(extra => {
            const name = text.slice(extra.start, extra.end).replace(/^@/, '');
            return {id: asText(extra.user_id), name, profileUrl: `https://www.tiktok.com/@${name}`, secUid: extra.sec_uid || null};
        });
    // TikTok's web API names the sticker field cmt_sticker_struct.
    const stickerSource = c.cmt_sticker_struct || c.sticker;
    const sticker = stickerSource && typeof stickerSource === 'object' ? stickerSource : null;
    const createTime = c.create_time != null && Number.isFinite(Number(c.create_time)) ? Number(c.create_time) : null;
    return {
        cid: asText(c.cid),
        text,
        createTime,
        createTimeISO: createTime == null ? null : isoDate(createTime) || null,
        diggCount: c.digg_count ?? null,
        replyCommentTotal: c.reply_comment_total ?? null,
        uid: user.uid != null ? asText(user.uid) : null,
        uniqueId: user.unique_id ?? null,
        repliesToId: c.reply_id && asText(c.reply_id) !== '0' ? asText(c.reply_id) : null,
        avatarThumbnail: firstUrl(user.avatar_thumb),
        likedByAuthor: c.is_author_digged == null ? null : Boolean(c.is_author_digged),
        pinnedByAuthor: Boolean(c.author_pin) || Number(c.stick_position) > 0,
        mentions: mentions.map(mention => `@${mention.name}`),
        detailedMentions: mentions,
        images: (Array.isArray(c.image_list) ? c.image_list : []).filter(Boolean).map(image => ({
            url: firstUrl(image.origin_url), thumbnailUrl: firstUrl(image.crop_url || image.thumb_url),
            width: image.origin_url && image.origin_url.width || null, height: image.origin_url && image.origin_url.height || null
        })),
        sticker: sticker && {
            id: sticker.id != null ? asText(sticker.id) : null, url: firstUrl(sticker.static_url),
            animatedUrl: firstUrl(sticker.animated_url || sticker.animate_url), width: sticker.width || null, height: sticker.height || null
        },
        videoWebUrl,
        submittedVideoUrl: item.source_platform_url || null,
        input: item.source_platform_url || null,
        // The complete comment as TikTok sent it, for fields Apify's format lacks.
        raw: Object.fromEntries(Object.entries(c).filter(([key]) => key !== '_tt_type'))
    };
}

// One record per comment: revisits create new observations, and the most
// recently collected one has the freshest like and reply counts.
function commentsForExport(items) {
    const videoAuthors = {};
    for (const item of items) {
        const data = item.data || {};
        const handle = data.author && (data.author.uniqueId || data.author.unique_id);
        if (item.source_platform === 'tiktok.com' && !isComment(item) && data.id != null && handle) videoAuthors[asText(data.id)] = handle;
    }
    return latestById(items.filter(isComment)).map(item => toApifyComment(item, videoAuthors));
}

// Keeps the most recent observation of each item ID; revisits create new rows.
function latestById(items) {
    const latest = new Map();
    for (const item of items) {
        const previous = latest.get(item.item_id);
        if (!previous || (item.timestamp_collected || 0) >= (previous.timestamp_collected || 0)) latest.set(item.item_id, item);
    }
    return [...latest.values()];
}

function isoSeconds(value, milliseconds = false) {
    const iso = isoDate(value, milliseconds);
    return iso ? iso.replace(/\.\d{3}Z$/, 'Z') : null;
}

const DIGITS = /^\d+$/;

// One line of the seminar corpus's comments.jsonl, the format its
// 04_build_tables step checks. IDs must be digit strings; records that do
// not satisfy that are skipped (returns null) rather than exported broken.
function toSeminarComment(item, runId) {
    const c = item.data || {};
    const postId = c.aweme_id != null ? asText(c.aweme_id) : '';
    const commentId = c.cid != null ? asText(c.cid) : '';
    const parentId = c.reply_id != null && asText(c.reply_id) !== '0' ? asText(c.reply_id) : null;
    if (!DIGITS.test(postId) || !DIGITS.test(commentId) || (parentId !== null && !DIGITS.test(parentId))) return null;
    const created = c.create_time != null && Number.isFinite(Number(c.create_time)) ? isoSeconds(Number(c.create_time)) : null;
    return {
        record_type: 'tiktok_comment', schema_version: 1,
        post_id: postId, comment_id: commentId, parent_comment_id: parentId,
        text: typeof c.text === 'string' ? c.text : '',
        username: c.user && c.user.unique_id != null ? asText(c.user.unique_id) : null,
        created,
        likes: Number(c.digg_count) || 0,
        reply_count: Number(c.reply_comment_total) || 0,
        run_id: runId,
        retrieved_at: isoSeconds(item.timestamp_collected, true)
    };
}

function seminarComments(items, runId) {
    const records = latestById(items.filter(isComment)).map(item => toSeminarComment(item, runId));
    return {records: records.filter(Boolean), skipped: records.filter(record => !record).length};
}

function escapeCSV(value) {
    let string = asText(value);
    // Prevent spreadsheet applications from treating collected text as a formula.
    if (/^[\t\r ]*[=+\-@]/.test(string)) string = `'${string}`;
    return `"${string.replace(/"/g, '""')}"`;
}

function setMessage(message, isError = false) {
    const status = document.getElementById('status');
    status.textContent = message;
    status.classList.toggle('error', isError);
    status.hidden = !message;
}

async function getItems() {
    const background = browser.extension.getBackgroundPage();
    if (!background || !background.db || !background.db.items) {
        throw new Error('The local collection database is unavailable. Reload the extension and try again.');
    }
    return background.db.items.toArray();
}

function summarizeItems(items) {
    const counts = {stories: 0, posts: 0, reels: 0, tiktok: 0, comments: 0, candidates: 0};
    const downloads = {complete: 0, pending: 0, issues: 0, unknown: 0};
    const candidateIds = new Set();
    for (const item of items) {
        const type = contentType(item);
        // Comments and hashtag candidates have no files, so they stay out of
        // the download summary.
        if (type === 'TikTok comment') { counts.comments++; continue; }
        if (item.candidate_hashtag) candidateIds.add(item.item_id);
        if (isCandidateOnly(item)) continue;
        const key = item.source_platform === 'tiktok.com' ? 'tiktok' :
            {Story: 'stories', Post: 'posts', Reel: 'reels'}[type];
        if (key) counts[key]++;
        const state = asText(item.download_status).toLowerCase();
        if (state === 'complete') downloads.complete++;
        else if (state === 'pending') downloads.pending++;
        else if (['failed', 'partial', 'error'].includes(state)) downloads.issues++;
        else downloads.unknown++;
    }
    counts.candidates = candidateIds.size;
    return {counts, downloads, total: items.length};
}

let captureSettings = null;
let savingSettings = false;
let exporting = false;

function renderCaptureSettings(settings) {
    captureSettings = settings;
    // Only the TikTok switches count; Instagram capture is not offered here
    // (a stale saved Instagram setting has no host permission to act on).
    const active = ['tiktok', 'comments'].filter(key => settings.modules[key]).length;
    const collecting = !settings.paused && active > 0;
    document.getElementById('capture-state').textContent = settings.paused ? 'Capture paused' :
        active === 0 ? 'All modules off' : 'Capture on';
    document.getElementById('state-dot').classList.toggle('active', collecting);
    const pause = document.getElementById('pause-capture');
    pause.textContent = settings.paused ? 'Resume capture' : 'Pause all';
    pause.disabled = savingSettings || (!settings.paused && active === 0);
    document.getElementById('capture-hint').textContent = settings.paused ?
        'No new items are collected. Queued downloads still finish.' : active === 0 ?
        'Turn on Videos or Comments to start collecting.' :
        'Choose what to collect. Changes save automatically.';
    for (const [group, prefix] of [['modules', 'capture'], ['options', 'option']]) {
        for (const [key, enabled] of Object.entries(settings[group] || {})) {
            const input = document.getElementById(`${prefix}-${key}`);
            if (!input) continue;
            input.checked = enabled;
            input.disabled = savingSettings;
        }
    }
    renderLoader();
}

async function saveCaptureSettings(patch) {
    if (savingSettings || !captureSettings) return;
    savingSettings = true;
    renderCaptureSettings(captureSettings);
    try {
        const background = browser.extension.getBackgroundPage();
        captureSettings = await background.zeeschuimer.setCaptureSettings(patch);
        setMessage('');
    } catch (error) {
        setMessage(error.message || 'Could not save capture settings. Please try again.', true);
    } finally {
        savingSettings = false;
        renderCaptureSettings(captureSettings);
    }
}

async function updateStats() {
    try {
        const background = browser.extension.getBackgroundPage();
        const [items, settings] = await Promise.all([
            getItems(), background.zeeschuimer.getCaptureSettings()
        ]);
        // A polling response must not overwrite a toggle currently being saved.
        if (!savingSettings) renderCaptureSettings(settings);
        const {counts, downloads, total} = summarizeItems(items);
        // Instagram counters are no longer shown; their counts are skipped.
        for (const [key, count] of Object.entries(counts)) {
            const element = document.getElementById(`count-${key}`);
            if (element) element.textContent = new Intl.NumberFormat().format(count);
        }
        const mediaRecords = items.filter(item => !isComment(item) && !isCandidateOnly(item)).length;
        document.getElementById('export-csv').disabled = mediaRecords === 0 || exporting;
        document.getElementById('export-candidates').disabled = counts.candidates === 0 || exporting;
        document.getElementById('export-comments').disabled = counts.comments === 0 || exporting;
        document.getElementById('export-comments-jsonl').disabled = counts.comments === 0 || exporting;
        document.getElementById('clear-data').disabled = total === 0;
        document.getElementById('collection-total').textContent = `${new Intl.NumberFormat().format(total)} records`;
        document.getElementById('download-total').textContent = mediaRecords ?
            `${downloads.complete} complete · ${downloads.pending} pending` +
            (downloads.unknown ? ` · ${downloads.unknown} unverified` : '') :
            (total ? 'No media records yet.' : 'Nothing collected yet. Open a TikTok video to begin.');
        const issues = document.getElementById('download-issues');
        issues.hidden = !downloads.issues;
        issues.textContent = `${downloads.issues} record${downloads.issues === 1 ? ' needs' : 's need'} attention. Export CSV for download errors.`;
    } catch (error) {
        console.error('Could not load collection statistics', error);
        setMessage(error.message || 'Could not load collection statistics.', true);
    }
}

async function clearDatabase() {
    if (!window.confirm('Clear all collected metadata? Downloaded media files will remain on disk.')) return;
    const button = document.getElementById('clear-data');
    button.disabled = true;
    try {
        const background = browser.extension.getBackgroundPage();
        if (background.zeeschuimer && typeof background.zeeschuimer.enqueue === 'function') {
            await background.zeeschuimer.enqueue(() => background.db.items.clear());
        } else {
            await background.db.items.clear();
        }
        await refreshStats();
        setMessage('Collected metadata cleared. Downloaded files were not removed.');
    } catch (error) {
        console.error('Could not clear collection data', error);
        setMessage(error.message || 'Could not clear collection data.', true);
    } finally {
        button.disabled = false;
    }
}

function fileTimestamp() {
    return new Date().toISOString().replace(/[:\-]/g, '').replace(/\..*$/, '');
}

function saveFile(content, type, prefix, extension, timestamp = fileTimestamp()) {
    const url = URL.createObjectURL(new Blob([content], {type}));
    const link = document.createElement('a');
    link.href = url;
    link.download = `${prefix}_${timestamp}.${extension}`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function runExport(buttonId, produce) {
    if (exporting) return;
    exporting = true;
    document.getElementById(buttonId).disabled = true;
    try {
        setMessage(produce(await getItems()));
    } catch (error) {
        console.error('Could not export collection data', error);
        setMessage(error.message || 'Could not export collection data.', true);
    } finally {
        exporting = false;
        await refreshStats();
    }
}

// Comments and hashtag candidates have their own exports; in this CSV they
// would only fill mostly empty media columns.
function exportDatabaseToCSV() {
    return runExport('export-csv', allItems => {
        const items = allItems.filter(item => !isComment(item) && !isCandidateOnly(item));
        if (!items.length) throw new Error('There are no collected records to export.');
        const rows = items.map(toExportRow);
        const csv = [
            CSV_HEADERS.map(escapeCSV).join(','),
            ...rows.map(row => CSV_HEADERS.map(header => escapeCSV(row[header])).join(','))
        ].join('\r\n');
        saveFile(`\uFEFF${csv}`, 'text/csv;charset=utf-8', 'tidaltales-comments_export', 'csv');
        return `Exported ${items.length} record${items.length === 1 ? '' : 's'}.`;
    });
}

function exportComments() {
    return runExport('export-comments', items => {
        const comments = commentsForExport(items);
        if (!comments.length) throw new Error('There are no collected comments to export.');
        saveFile(JSON.stringify(comments, null, 2), 'application/json', 'tidaltales-comments_comments', 'json');
        return `Exported ${comments.length} comment${comments.length === 1 ? '' : 's'}.`;
    });
}

function exportCandidates() {
    return runExport('export-candidates', items => {
        const candidates = hashtagCandidates(items);
        if (!candidates.length) throw new Error('There are no hashtag candidates to export.');
        saveFile(candidates.map(record => JSON.stringify(record)).join('\n') + '\n', 'application/x-ndjson', 'candidates', 'jsonl');
        return `Exported ${candidates.length} candidate video${candidates.length === 1 ? '' : 's'}.`;
    });
}

function exportSeminarComments() {
    return runExport('export-comments-jsonl', items => {
        const timestamp = fileTimestamp();
        const {records, skipped} = seminarComments(items, `tidaltales-comments-${timestamp}`);
        if (!records.length) throw new Error('There are no collected comments to export.');
        saveFile(records.map(record => JSON.stringify(record)).join('\n') + '\n', 'application/x-ndjson', 'comments', 'jsonl', timestamp);
        return `Exported ${records.length} comment${records.length === 1 ? '' : 's'} for the seminar corpus` +
            (skipped ? ` (${skipped} skipped: missing or non-numeric IDs).` : '.');
    });
}

const VIDEO_PAGE = /^https:\/\/(?:www\.)?tiktok\.com\/@[^/]+\/(?:video|photo)\/\d+/;
const TAG_PAGE = /^https:\/\/(?:www\.)?tiktok\.com\/tag\/[^/?#]+/;
let loaderTab = null;
let loaderJob = 'comments';
let loaderStatus = null;

// The loader runs inside the TikTok tab, so it keeps going after the popup
// closes; the background page injects it (a no-op if present) and relays.
function loaderCommand(message) {
    return browser.extension.getBackgroundPage().zeeschuimer.loader_command(loaderTab.id, message);
}

function formatDuration(ms) {
    const seconds = Math.max(0, Math.round(ms / 1000));
    const minutes = Math.floor(seconds / 60);
    if (minutes >= 60) return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
    return minutes ? `${minutes} min ${seconds % 60} s` : `${seconds} s`;
}

// Two status lines: what was loaded (and saved), and how fast. "Saved" counts
// items the database accepted, including the video itself and embedded
// replies, so it can exceed the loaded count; far below it means a problem.
function loaderSummary(status) {
    if (!status || status.startedAt == null) return null;
    const number = value => new Intl.NumberFormat().format(Number(value) || 0);
    const loaded = (status.comments || 0) + (status.replies || 0);
    const elapsed = Math.max(0, (status.endedAt || status.now || Date.now()) - status.startedAt);
    const perMinute = elapsed > 0 ? loaded / (elapsed / 60000) : 0;
    const mode = {api: 'Direct', scroll: 'Scrolling'}[status.mode] || 'Starting';
    if (status.job === 'hashtag') {
        const videos = status.videos || 0;
        const minutes = elapsed / 60000;
        let counts = `${mode} · ${number(videos)} videos for #${status.hashtag}`;
        if (status.total) counts += ` (TikTok count ~${number(status.total)})`;
        if (status.mode === 'api') counts += ` · ${number(status.saved)} saved`;
        let rate = `${formatDuration(elapsed)} · ${number(Math.round(minutes > 0 ? videos / minutes : 0))}/min · ${number(status.requests)} requests`;
        if (status.retries) rate += ` · ${number(status.retries)} retries`;
        return {counts, rate};
    }
    // TikTok's comment count includes replies, so both count toward it.
    const fraction = status.total ? Math.min(1, loaded / status.total) : null;
    let counts = `${mode} · ${number(status.comments)} comments + ${number(status.replies)} replies`;
    if (status.total) counts += ` of ~${number(status.total)} (${Math.floor(fraction * 100)}%)`;
    if (status.mode === 'api') counts += ` · ${number(status.saved)} saved`;
    if (status.pass === 2) counts += ' · second pass';
    let rate = `${formatDuration(elapsed)} · ${number(Math.round(perMinute))}/min · ${number(status.requests)} requests`;
    if (status.retries) rate += ` · ${number(status.retries)} retries`;
    if (status.state === 'running' && status.total > loaded && perMinute > 0) {
        rate += ` · ~${formatDuration((status.total - loaded) / perMinute * 60000)} left`;
    }
    return {counts, rate, fraction};
}

// A native progress bar; hidden when the target is unknown.
function setProgress(id, fraction) {
    const bar = document.getElementById(id);
    bar.hidden = fraction == null;
    if (fraction == null) return;
    bar.value = fraction;
    bar.textContent = `${Math.floor(fraction * 100)}%`;
}

function renderLoader() {
    const button = document.getElementById('loader-toggle');
    const status = document.getElementById('loader-status');
    const running = Boolean(loaderStatus && loaderStatus.state === 'running');
    const hashtag = loaderJob === 'hashtag';
    const module = hashtag ? 'tiktok' : 'comments';
    const capturing = Boolean(captureSettings && !captureSettings.paused && captureSettings.modules[module]);
    document.getElementById('loader-title').textContent = hashtag ? 'Collect hashtag videos' : 'Load all comments';
    document.getElementById('loader-max-label').textContent = hashtag ? 'Max videos' : 'Max comments';
    document.getElementById('loader-replies-option').hidden = hashtag;
    button.textContent = running ? 'Stop loading' : hashtag ? 'Collect hashtag videos' : 'Load all comments';
    button.disabled = !loaderTab || (!running && !capturing);
    if (!loaderTab) status.textContent = 'Open a TikTok video page to load its comments, or a hashtag page (tiktok.com/tag/…) to collect its videos.';
    else if (!running && !capturing) status.textContent = `Turn on ${hashtag ? 'Videos' : 'Comments'} capture (and resume capture) first.`;
    else if (loaderStatus && loaderStatus.state !== 'idle') {
        status.textContent = [loaderStatus.message, loaderStatus.lastError].filter(Boolean).join(' ');
    } else status.textContent = hashtag ? 'Lists every video TikTok shows for this hashtag as sampling candidates (metadata only). Keep the tab open.' :
        'Loads this video\'s comments so they are captured. Keep the tab open.';
    const summary = loaderTab ? loaderSummary(loaderStatus) : null;
    for (const [id, text] of [['loader-counts', summary && summary.counts], ['loader-rate', summary && summary.rate]]) {
        const line = document.getElementById(id);
        line.textContent = text || '';
        line.hidden = !text;
    }
    setProgress('loader-progress', summary ? summary.fraction : null);
}

async function refreshLoader() {
    try {
        const [tab] = await browser.tabs.query({active: true, currentWindow: true});
        loaderTab = tab && (VIDEO_PAGE.test(tab.url || '') || TAG_PAGE.test(tab.url || '')) ? tab : null;
        loaderJob = loaderTab && TAG_PAGE.test(loaderTab.url) ? 'hashtag' : 'comments';
        loaderStatus = loaderTab ? await loaderCommand({action: 'status'}) : null;
    } catch (error) {
        console.error('Could not reach the comment loader', error);
        loaderTab = null;
        loaderStatus = null;
    }
    renderLoader();
}

async function toggleLoader() {
    if (!loaderTab) return;
    const running = loaderStatus && loaderStatus.state === 'running';
    const max = Math.max(0, Math.floor(Number(document.getElementById('loader-max').value) || 0));
    try {
        loaderStatus = await loaderCommand(running ? {action: 'stop'} : {action: 'start', options: {
            max, includeReplies: document.getElementById('loader-replies').checked
        }});
        setMessage('');
    } catch (error) {
        setMessage(`Could not control the comment loader: ${error.message || error}`, true);
    }
    renderLoader();
}

let batchStatus = null;
let batchBusy = false;

function background() {
    return browser.extension.getBackgroundPage().zeeschuimer;
}

// Two lines for the batch: progress, then pace and the latest message.
function batchSummary(status) {
    if (!status) return null;
    const number = value => new Intl.NumberFormat().format(Number(value) || 0);
    const label = {ready: 'Ready', running: 'Running', paused: 'Paused', done: 'Done'}[status.state] || status.state;
    let progress = `${label} · ${number(status.done)} / ${number(status.total)} done`;
    if (status.failed) progress += ` · ${number(status.failed)} failed`;
    if (status.current) progress += ` · now ${status.current}`;
    const parts = [];
    if (status.averageMs) {
        parts.push(`${formatDuration(status.averageMs)} per video`);
        if (status.state === 'running' && status.pending) parts.push(`~${formatDuration(status.averageMs * status.pending)} left`);
    }
    if (status.waitUntil && status.waitUntil > status.now) parts.push(`waiting ${formatDuration(status.waitUntil - status.now)}`);
    if (status.message) parts.push(status.message);
    const fraction = status.total ? (status.done + status.failed) / status.total : null;
    return {progress, detail: parts.join(' · '), fraction};
}

function renderBatch() {
    const summary = batchSummary(batchStatus);
    for (const [id, text] of [['batch-status', summary && summary.progress], ['batch-detail', summary && summary.detail]]) {
        const line = document.getElementById(id);
        line.textContent = text || '';
        line.hidden = !text;
    }
    setProgress('batch-progress', summary ? summary.fraction : null);
    const running = Boolean(batchStatus && batchStatus.state === 'running');
    const toggle = document.getElementById('batch-toggle');
    toggle.textContent = running ? 'Pause batch' : batchStatus && batchStatus.state === 'paused' ? 'Resume batch' : 'Start batch';
    toggle.disabled = batchBusy || !batchStatus || (!running && !batchStatus.pending);
    document.getElementById('batch-load').disabled = batchBusy || running;
    document.getElementById('batch-report').disabled = !batchStatus;
}

let batchShown = false;

async function refreshBatch() {
    try { batchStatus = background().batch_status(); }
    catch (error) { console.error('Could not read the batch status', error); }
    // The batch section starts collapsed; open it once if a batch exists.
    if (batchStatus && !batchShown) {
        batchShown = true;
        document.getElementById('batch-section').open = true;
    }
    renderBatch();
}

async function batchAction(action) {
    if (batchBusy) return;
    batchBusy = true;
    renderBatch();
    try {
        setMessage(await action() || '');
    } catch (error) {
        setMessage(error.message || String(error), true);
    } finally {
        batchBusy = false;
        await refreshBatch();
    }
}

function loadBatch() {
    return batchAction(async () => {
        const {queued, unknown} = await background().batch_load(document.getElementById('batch-input').value);
        return `${queued} video${queued === 1 ? '' : 's'} queued.` +
            (unknown.length ? ` ${unknown.length} line${unknown.length === 1 ? '' : 's'} skipped (not a TikTok video URL, or an ID without a known author).` : '');
    });
}

function toggleBatch() {
    return batchAction(async () => {
        if (batchStatus && batchStatus.state === 'running') await background().batch_pause();
        else await background().batch_start();
    });
}

function exportBatchReport() {
    const report = background().batch_report();
    if (!report) return;
    saveFile(JSON.stringify(report, null, 2), 'application/json', 'batch-report', 'json');
    setMessage('Saved the batch report.');
}

let statsUpdate = null;
function refreshStats() {
    if (!statsUpdate) statsUpdate = Promise.all([updateStats(), refreshLoader(), refreshBatch()]).finally(() => { statsUpdate = null; });
    return statsUpdate;
}

document.addEventListener('DOMContentLoaded', async () => {
    try {
        const manifest = browser.runtime.getManifest();
        document.getElementById('version').textContent = `Version ${manifest.version}`;
    } catch (error) {
        console.error('Could not read extension version', error);
    }
    document.getElementById('clear-data').addEventListener('click', clearDatabase);
    document.getElementById('export-csv').addEventListener('click', exportDatabaseToCSV);
    document.getElementById('export-comments').addEventListener('click', exportComments);
    document.getElementById('export-comments-jsonl').addEventListener('click', exportSeminarComments);
    document.getElementById('export-candidates').addEventListener('click', exportCandidates);
    document.getElementById('loader-toggle').addEventListener('click', toggleLoader);
    document.getElementById('batch-load').addEventListener('click', loadBatch);
    document.getElementById('batch-toggle').addEventListener('click', toggleBatch);
    document.getElementById('batch-report').addEventListener('click', exportBatchReport);
    document.getElementById('pause-capture').addEventListener('click', () => {
        if (captureSettings) saveCaptureSettings({paused: !captureSettings.paused});
    });
    for (const input of document.querySelectorAll('[data-module]')) {
        input.addEventListener('change', () => saveCaptureSettings({modules: {[input.dataset.module]: input.checked}}));
    }
    for (const input of document.querySelectorAll('[data-option]')) {
        input.addEventListener('change', () => saveCaptureSettings({options: {[input.dataset.option]: input.checked}}));
    }
    await refreshStats();
    // Frequent enough for a live rate display; each tick is one local query.
    const timer = window.setInterval(refreshStats, 2000);
    window.addEventListener('unload', () => window.clearInterval(timer), {once: true});
});
