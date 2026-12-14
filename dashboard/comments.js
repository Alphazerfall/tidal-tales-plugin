/* The comment viewer: one video's collected comments as threads, with their
 * GIFs and photos. Data comes from the local database via the background
 * page; GIFs and photos load from TikTok's servers, like the thumbnails, and
 * their links expire. All text is rendered as text.
 */
const $ = id => document.getElementById(id);
const full = value => new Intl.NumberFormat().format(Number(value) || 0);
// UTC, as in the exports.
const day = seconds => seconds == null ? '' : `${new Date(seconds * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const PAGE = 100;   // threads drawn at a time; a video can have 60,000 comments

let threads = [];
let shown = PAGE;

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

function media(url, alt) {
    const image = element('img', 'media-image');
    image.loading = 'lazy';
    image.alt = alt;
    image.src = url;
    image.addEventListener('error', () => image.replaceWith(element('span', 'muted', `[${alt}, link expired]`)));
    return image;
}

// nested: drawn inside its thread; otherwise a reply found by a search is
// marked as one.
function commentElement(comment, nested = false) {
    const node = element('article', nested ? 'comment reply' : 'comment');
    const flags = [comment.pinned && 'Pinned', comment.likedByAuthor && 'Liked by creator',
        !nested && comment.parent && 'Reply'].filter(Boolean);
    const by = element('p', 'by');
    by.append(element('strong', '', `@${comment.user || '?'}`),
        ` · ${day(comment.time)} · ♥ ${full(comment.likes)}${flags.length ? ` · ${flags.join(' · ')}` : ''}`);
    node.append(by);
    if (comment.text) node.append(element('p', 'text', comment.text));
    if (comment.gif) node.append(media(comment.gif, 'GIF'));
    for (const url of comment.images) node.append(media(url, 'Photo'));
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
        node.append(details);
    }
    return node;
}

// Searching lists matching comments and replies on their own.
function visible() {
    const query = $('filter').value.trim().toLowerCase();
    const mediaOnly = $('media-only').checked;
    const matches = comment => (!mediaOnly || comment.gif || comment.images.length) &&
        (!query || comment.text.toLowerCase().includes(query) || `@${comment.user}`.toLowerCase().includes(query));
    const list = query || mediaOnly ? threads.flatMap(thread => [thread, ...thread.replies]).filter(matches) : threads;
    return [...list].sort(SORTS[$('sort').value]);
}

function render() {
    const list = visible();
    const searching = Boolean($('filter').value.trim() || $('media-only').checked);
    $('list').replaceChildren(...list.slice(0, shown).map(comment => commentElement(comment)));
    $('shown').textContent = searching ? `${full(list.length)} matching comments` : `${full(list.length)} threads`;
    $('more').hidden = list.length <= shown;
    $('message').hidden = list.length > 0;
    $('message').textContent = threads.length ? 'No comments match.' : 'No comments collected for this video yet.';
}

function renderVideo(video, stats, id) {
    $('video-link').href = video ? video.url : `https://www.tiktok.com/@_/video/${id}`;
    if (video && video.cover) $('video-cover').src = video.cover;
    $('video-cover').addEventListener('error', () => $('video-cover').removeAttribute('src'));
    $('video-who').textContent = video ? `@${video.author || '?'}${video.postedAt ? ` · ${video.postedAt.slice(0, 10)}` : ''}` : `Video ${id} (not captured itself)`;
    $('video-desc').textContent = video ? video.desc : '';
    document.title = `Comments · @${video && video.author || id}`;
    $('stats').textContent = [`${full(stats.comments)} comments collected` + (video && video.comments ? ` of ~${full(video.comments)}` : ''),
        `${full(stats.replies)} of them replies`, `${full(stats.commenters)} commenters`, `${full(stats.gifs)} GIFs`, `${full(stats.photos)} with photos`,
        stats.first != null && `${day(stats.first).slice(0, 10)} to ${day(stats.last).slice(0, 10)}`].filter(Boolean).join(' · ');
}

document.addEventListener('DOMContentLoaded', async () => {
    const id = new URLSearchParams(location.search).get('video') || '';
    if (!/^\d+$/.test(id)) { $('message').textContent = 'No video given. Open comments from a card on the dashboard.'; return; }
    try {
        const data = await browser.extension.getBackgroundPage().zeeschuimer.video_comments(id);
        threads = data.threads;
        renderVideo(data.video, data.stats, id);
    } catch (error) {
        $('message').textContent = `Could not load the comments: ${error && error.message || error}`;
        return;
    }
    const reset = () => { shown = PAGE; render(); };
    $('filter').addEventListener('input', reset);
    $('sort').addEventListener('change', reset);
    $('media-only').addEventListener('change', reset);
    $('more').addEventListener('click', () => { shown += PAGE; render(); });
    render();
});
