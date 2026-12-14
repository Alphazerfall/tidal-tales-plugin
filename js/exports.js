/* Turns stored rows into export records (CSV rows, Apify-style comments,
 * the seminar's comments.jsonl and hashtag candidates) and into what the
 * popup and dashboard show. Pure functions, shared by the popup, the
 * dashboard and the background (batch autosaves, dashboard queries).
 */
const CSV_HEADERS = [
    'Database ID', 'Platform', 'Content Type', 'Item ID', 'Collected At', 'Posted At',
    'Username', 'User ID', 'Caption', 'Permalink', 'Media Type', 'Duration (s)',
    'Is Verified', 'Likes', 'Comments', 'Shares', 'Plays',
    'Download Status', 'JSON Paths', 'Image Paths', 'Video Paths', 'Other Local Paths',
    'File Statuses', 'Download Errors', 'Source Page URL',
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

function permalink(item) {
    const data = item.data || {};
    const username = valueAt(data, ['author.uniqueId', 'author.unique_id']);
    const id = valueAt(data, ['id'], item.item_id);
    return username && id ? `https://www.tiktok.com/@${username}/video/${id}` : '';
}

// Records from Instagram capture in versions before 2.7 stay exportable
// as "Unknown" rows with their raw data.
function contentType(item) {
    const data = item.data || {};
    if (asText(data._tt_type).toLowerCase() === 'comment') return 'TikTok comment';
    if (item.source_platform !== 'tiktok.com') return 'Unknown';
    return data.imagePost ? 'TikTok photo post' : 'TikTok video';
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

function downloadStatus(item, details) {
    if (item.download_status != null && item.download_status !== '') return asText(item.download_status);
    if (details.errors.length) return 'failed';
    if (details.files.length) {
        const statuses = details.files.map(file => asText(file.status).toLowerCase());
        if (statuses.some(status => ['failed', 'error'].includes(status))) return 'failed';
        if (statuses.some(status => ['pending', 'started'].includes(status))) return 'pending';
        return statuses.every(status => ['complete', 'completed', 'downloaded', 'exists', 'existing', 'skipped'].includes(status))
            ? 'complete' : 'recorded';
    }
    return 'not recorded';
}

function toExportRow(item) {
    const data = item.data || {};
    const type = contentType(item);
    const details = fileDetails(item);
    return {
        'Database ID': item.id,
        'Platform': item.source_platform === 'tiktok.com' ? 'TikTok' : item.source_platform || 'Unknown',
        'Content Type': type,
        'Item ID': valueAt(data, ['id'], item.item_id),
        'Collected At': isoDate(item.timestamp_collected, true),
        'Posted At': isoDate(valueAt(data, ['createTime', 'create_time'])),
        'Username': valueAt(data, ['author.uniqueId', 'author.unique_id', 'author']),
        'User ID': valueAt(data, ['author.id', 'authorId']),
        'Caption': asText(valueAt(data, ['desc'])),
        'Permalink': permalink(item),
        'Media Type': asText(valueAt(data, ['video.format'])),
        'Duration (s)': valueAt(data, ['video.duration']),
        'Is Verified': valueAt(data, ['author.verified']),
        // TikTok sends counters in stats and, as strings, in statsV2.
        'Likes': valueAt(data, ['stats.diggCount', 'statsV2.diggCount']),
        'Comments': valueAt(data, ['stats.commentCount', 'statsV2.commentCount']),
        'Shares': valueAt(data, ['stats.shareCount', 'statsV2.shareCount']),
        'Plays': valueAt(data, ['stats.playCount', 'statsV2.playCount']),
        'Download Status': downloadStatus(item, details),
        'JSON Paths': details.paths.json.join('; '),
        'Image Paths': details.paths.image.join('; '),
        'Video Paths': details.paths.video.join('; '),
        'Other Local Paths': details.paths.other.join('; '),
        'File Statuses': details.statuses.join('; '),
        'Download Errors': [...details.errors, ...(item.download_error ? [asText(item.download_error)] : [])].join('; '),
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
    // Each sticker URL field holds high/mid/low_resolution_url entries, each
    // with url_list, width and height (GIFs have sticker_type 14).
    const resolution = value => value && (value.high_resolution_url || value.mid_resolution_url || value.low_resolution_url) || value;
    const stickerStatic = sticker && resolution(sticker.static_url);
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
            id: sticker.id != null ? asText(sticker.id) : null, url: firstUrl(stickerStatic),
            animatedUrl: firstUrl(resolution(sticker.animated_url || sticker.animate_url)),
            width: sticker.width || stickerStatic && stickerStatic.width || null,
            height: sticker.height || stickerStatic && stickerStatic.height || null
        },
        videoWebUrl,
        submittedVideoUrl: item.source_platform_url || null,
        input: item.source_platform_url || null,
        // The complete comment as TikTok sent it, for fields Apify's format lacks.
        raw: Object.fromEntries(Object.entries(c).filter(([key]) => key !== '_tt_type'))
    };
}

// One record per comment. Since 2.14 a comment has one row; databases from
// earlier versions may still hold several, and the most recently collected
// one has the freshest like and reply counts.
function commentsForExport(items) {
    const videoAuthors = {};
    for (const item of items) {
        const data = item.data || {};
        const handle = data.author && (data.author.uniqueId || data.author.unique_id);
        if (item.source_platform === 'tiktok.com' && !isComment(item) && data.id != null && handle) videoAuthors[asText(data.id)] = handle;
    }
    return latestById(items.filter(isComment)).map(item => toApifyComment(item, videoAuthors));
}

// Keeps the most recent observation of each item ID; a revisited video has a
// row per visit.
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

// One JSON record per line (JSON Lines).
function jsonl(records) {
    return records.map(record => JSON.stringify(record) + '\n').join('');
}

function seminarComments(items, runId) {
    const records = latestById(items.filter(isComment)).map(item => toSeminarComment(item, runId));
    return {records: records.filter(Boolean), skipped: records.filter(record => !record).length};
}

// What the dashboard shows of a stored video. TikTok's data is untrusted:
// only an https cover URL is used, and text is rendered as text.
function videoCard(item, url) {
    const data = item.data || {};
    const stat = key => {
        const value = Number(valueAt(data, [`statsV2.${key}`, `stats.${key}`], NaN));
        return Number.isFinite(value) ? value : null;
    };
    const cover = String(valueAt(data, ['video.cover', 'video.originCover', 'imagePost.cover.imageURL.urlList.0']));
    return {id: asText(item.item_id), author: asText(valueAt(data, ['author.uniqueId', 'author.unique_id'])),
        desc: asText(data.desc), postedAt: isoDate(valueAt(data, ['createTime', 'create_time'])),
        comments: stat('commentCount'), plays: stat('playCount'), cover: /^https:\/\//.test(cover) ? cover : '',
        url: url || permalink(item) || `https://www.tiktok.com/@_/video/${item.item_id}`};
}

// A photo URL Firefox can show: TikTok lists each comment photo as HEIC
// (".image", which Firefox cannot decode) and, last, as JPEG.
function displayUrl(value) {
    const list = value && Array.isArray(value.url_list) ? value.url_list.filter(url => typeof url === 'string') : [];
    return list.find(url => /\.(jpe?g|png|webp|gif)$/i.test(url.split('?')[0])) || firstUrl(value);
}

// A video's comments for the comment viewer: threads (top-level comments
// with their replies, oldest reply first) and totals. Only https media URLs
// are kept; a reply whose parent was not collected is listed as a thread.
function commentThreads(items) {
    const https = url => typeof url === 'string' && /^https:\/\//.test(url) ? url : null;
    const comments = latestById(items.filter(isComment)).map(item => {
        const c = toApifyComment(item);
        return {id: c.cid, text: c.text, time: c.createTime, likes: Number(c.diggCount) || 0,
            replyTotal: Number(c.replyCommentTotal) || 0, user: c.uniqueId, parent: c.repliesToId,
            uid: c.uid, avatar: https(displayUrl(c.raw.user && c.raw.user.avatar_thumb)),
            likedByAuthor: Boolean(c.likedByAuthor), pinned: c.pinnedByAuthor,
            gif: c.sticker && https(c.sticker.animatedUrl || c.sticker.url),
            images: (Array.isArray(c.raw.image_list) ? c.raw.image_list : []).map(image => https(displayUrl(image && (image.crop_url || image.origin_url)))).filter(Boolean),
            replies: []};
    });
    const byId = new Map(comments.map(comment => [comment.id, comment]));
    const threads = [];
    for (const comment of comments) {
        const parent = comment.parent && byId.get(comment.parent);
        if (parent) parent.replies.push(comment); else threads.push(comment);
    }
    for (const thread of threads) thread.replies.sort((a, b) => (a.time || 0) - (b.time || 0));
    const times = comments.map(comment => comment.time).filter(time => time != null);
    return {threads, stats: {
        comments: comments.length, replies: comments.length - threads.length,
        commenters: new Set(comments.map(comment => comment.user).filter(Boolean)).size,
        gifs: comments.filter(comment => comment.gif).length, photos: comments.filter(comment => comment.images.length).length,
        // reduce, not Math.min(...times): a spread of 60,000 arguments can overflow.
        first: times.length ? times.reduce((a, b) => Math.min(a, b)) : null, last: times.length ? times.reduce((a, b) => Math.max(a, b)) : null}};
}

// The comment viewer's timeline: comments per UTC hour (spans up to three
// days), day (up to 120 days) or 7-day block, with empty buckets kept so
// quiet stretches show as gaps.
function commentTimeline(times) {
    const valid = times.filter(Number.isFinite);
    if (!valid.length) return {unit: null, buckets: []};
    const first = valid.reduce((a, b) => Math.min(a, b)), last = valid.reduce((a, b) => Math.max(a, b));
    const span = last - first;
    const unit = span <= 3 * 86400 ? 3600 : span <= 120 * 86400 ? 86400 : 7 * 86400;
    const start = Math.floor(first / unit) * unit;
    const counts = new Array(Math.floor((last - start) / unit) + 1).fill(0);
    for (const time of valid) counts[Math.floor((time - start) / unit)]++;
    return {unit, buckets: counts.map((count, index) => ({start: start + index * unit, count}))};
}

// The most active commenters, by comments and replies written.
function topCommenters(comments, limit = 10) {
    const counts = new Map();
    for (const {user} of comments) if (user) counts.set(user, (counts.get(user) || 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit).map(([user, count]) => ({user, count}));
}

function formatDuration(ms) {
    const seconds = Math.max(0, Math.round(ms / 1000));
    const minutes = Math.floor(seconds / 60);
    if (minutes >= 60) return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
    return minutes ? `${minutes} min ${seconds % 60} s` : `${seconds} s`;
}

// Two lines for the batch: progress, then pace and the latest message.
function batchSummary(status) {
    if (!status) return null;
    const number = value => new Intl.NumberFormat().format(Number(value) || 0);
    const label = {ready: 'Ready', running: 'Running', paused: 'Paused', done: 'Done'}[status.state] || status.state;
    let progress = `${label}${status.name ? ` · ${status.name}` : ''} · ${number(status.done)} / ${number(status.total)} done`;
    if (status.failed) progress += ` · ${number(status.failed)} failed`;
    if (status.skipped) progress += ` · ${number(status.skipped)} skipped (private or deleted)`;
    const parts = [];
    if (status.averageMs) {
        // Videos loading side by side: per video means one finished every N.
        const each = status.averageMs / (status.parallel || 1);
        parts.push(`${formatDuration(each)} per video`);
        // Preferably from TikTok's comment counts of the videos left (batch_status).
        const left = status.commentPass && status.commentPass.etaMs != null ? status.commentPass.etaMs : each * status.pending;
        if (status.state === 'running' && status.pending) parts.push(`~${formatDuration(left)} left`);
    }
    if (status.waitUntil && status.waitUntil > status.now) parts.push(`waiting ${formatDuration(status.waitUntil - status.now)}`);
    if (status.message) parts.push(status.message);
    const fraction = status.total ? (status.done + status.failed + (status.skipped || 0)) / status.total : null;
    return {progress, detail: parts.join(' · '), fraction};
}
