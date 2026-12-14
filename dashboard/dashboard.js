/* The dashboard: the collection on one page. Find a hashtag's videos (as
 * cards with thumbnails), pick some, collect their comments as a run, and
 * watch each video's comments and download arrive. Everything comes from the
 * background page (zs-background.js, batch.js); nothing leaves the browser.
 */
const $ = id => document.getElementById(id);
const bg = () => browser.extension.getBackgroundPage().zeeschuimer;
const full = value => new Intl.NumberFormat().format(Number(value) || 0);
const compact = value => value == null ? '–' : new Intl.NumberFormat(undefined, {notation: 'compact'}).format(value);
const plural = (count, one, many = `${one}s`) => `${full(count)} ${count === 1 ? one : many}`;

let view = null;            // 'tag:<name>', 'run' or 'all'
let cards = [];             // videoCard() objects of the view
let loadedFor = '';         // what the cards were loaded for; reload when it changes
let searchStatus = null;
let batchStatus = null;
let busy = false;
const elements = new Map(); // video id → card element, reused so thumbnails stay put
const selected = new Set();

function setMessage(text, isError = false) {
    const box = $('message');
    box.textContent = text || '';
    box.classList.toggle('error', isError);
    box.hidden = !text;
}

// Runs a button's action once at a time and shows its error.
async function act(action) {
    if (busy) return;
    busy = true;
    try { setMessage(await action() || ''); }
    catch (error) { setMessage(error && error.message || String(error), true); }
    finally { busy = false; await refresh(); }
}

function viewQuery() {
    return view === 'run' ? {run: true} : view && view.startsWith('tag:') ? {tag: view.slice(4)} : {};
}

function renderViews(hashtags) {
    // A search's hashtag is listed before its first video arrives.
    if (searchStatus && !hashtags.some(({tag}) => tag === searchStatus.tag)) hashtags = [...hashtags, {tag: searchStatus.tag, videos: 0}];
    const options = [...hashtags.map(({tag, videos}) => [`tag:${tag}`, `#${tag} (${full(videos)})`])];
    if (batchStatus) options.push(['run', `Run: ${batchStatus.name}`]);
    options.push(['all', 'All stored videos']);
    // A new search shows its hashtag; otherwise the run, then the first hashtag.
    if (!view || !options.some(([value]) => value === view)) {
        view = batchStatus && ['running', 'paused'].includes(batchStatus.state) ? 'run' : options[0][0];
    }
    const select = $('view');
    const signature = JSON.stringify(options);
    if (select.dataset.signature !== signature) {
        select.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
        select.dataset.signature = signature;
    }
    select.value = view;
}

function renderSearch() {
    const running = Boolean(searchStatus && searchStatus.state === 'running');
    $('search-toggle').textContent = running ? 'Stop' : 'Find videos';
    // Also after it ends: a captcha in the background tab stops the search
    // without the user seeing it.
    $('search-show').hidden = !searchStatus;
    if (!searchStatus) return;
    // The videos found are the hashtag's count in "Show"; the loader counts
    // cards drawn on the page, which a captcha hides.
    $('search-status').textContent = [`#${searchStatus.tag}:`, searchStatus.message, searchStatus.lastError].filter(Boolean).join(' ');
}

function renderRun() {
    const summary = batchSummary(batchStatus);
    $('run-panel').hidden = !summary;
    if (!summary) return;
    $('run-progress').textContent = summary.progress;
    $('run-detail').textContent = summary.detail;
    $('run-bar').value = summary.fraction || 0;
    const running = batchStatus.state === 'running';
    $('run-toggle').textContent = running ? 'Pause' : batchStatus.state === 'paused' ? 'Resume' : 'Start';
    // A finished run has nothing to start; the button returns with a new one.
    $('run-toggle').hidden = !running && !batchStatus.pending;
    $('run-toggle').disabled = busy;
}

function renderSelection() {
    const count = selected.size;
    $('selection-bar').hidden = !count;
    $('selected-count').textContent = `${plural(count, 'video')} selected`;
    $('run-start').disabled = busy || !count || Boolean(batchStatus && batchStatus.state === 'running');
    $('run-start').title = batchStatus && batchStatus.state === 'running' ? 'Pause the running run first.' : '';
    for (const [id, element] of elements) {
        element.classList.toggle('selected', selected.has(id));
        element.querySelector('.who input').checked = selected.has(id);
    }
}

function cardElement(card) {
    let element = elements.get(card.id);
    if (!element) {
        element = $('card-template').content.firstElementChild.cloneNode(true);
        const image = element.querySelector('img');
        // Cover URLs from TikTok expire; an expired one shows the grey box.
        image.addEventListener('error', () => image.removeAttribute('src'));
        element.querySelector('.who input').addEventListener('change', event => {
            if (event.target.checked) selected.add(card.id); else selected.delete(card.id);
            renderSelection();
        });
        elements.set(card.id, element);
    }
    element.querySelector('.thumb').href = `comments.html?video=${encodeURIComponent(card.id)}`;
    element.querySelector('.open-tiktok').href = card.url;
    const image = element.querySelector('img');
    if (card.cover && image.dataset.cover !== card.cover) { image.dataset.cover = card.cover; image.src = card.cover; }
    element.querySelector('.who span').textContent = `@${card.author || '?'}${card.postedAt ? ` · ${card.postedAt.slice(0, 10)}` : ''}`;
    const desc = element.querySelector('.desc');
    desc.textContent = card.desc || card.id;
    desc.title = card.desc;
    element.querySelector('.stats').textContent = `${compact(card.plays)} views · ${compact(card.comments)} comments`;
    return element;
}

// Descending by key; TikTok's order is the order the videos were stored in,
// which for a hashtag is the order its page listed them (relevance).
const SORTS = {rank: card => -card.rank, comments: card => card.comments || 0, plays: card => card.plays || 0, postedAt: card => card.postedAt || ''};

function renderCards() {
    const key = SORTS[$('sort').value];
    const sorted = [...cards].sort((a, b) => key(a) < key(b) ? 1 : key(a) > key(b) ? -1 : 0);
    $('grid').replaceChildren(...sorted.map(cardElement));
    $('empty').hidden = cards.length > 0;
    $('shown').textContent = plural(cards.length, 'video');
    renderSelection();
}

// Neutral text; only a failed download is marked.
const MEDIA = {complete: ['video downloaded', ''], pending: ['downloading video…', ''],
    failed: ['video download failed', 'problem'], partial: ['some files failed', 'problem'], error: ['video download failed', 'problem']};
const RUN_STATE = {pending: 'Queued', running: 'Loading comments…', done: 'Done', failed: 'Failed', skipped: 'Skipped'};

function renderProgress({comments, media, run}) {
    for (const card of cards) {
        const element = elements.get(card.id);
        const got = comments[card.id] || 0;
        const bar = element.querySelector('progress');
        bar.hidden = !(got && card.comments);
        if (!bar.hidden) bar.value = Math.min(1, got / card.comments);
        element.querySelector('.collected').textContent = got
            ? `${full(got)} collected${card.comments ? ` (${Math.min(100, Math.round(100 * got / card.comments))}%)` : ''}` : 'No comments collected';
        const [label, tone] = MEDIA[media[card.id]] || ['metadata only', ''];
        const line = element.querySelector('.media');
        line.textContent = label;
        line.className = `media ${tone}`;
        const state = element.querySelector('.state');
        const item = run[card.id];
        state.hidden = !item;
        if (item) {
            state.textContent = item.state === 'skipped' && item.reason ? `Skipped (${item.reason})` : RUN_STATE[item.state] || item.state;
        }
        // Why a run finished or stopped this video (e.g. how much TikTok
        // returned), visible rather than only on hover.
        const note = element.querySelector('.note');
        note.textContent = item && item.state !== 'running' && item.state !== 'pending' ? item.message : '';
        note.hidden = !note.textContent;
    }
}

function renderHeader(stats) {
    $('totals').textContent = [plural(stats.media, 'video'), plural(stats.comments, 'comment'), plural(stats.candidates, 'hashtag candidate')].join(' · ');
    const settings = bg().capture_settings;
    const hint = $('capture-hint');
    hint.textContent = settings && settings.paused ? 'Capture is paused (popup header): searches and runs store nothing until you resume.' :
        settings && !settings.modules.tiktok ? 'Collecting videos is off (popup › Settings): searches find nothing.' : '';
    hint.hidden = !hint.textContent;
    $('captcha').hidden = bg().captcha_tab == null;
}

let refreshing = null;
function refresh() {
    if (!refreshing) refreshing = update().catch(error => console.error('Dashboard refresh failed', error)).finally(() => { refreshing = null; });
    return refreshing;
}

async function update() {
    const zs = bg();
    const [stats, hashtags, search] = await Promise.all([zs.collection_stats(), zs.dashboard_hashtags(), zs.search_status()]);
    searchStatus = search;
    batchStatus = zs.batch_status();
    renderHeader(stats);
    renderViews(hashtags);
    renderSearch();
    renderRun();
    // The cards (with each video's raw data) reload only when the view or
    // the stored videos change; the live numbers below are index reads.
    const want = [view, stats.media, stats.candidates, batchStatus && batchStatus.id].join('|');
    if (want !== loadedFor) {
        cards = await zs.dashboard_videos(viewQuery());
        loadedFor = want;
        renderCards();
    }
    renderProgress(await zs.dashboard_progress(cards.map(card => card.id)));
    renderSelection();
}

function toggleSearch(event) {
    event.preventDefault();
    return act(async () => {
        if (searchStatus && searchStatus.state === 'running') {
            await bg().search_stop();
            return '';
        }
        await bg().search_start($('search-tag').value, $('search-max').value);
        view = `tag:${bg().search.tag}`;
        return '';
    });
}

function startRun() {
    return act(async () => {
        const zs = bg();
        const {queued, unknown, name} = await zs.batch_load([...selected].join('\n'), $('run-name').value);
        await zs.batch_start();
        selected.clear();
        view = 'run';
        return `Run "${name}" started with ${full(queued)} videos. Its files go to Downloads / tidaltales-comments / runs / ${name}.` +
            (unknown.length ? ` ${unknown.length} skipped.` : '');
    });
}

document.addEventListener('DOMContentLoaded', () => {
    $('search-form').addEventListener('submit', toggleSearch);
    $('search-show').addEventListener('click', () => act(() => bg().search_show()));
    $('captcha-show').addEventListener('click', () => act(() => bg().captcha_show()));
    $('view').addEventListener('change', event => { view = event.target.value; refresh(); });
    $('sort').addEventListener('change', renderCards);
    $('select-all').addEventListener('click', () => { for (const card of cards) selected.add(card.id); renderSelection(); });
    $('select-none').addEventListener('click', () => { selected.clear(); renderSelection(); });
    $('run-start').addEventListener('click', startRun);
    $('run-toggle').addEventListener('click', () => act(async () => {
        if (batchStatus.state === 'running') await bg().batch_pause(); else await bg().batch_start();
    }));
    $('run-folder').addEventListener('click', () => act(() => bg().run_show_folder()));
    refresh();
    const timer = window.setInterval(refresh, 3000);
    window.addEventListener('unload', () => window.clearInterval(timer), {once: true});
});
