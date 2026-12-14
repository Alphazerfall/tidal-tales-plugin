/* The dashboard: the collection on one page. Start hashtag searches, follow
 * them and the collection run as jobs, and see a job's videos (as cards with
 * thumbnails) under Results. A run works like Apify's TikTok Comments
 * Scraper: a list of video links, per-video limits, and its comments in
 * Apify's format. Everything comes from the background page
 * (zs-background.js, batch.js); nothing leaves the browser.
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

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
}

// The jobs: the collection run, every hashtag search (the running one with
// its live status) and all stored videos. Clicking one shows its videos
// under Results; its buttons act on it.
function jobList(hashtags, stats) {
    const jobs = [];
    const run = batchSummary(batchStatus);
    if (run) {
        const state = batchStatus.state;
        const actions = [];
        if (state === 'running') actions.push(['Pause', () => bg().batch_pause()]);
        else if (batchStatus.pending) actions.push([state === 'paused' ? 'Resume' : 'Start', () => bg().batch_start()]);
        actions.push(['Save Apify JSON', () => bg().run_save_apify()], ['Open run folder', () => bg().run_show_folder()]);
        jobs.push({key: 'run', title: 'Collection run', status: run.progress, detail: run.detail, fraction: run.fraction || 0, actions,
            empty: 'This run has no videos.'});
    }
    // A new search is listed before its first video arrives.
    if (searchStatus && !hashtags.some(({tag}) => tag === searchStatus.tag)) hashtags = [{tag: searchStatus.tag, videos: 0}, ...hashtags];
    for (const {tag, videos} of hashtags) {
        const live = searchStatus && searchStatus.tag === tag ? searchStatus : null;
        const running = Boolean(live && live.state === 'running');
        const actions = running ? [['Stop', () => bg().search_stop()]] : [];
        // Also after it ends: a captcha in the background tab can stop it unseen.
        if (live) actions.push(['Show the TikTok tab', () => bg().search_show()]);
        jobs.push({key: `tag:${tag}`, title: `#${tag}`, status: `${plural(videos, 'video')} found${running ? ' · searching…' : ''}`,
            detail: live ? [live.message, live.lastError].filter(Boolean).join(' ') : '', actions,
            empty: running ? 'No videos yet; the search is still scrolling TikTok\'s hashtag page.' : `No videos found for #${tag}.`});
    }
    jobs.push({key: 'all', title: 'All stored videos', status: plural(stats.media, 'video'), actions: [],
        empty: 'No videos stored yet. Start a hashtag search above, or open TikTok videos while capture is on.'});
    return jobs;
}

function jobElement(job) {
    const item = el('li', `job${job.key === view ? ' selected' : ''}`);
    const main = el('button', 'job-main');
    main.setAttribute('aria-pressed', String(job.key === view));
    main.append(el('strong', '', job.title), el('span', 'job-status', job.status));
    main.addEventListener('click', () => { view = job.key; refresh(); });
    const actions = el('div', 'job-actions');
    for (const [label, action] of job.actions) {
        const button = el('button', 'secondary', label);
        button.disabled = busy;
        button.addEventListener('click', () => act(action));
        actions.append(button);
    }
    item.append(main, actions);
    if (job.fraction != null) {
        const bar = el('progress');
        bar.max = 1;
        bar.value = job.fraction;
        item.append(bar);
    }
    if (job.detail) item.append(el('p', 'job-detail', job.detail));
    return item;
}

function renderJobs(hashtags, stats) {
    const jobs = jobList(hashtags, stats);
    // Without a choice: the running run, else the running search, else the first job.
    if (!jobs.some(job => job.key === view)) {
        view = batchStatus && ['running', 'paused'].includes(batchStatus.state) ? 'run'
            : searchStatus && searchStatus.state === 'running' ? `tag:${searchStatus.tag}` : jobs[0].key;
    }
    $('jobs').replaceChildren(...jobs.map(jobElement));
    const current = jobs.find(job => job.key === view);
    $('results-title').textContent = `Results · ${current.title}`;
    $('empty').textContent = current.empty;
    $('search-toggle').textContent = searchStatus && searchStatus.state === 'running' ? 'Stop' : 'Find videos';
}

function renderSelection() {
    const count = selected.size;
    $('selection-bar').hidden = !count;
    $('selected-count').textContent = `${plural(count, 'video')} selected`;
    const running = Boolean(batchStatus && batchStatus.state === 'running');
    $('run-start').disabled = busy || running;
    $('run-start').title = running ? 'Pause the running run first.' : '';
    for (const [id, element] of elements) {
        element.classList.toggle('selected', selected.has(id));
        element.querySelector('.pick input').checked = selected.has(id);
    }
}

function cardElement(card) {
    let element = elements.get(card.id);
    if (!element) {
        element = $('card-template').content.firstElementChild.cloneNode(true);
        const image = element.querySelector('img');
        // Cover URLs from TikTok expire; an expired one shows the grey box.
        image.addEventListener('error', () => image.removeAttribute('src'));
        const toggle = on => {
            if (on) selected.add(card.id); else selected.delete(card.id);
            renderSelection();
        };
        element.querySelector('.pick input').addEventListener('change', event => toggle(event.target.checked));
        // The card's text selects too; the cover opens the detail page.
        element.querySelector('.meta').addEventListener('click', event => {
            if (!event.target.closest('a')) toggle(!selected.has(card.id));
        });
        elements.set(card.id, element);
    }
    element.querySelector('.thumb').href = `comments.html?video=${encodeURIComponent(card.id)}`;
    element.querySelector('.open-tiktok').href = card.url;
    const image = element.querySelector('img');
    if (card.cover && image.dataset.cover !== card.cover) { image.dataset.cover = card.cover; image.src = card.cover; }
    const author = el('a', 'profile', `@${card.author || '?'}`);
    if (card.author) Object.assign(author, {href: `https://www.tiktok.com/@${encodeURIComponent(card.author)}`, target: '_blank', rel: 'noopener'});
    element.querySelector('.who span').replaceChildren(author, card.postedAt ? ` · ${card.postedAt.slice(0, 10)}` : '');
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
    renderJobs(hashtags, stats);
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

// The selected videos go into the run's link list, once each.
function addLinks() {
    const lines = $('links').value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const urls = cards.filter(card => selected.has(card.id) && !lines.some(line => line.includes(card.id))).map(card => card.url);
    $('links').value = [...lines, ...urls].join('\n');
    selected.clear();
    renderSelection();
    $('links').scrollIntoView({block: 'center'});
    $('links').focus();
}

function startRun(event) {
    event.preventDefault();
    return act(async () => {
        const zs = bg();
        const {queued, unknown, name} = await zs.batch_load($('links').value, $('run-name').value,
            {commentsPerVideo: $('limit-comments').value, repliesPerComment: $('limit-replies').value});
        await zs.batch_start();
        $('links').value = '';
        view = 'run';
        return `Run "${name}" started with ${full(queued)} videos. Its files go to Downloads / tidaltales-comments / runs / ${name}.` +
            (unknown.length ? ` ${unknown.length} line${unknown.length === 1 ? '' : 's'} skipped (not a TikTok video link or ID).` : '');
    });
}

document.addEventListener('DOMContentLoaded', () => {
    $('search-form').addEventListener('submit', toggleSearch);
    $('captcha-show').addEventListener('click', () => act(() => bg().captcha_show()));
    $('sort').addEventListener('change', renderCards);
    $('select-all').addEventListener('click', () => { for (const card of cards) selected.add(card.id); renderSelection(); });
    $('select-none').addEventListener('click', () => { selected.clear(); renderSelection(); });
    $('add-links').addEventListener('click', addLinks);
    $('links-form').addEventListener('submit', startRun);
    refresh();
    const timer = window.setInterval(refresh, 3000);
    window.addEventListener('unload', () => window.clearInterval(timer), {once: true});
});
