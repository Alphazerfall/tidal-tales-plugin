/* The comment viewer: one video's collected comments as threads, with their
 * GIFs and photos, a timeline and the most active commenters. Data comes
 * from the local database via the background page; GIFs and photos load from
 * TikTok's servers, like the thumbnails, and their links expire. All text
 * from TikTok is rendered as text.
 */
const $ = id => document.getElementById(id);
const full = value => new Intl.NumberFormat().format(Number(value) || 0);
const compact = value => new Intl.NumberFormat(undefined, {notation: 'compact'}).format(value);
const isoMinute = seconds => new Date(seconds * 1000).toISOString().slice(0, 16).replace('T', ' ');
// UTC, as in the exports.
const day = seconds => seconds == null ? '' : `${isoMinute(seconds)} UTC`;
const PAGE = 100;   // threads drawn at a time; a video can have 60,000 comments

let threads = [];
let avatars = {};          // TikTok user id → stored avatar Blob
const avatarUrls = new Map();
let shown = PAGE;
let timeline = {unit: null, buckets: []};
let timeRange = null;   // the timeline bucket the list is limited to: {from, to, label}

const SORTS = {
    likes: (a, b) => b.pinned - a.pinned || b.likes - a.likes,
    replies: (a, b) => b.replies.length - a.replies.length || b.likes - a.likes,
    newest: (a, b) => (b.time || 0) - (a.time || 0),
    oldest: (a, b) => (a.time || 0) - (b.time || 0)
};

function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
}

// A TikTok profile link, or plain text for a missing name.
function profileLink(user, className = '') {
    if (!user) return element('strong', className, '@?');
    const link = element('a', className, `@${user}`);
    link.href = `https://www.tiktok.com/@${encodeURIComponent(user)}`;
    link.target = '_blank';
    link.rel = 'noopener';
    return link;
}

// The stored avatar, else TikTok's link while it lasts, else the initial.
function avatar(comment) {
    const blob = comment.uid && avatars[comment.uid];
    if (blob && !avatarUrls.has(comment.uid)) avatarUrls.set(comment.uid, URL.createObjectURL(blob));
    const url = blob ? avatarUrls.get(comment.uid) : comment.avatar;
    const initial = element('span', 'avatar', (comment.user || '?').slice(0, 1).toUpperCase());
    initial.setAttribute('aria-hidden', 'true');
    if (!url) return initial;
    const image = element('img', 'avatar');
    image.alt = '';
    image.loading = 'lazy';
    image.src = url;
    image.addEventListener('error', () => image.replaceWith(initial));
    return image;
}

function media(url, alt) {
    const image = element('img', 'media-image');
    image.loading = 'lazy';
    image.alt = alt;
    image.src = url;
    image.addEventListener('error', () => image.replaceWith(element('span', 'muted', `[${alt} could not be loaded; TikTok's links expire after a while]`)));
    return image;
}

// nested: drawn inside its thread; otherwise a reply found by a filter is
// marked as one.
function commentElement(comment, nested = false) {
    const node = element('article', nested ? 'comment reply' : 'comment');
    node.append(avatar(comment));
    const body = element('div', 'comment-body');
    const flags = [comment.pinned && 'Pinned', comment.likedByAuthor && 'Liked by creator',
        !nested && comment.parent && 'Reply'].filter(Boolean);
    const by = element('p', 'by');
    by.append(profileLink(comment.user, 'name'),
        ` · ${day(comment.time)} · ♥ ${full(comment.likes)}${flags.length ? ` · ${flags.join(' · ')}` : ''}`);
    node.append(body);
    body.append(by);
    if (comment.text) body.append(element('p', 'text', comment.text));
    if (comment.gif) body.append(media(comment.gif, 'GIF'));
    for (const url of comment.images) body.append(media(url, 'Photo'));
    if (!nested && (comment.replies.length || comment.replyTotal)) {
        const details = element('details');
        details.append(element('summary', '', `${full(comment.replies.length)} ${comment.replies.length === 1 ? 'reply' : 'replies'} collected` +
            (comment.replyTotal > comment.replies.length ? ` of ${full(comment.replyTotal)}` : '')));
        // Replies are drawn when opened: a thread can have thousands.
        details.addEventListener('toggle', () => {
            if (details.open && details.childElementCount === 1) {
                details.append(...comment.replies.map(reply => commentElement(reply, true)));
            }
        });
        body.append(details);
    }
    return node;
}

const allComments = () => threads.flatMap(thread => [thread, ...thread.replies]);

// Filters list matching comments and replies on their own. "@name" matches
// that commenter exactly, and comments that mention them.
function visible() {
    const query = $('filter').value.trim().toLowerCase();
    const mediaOnly = $('media-only').checked;
    const matches = comment => (!mediaOnly || comment.gif || comment.images.length) &&
        (!timeRange || (comment.time >= timeRange.from && comment.time < timeRange.to)) &&
        (!query || comment.text.toLowerCase().includes(query) ||
            (query.startsWith('@') ? `@${comment.user}`.toLowerCase() === query : `${comment.user}`.toLowerCase().includes(query)));
    const list = query || mediaOnly || timeRange ? allComments().filter(matches) : threads;
    return [...list].sort(SORTS[$('sort').value]);
}

function render() {
    const list = visible();
    const filtering = Boolean($('filter').value.trim() || $('media-only').checked || timeRange);
    $('list').replaceChildren(...list.slice(0, shown).map(comment => commentElement(comment)));
    $('shown').textContent = filtering ? `${full(list.length)} matching comments` : `${full(list.length)} threads`;
    $('more').hidden = list.length <= shown;
    $('message').hidden = list.length > 0;
    $('message').textContent = threads.length ? 'No comments match.' : 'No comments collected for this video yet.';
    $('time-filter').hidden = !timeRange;
    if (timeRange) $('time-filter').firstElementChild.textContent = `Only comments from ${timeRange.label}.`;
    for (const bar of document.querySelectorAll('#timeline .bar')) {
        bar.classList.toggle('dim', Boolean(timeRange) && Number(bar.dataset.start) !== timeRange.from);
    }
}

// "11,863 comments": the number in bold, the label after it.
function figure(value, label) {
    const node = element('span', 'figure');
    node.append(element('strong', '', value), ` ${label}`);
    return node;
}

function renderVideo(video, stats, id, run) {
    $('video-link').href = video ? video.url : `https://www.tiktok.com/@_/video/${id}`;
    if (video && video.cover) $('player').poster = video.cover;
    loadVideo(id);
    $('run-note').textContent = run && run.message ? `Last collection run: ${run.message}` : '';
    $('run-note').hidden = !$('run-note').textContent;
    if (video) $('video-who').replaceChildren(profileLink(video.author), video.postedAt ? ` · ${video.postedAt.slice(0, 10)}` : '');
    else $('video-who').textContent = `Video ${id} (not captured itself)`;
    $('video-desc').textContent = video ? video.desc : '';
    document.title = `Comments · @${video && video.author || id}`;
    $('stats').replaceChildren(
        figure(full(stats.comments), `comments collected${video && video.comments ? ` of ~${full(video.comments)}` : ''}`),
        figure(full(stats.replies), 'of them replies'), figure(full(stats.commenters), 'commenters'),
        figure(full(stats.gifs), 'GIFs'), figure(full(stats.photos), 'with photos'));
}

// The video file comes from TikTok through the background page (see
// video_file in zs-background.js); it plays as a local blob.
async function loadVideo(id) {
    try {
        const blob = await browser.extension.getBackgroundPage().zeeschuimer.video_file(id);
        $('player').src = URL.createObjectURL(blob);
        $('player-note').hidden = true;
    } catch (error) {
        $('player-note').textContent = `The video could not be loaded: ${error && error.message || error} Open it on TikTok instead.`;
    }
}

// ---- Timeline: one column per bucket, one series, so no legend. ----

const SVG = 'http://www.w3.org/2000/svg';
function svg(tag, attributes, text) {
    const node = document.createElementNS(SVG, tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    if (text != null) node.textContent = text;
    return node;
}

const UNIT = {3600: 'hour', 86400: 'day', 604800: '7 days'};
function bucketLabel(start, unit, short = false) {
    const iso = isoMinute(start);
    if (unit === 3600) return short ? `${iso.slice(5, 10)} ${iso.slice(11, 13)}h` : `${iso.slice(0, 13)}:00–${isoMinute(start + 3600).slice(11)} UTC`;
    if (unit === 86400) return short ? iso.slice(5, 10) : `${iso.slice(0, 10)} (UTC)`;
    return short ? iso.slice(5, 10) : `${iso.slice(0, 10)} to ${isoMinute(start + unit - 1).slice(0, 10)}`;
}

// A round axis top with four integer steps (9,703 → 10,000, not 20,000).
function niceMax(value) {
    const step = Math.max(1, 10 ** Math.floor(Math.log10(value / 4)));
    return [1, 2, 2.5, 5, 10].filter(m => Number.isInteger(m * step)).map(m => m * step * 4).find(top => top >= value);
}

function showTooltip(target, value, label) {
    const tip = $('tooltip');
    tip.replaceChildren(element('strong', '', value), element('span', '', label));
    tip.hidden = false;
    const rect = target.getBoundingClientRect();
    tip.style.left = `${Math.min(window.innerWidth - tip.offsetWidth - 8, Math.max(8, rect.left + rect.width / 2 - tip.offsetWidth / 2)) + window.scrollX}px`;
    // Clear of the peak's value label above the column.
    tip.style.top = `${rect.top + window.scrollY - tip.offsetHeight - 24}px`;
}
const hideTooltip = () => { $('tooltip').hidden = true; };

function selectBucket(bucket) {
    const from = bucket.start;
    timeRange = timeRange && timeRange.from === from ? null
        : {from, to: from + timeline.unit, label: bucketLabel(from, timeline.unit)};
    shown = PAGE;
    render();
}

function renderTimeline() {
    const {unit, buckets} = timeline;
    const box = $('timeline');
    if (!buckets.length) { box.replaceChildren(element('p', 'muted', 'No comment times collected.')); render(); return; }
    const width = Math.max(320, box.clientWidth), height = 200, left = 44, right = 8, top = 20, bottom = 26;
    const plotWidth = width - left - right, plotHeight = height - top - bottom, base = top + plotHeight;
    const peak = buckets.reduce((best, bucket) => bucket.count > best.count ? bucket : best);
    const max = niceMax(Math.max(1, peak.count));
    const slot = plotWidth / buckets.length;
    const barWidth = Math.max(1, Math.min(24, slot - 2));   // 2px surface gap between columns
    const root = svg('svg', {width, height, viewBox: `0 0 ${width} ${height}`, tabindex: 0, role: 'img',
        'aria-label': `Comments per ${UNIT[unit]}, peak ${full(peak.count)} at ${bucketLabel(peak.start, unit)}. Arrow keys step through, Enter filters the list.`});
    for (let step = 0; step <= 4; step++) {
        const value = max * step / 4, y = base - plotHeight * step / 4;
        root.append(svg('line', {x1: left, x2: width - right, y1: y, y2: y, class: 'grid'}),
            svg('text', {x: left - 6, y: y + 4, 'text-anchor': 'end', class: 'tick'}, value >= 10000 ? compact(value) : full(value)));
    }
    const bars = buckets.map((bucket, index) => {
        if (!bucket.count) return null;
        const h = Math.max(1, plotHeight * bucket.count / max), x = left + slot * index + (slot - barWidth) / 2, y = base - h;
        const r = Math.min(4, barWidth / 2, h);   // rounded data end, square at the baseline
        const bar = svg('path', {class: 'bar', 'data-start': bucket.start,
            d: `M${x},${base}V${y + r}Q${x},${y} ${x + r},${y}H${x + barWidth - r}Q${x + barWidth},${y} ${x + barWidth},${y + r}V${base}Z`});
        root.append(bar);
        return bar;
    });
    // About one date label per 80px; the peak gets the one direct value label.
    const every = Math.ceil(buckets.length / Math.max(1, Math.floor(plotWidth / 80)));
    buckets.forEach((bucket, index) => {
        if (index % every === 0) root.append(svg('text', {x: left + slot * (index + .5), y: height - 8, 'text-anchor': 'middle', class: 'tick'}, bucketLabel(bucket.start, unit, true)));
    });
    const peakIndex = buckets.indexOf(peak);
    root.append(svg('text', {x: left + slot * (peakIndex + .5), y: base - plotHeight * peak.count / max - 6, 'text-anchor': 'middle', class: 'peak'}, full(peak.count)));

    // The whole column is the hit target, not just the painted bar.
    let active = -1;
    const activate = index => {
        active = Math.max(0, Math.min(buckets.length - 1, index));
        bars.forEach((bar, i) => bar && bar.classList.toggle('hover', i === active));
        const bucket = buckets[active];
        const anchor = bars[active] || root;
        showTooltip(anchor, `${full(bucket.count)} comments`, bucketLabel(bucket.start, unit));
    };
    const indexAt = event => Math.floor((event.clientX - root.getBoundingClientRect().left - left) / slot);
    root.addEventListener('pointermove', event => {
        const index = indexAt(event);
        if (index < 0 || index >= buckets.length) { hideTooltip(); return; }
        if (index !== active) activate(index);
    });
    root.addEventListener('pointerleave', () => { hideTooltip(); bars.forEach(bar => bar && bar.classList.remove('hover')); active = -1; });
    root.addEventListener('click', event => {
        const index = indexAt(event);
        if (index >= 0 && index < buckets.length && buckets[index].count) selectBucket(buckets[index]);
    });
    root.addEventListener('keydown', event => {
        if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
            event.preventDefault();
            activate(active < 0 ? peakIndex : active + (event.key === 'ArrowRight' ? 1 : -1));
        } else if (event.key === 'Enter' && active >= 0 && buckets[active].count) selectBucket(buckets[active]);
    });
    root.addEventListener('blur', hideTooltip);
    box.replaceChildren(root);
    render();
}

function renderTimelineTable() {
    const {unit, buckets} = timeline;
    const head = element('tr');
    head.append(element('th', '', UNIT[unit] === 'hour' ? 'Hour (UTC)' : UNIT[unit] === 'day' ? 'Day (UTC)' : '7 days (UTC)'), element('th', 'num', 'Comments'));
    $('timeline-table').replaceChildren(head, ...buckets.map(bucket => {
        const row = element('tr');
        row.append(element('td', '', bucketLabel(bucket.start, unit)), element('td', 'num', full(bucket.count)));
        return row;
    }));
}

// ---- Most active commenters: one bar per name, count at the tip. ----

function renderTop() {
    const top = topCommenters(allComments());
    const max = top.length ? top[0].count : 1;
    $('top').replaceChildren(...top.map(({user, count}) => {
        const item = element('li');
        const name = element('button', 'name', `@${user}`);
        name.title = `Show the comments of @${user}`;
        name.addEventListener('click', () => {
            $('filter').value = `@${user}`;
            shown = PAGE;
            render();
            $('filter').scrollIntoView({behavior: 'smooth', block: 'start'});
        });
        const track = element('span', 'track');
        const fill = element('span', 'fill');
        fill.style.width = `${Math.max(1, 100 * count / max)}%`;
        track.append(fill);
        item.append(name, track, element('span', 'count', full(count)));
        return item;
    }));
    if (!top.length) $('top').replaceChildren(element('li', 'muted', 'No commenter names collected.'));
}

document.addEventListener('DOMContentLoaded', async () => {
    const id = new URLSearchParams(location.search).get('video') || '';
    if (!/^\d+$/.test(id)) { $('message').textContent = 'No video given. Open comments from a card on the dashboard.'; return; }
    let data;
    try {
        data = await browser.extension.getBackgroundPage().zeeschuimer.video_comments(id);
    } catch (error) {
        $('message').textContent = `Could not load the comments: ${error && error.message || error}`;
        return;
    }
    threads = data.threads;
    avatars = data.avatars || {};
    renderVideo(data.video, data.stats, id, data.run);
    timeline = commentTimeline(allComments().map(comment => comment.time));
    $('charts').hidden = !threads.length;
    if (data.stats.first != null) {
        $('timeline-sub').textContent = `Per ${UNIT[timeline.unit]}, ${day(data.stats.first).slice(0, 10)} to ${day(data.stats.last).slice(0, 10)} (UTC). Click a column to read its comments.`;
    }
    renderTop();
    const reset = () => { shown = PAGE; render(); };
    $('filter').addEventListener('input', reset);
    $('sort').addEventListener('change', reset);
    $('media-only').addEventListener('change', reset);
    $('time-chip').addEventListener('click', () => { timeRange = null; reset(); });
    $('more').addEventListener('click', () => { shown += PAGE; render(); });
    document.querySelector('.table-view').addEventListener('toggle', renderTimelineTable, {once: true});
    let frame = 0;
    window.addEventListener('resize', () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(renderTimeline); });
    renderTimeline();   // also draws the list
});
