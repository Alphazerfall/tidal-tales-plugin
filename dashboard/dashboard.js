/* The dashboard: the collection on one page. New jobs (a hashtag search
 * that then collects the comments of what it found, or a list of video
 * links) are queued and run one at a time; each job lists when it ran, how
 * it was set up and how it went. Results shows a job's videos (or the stored
 * videos) as cards. Everything comes from the background page
 * (zs-background.js, batch.js); nothing leaves the browser.
 */
const $ = id => document.getElementById(id);
const bg = () => browser.extension.getBackgroundPage().zeeschuimer;
const full = value => new Intl.NumberFormat().format(Number(value) || 0);
// Short counts for the cards' icon row (560K, 3.6K, as on TikTok): some
// locales, German among them, abbreviate only from a million. Hover shows full().
const compact = value => value == null ? '–' : new Intl.NumberFormat('en', {notation: 'compact'}).format(value);
const plural = (count, one, many = `${one}s`) => `${full(count)} ${count === 1 ? one : many}`;
// Local time, to the minute, with the time zone.
const when = time => time ? new Date(time).toLocaleString(undefined, {dateStyle: 'medium', timeStyle: 'medium'}) : '–';
// 1.2 GB, 346 MB (decimal units; compact notation reads "1,2 Mrd. B" in German).
function bytes(value) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let unit = 0;
    for (; value >= 1000 && unit < units.length - 1; unit++) value /= 1000;
    return `${new Intl.NumberFormat(undefined, {maximumFractionDigits: value < 10 && unit ? 1 : 0}).format(value)} ${units[unit]}`;
}

let view = null;            // 'job:<id>', 'tag:<name>' or 'all'
let cards = [];             // videoCard() objects of the view
let loadedFor = '';         // what the cards were loaded for; reload when it changes
let jobs = [];              // jobs_status(), newest first
let busy = false;
let detailsOpen = false;    // the selected job's details
let files = null;           // the selected job's downloads: {id, at, files, bytes}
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

const viewedJob = () => view && view.startsWith('job:') ? jobs.find(job => job.id === view.slice(4)) || null : null;

function viewQuery() {
    return view && view.startsWith('job:') ? {job: view.slice(4)} : view && view.startsWith('tag:') ? {tag: view.slice(4)} : {};
}

// An icon from the sprite in dashboard.html.
function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `#i-${name}`);
    svg.setAttribute('class', 'i');
    svg.append(use);
    return svg;
}

// Points an icon span at another icon, with what it means on hover and for screen readers.
function setIcon(span, name, label, tone = '') {
    if (name) span.querySelector('use').setAttribute('href', `#i-${name}`);
    span.title = label;
    span.setAttribute('aria-label', label);
    span.dataset.tone = tone;
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
}

// ---- Jobs ----

const STATE = {ready: 'Ready', queued: 'Queued', searching: 'Searching', review: 'Waiting for review', running: 'Collecting',
    paused: 'Paused', done: 'Done', stopped: 'Stopped'};

function jobTitle(job) {
    return job.type === 'hashtag' ? `#${job.search.tag}` : `Video links (${full(job.total)})`;
}

function duration(from, to) {
    return from && to ? formatDuration(to - from) : '';
}

// One line under the title: where the job is.
function jobStatus(job) {
    if (job.state === 'searching') return `${plural(job.search.found || 0, 'video')} found so far`;
    if (job.state === 'queued') return 'waits for the running job';
    if (!job.total) return '';
    if (job.state === 'review') return `${plural(job.total, 'video')} found; select the ones to collect`;
    if (['running', 'paused'].includes(job.state)) {
        if (job.phase === 'media') return `saving videos first: ${full(job.media)} / ${full(job.total)}; comments follow`;
        const summary = batchSummary({...job, name: ''});
        // The videos loading now, live: one video can take minutes.
        const live = job.live && `${plural(job.live.videos, 'video')} loading: ${full(job.live.loaded)} comments so far`;
        return [summary.progress.replace(/^[^·]+· /, ''), live, summary.detail].filter(Boolean).join(' · ');
    }
    return [plural(job.total, 'video'), plural(job.collected || 0, 'comment'), job.finishedAt && when(job.finishedAt)].filter(Boolean).join(' · ');
}

const limited = job => Boolean(job && job.limits && (job.limits.commentsPerVideo != null || job.limits.repliesPerComment != null));

function limitText(value, none) {
    return value == null ? 'all' : value === 0 ? none : full(value);
}

// The record of a job, for the paper: what, when, how, and how it went.
function jobDetails(job) {
    const rows = [];
    const add = (label, value) => { if (value) rows.push([label, value]); };
    add('Name', `${job.name} · folder Downloads/${job.folder}`);
    if (job.search) {
        add('Source', `Hashtag search #${job.search.tag}${job.search.maxVideos ? `, at most ${full(job.search.maxVideos)} videos` : ''}` +
            `${job.search.review ? ', reviewed before collecting' : ''}`);
        if (job.search.startedAt) {
            add('Search', `${when(job.search.startedAt)}${job.search.endedAt ? ` – ${when(job.search.endedAt)} (${duration(job.search.startedAt, job.search.endedAt)})` : ', running'}` +
                `${job.search.endedAt ? `: ${plural(job.search.found || 0, 'video')} found, in TikTok's order` : ''}`);
        }
        add('Search ended because', job.search.message);
    } else add('Source', 'Video links');
    if (job.sample) add('Sample', `${job.sample.rule}: ${plural(job.sample.size, 'video')}`);
    if (job.limits) add('Limits', `comments per video: ${limitText(job.limits.commentsPerVideo)}; replies per comment: ${limitText(job.limits.repliesPerComment, 'none')}`);
    add('Created', when(job.createdAt));
    add('Started', job.startedAt && when(job.startedAt));
    add('Finished', job.finishedAt && `${when(job.finishedAt)}${job.startedAt ? ` (${duration(job.startedAt, job.finishedAt)} in all)` : ''}`);
    if (job.total) {
        add('Videos', `${full(job.done)} done, ${full(job.failed)} failed, ${full(job.skipped)} skipped, ${full(job.pending)} to go`);
    }
    const rate = (value, unit) => value ? `${full(Math.round(value))} ${unit}` : '';
    const first = job.firstPass;
    if (first && first.saved) {
        add('First pass (videos)', [`${full(first.saved)} of ${full(job.total)} saved`, plural(first.requests, 'request'),
            rate(first.perMinute, 'videos/min'),
            first.endedAt ? `${when(first.startedAt)} – ${when(first.endedAt)} (${duration(first.startedAt, first.endedAt)})`
                : first.etaMs ? `~${formatDuration(first.etaMs)} left` : ''].filter(Boolean).join(' · '));
    }
    const pass = job.commentPass;
    if (pass && pass.requests) {
        add('Comment pass', [`${full(job.done + job.failed + job.skipped)} of ${full(job.total)} videos`, plural(pass.requests, 'request'),
            pass.requestsPerSecond ? `${pass.requestsPerSecond.toFixed(1)} requests/s` : '', rate(pass.perMinute, 'comments/min'),
            pass.etaMs ? `~${formatDuration(pass.etaMs)} left` : ''].filter(Boolean).join(' · '));
    }
    if (job.collected) {
        // With a limit, a share of TikTok's count measures the limit, not coverage.
        add('Comments', `${full(job.collected)} collected` + (!job.expected ? '' : limited(job)
            ? `, as limited for this job (TikTok counts ${full(job.expected)})`
            : ` of ${full(job.expected)} counted by TikTok (${Math.round(100 * job.collected / job.expected)}%)`));
    }
    if (job.expectedAll) add('All videos', `TikTok counts ${full(job.expectedAll)} comments on all ${full(job.total)} videos (their metadata)`);
    if (files && files.id === job.id && files.files) add('Files', `${bytes(files.bytes)} in ${plural(files.files, 'file')} (videos, covers, metadata)`);
    if (job.events && (job.events.captchas || job.events.rateLimits)) {
        add('Interruptions', `${plural(job.events.captchas, 'captcha')}, ${plural(job.events.rateLimits, 'rate-limit wait')}`);
    }
    if (job.client) {
        const firefox = (job.client.user_agent.match(/Firefox\/[\d.]+/) || [job.client.user_agent])[0];
        add('Client', `${firefox}, add-on ${job.client.plugin_version}, language ${job.client.language}, ${job.client.time_zone}`);
    }
    add('Last message', job.message);
    const list = el('dl', 'job-details');
    for (const [label, value] of rows) list.append(el('dt', '', label), el('dd', '', value));
    return list;
}

function jobActions(job) {
    const zs = bg();
    const actions = [];
    if (job.state === 'searching' || job.state === 'running') actions.push(['Pause', () => zs.batch_pause(job.id)]);
    if (job.state === 'searching') actions.push(['Show the TikTok window', () => zs.job_show(job.id)]);
    if (job.state === 'review') actions.push([`Collect comments for all ${full(job.total)}`, () => zs.job_collect(job.id)]);
    if (job.state === 'paused') actions.push(['Resume', () => zs.job_start(job.id)]);
    if (job.state === 'queued' || job.state === 'ready') actions.push(['Start', () => zs.job_start(job.id)]);
    const collecting = job.total && !['queued', 'review'].includes(job.state);
    if (collecting) actions.push(['Save Apify JSON', () => zs.run_save_apify(job.id), 'Save the comments as Apify JSON (comments_apify.json)', 'save']);
    if (job.total) actions.push(['Open folder', () => zs.run_show_folder(job.id), 'Open the job\'s folder in Downloads', 'folder']);
    if (!['running', 'searching'].includes(job.state)) actions.push(['Remove', () => zs.job_remove(job.id), 'Remove the job from this list; its files and collected data stay', 'trash']);
    return actions;
}

// A row of the job list (or the stored videos): click to show its videos.
function listItem({key, title, state, status, actions = [], fraction, details}) {
    const item = el('li', `job${key === view ? ' selected' : ''}`);
    const main = el('button', 'job-main');
    main.setAttribute('aria-pressed', String(key === view));
    main.append(el('strong', '', title));
    if (state) main.append(el('span', `chip ${state}`, STATE[state] || state));
    if (status) main.append(el('span', 'job-status', status));
    main.addEventListener('click', () => { view = key; refresh(); });
    const buttons = el('div', 'job-actions');
    for (const [label, action, hint, name] of actions) {
        const button = el('button', name ? 'secondary icon' : 'secondary', name ? null : label);
        if (name) { button.append(icon(name)); button.setAttribute('aria-label', label); }
        button.disabled = busy;
        if (hint) button.title = hint;
        button.addEventListener('click', () => act(action));
        buttons.append(button);
    }
    item.append(main, buttons);
    if (fraction != null) {
        const bar = el('progress');
        bar.max = 1;
        bar.value = fraction;
        item.append(bar);
    }
    // The record stays folded until asked for; open stays open across refreshes.
    if (details) {
        const more = el('details', 'job-more');
        more.open = detailsOpen;
        more.append(el('summary', '', 'Details'), details);
        more.addEventListener('toggle', () => { detailsOpen = more.open; });
        item.append(more);
    }
    return item;
}

function renderJobs(hashtags, stats) {
    const keys = [...jobs.map(job => `job:${job.id}`), 'all', ...hashtags.map(({tag}) => `tag:${tag}`)];
    // Without a choice: the active job, else the newest job, else all videos.
    if (!keys.includes(view)) {
        const active = jobs.find(job => ['running', 'searching'].includes(job.state));
        view = active ? `job:${active.id}` : jobs.length ? `job:${jobs[0].id}` : 'all';
    }
    $('jobs').replaceChildren(...jobs.map(job => listItem({key: `job:${job.id}`, title: jobTitle(job), state: job.state,
        status: [job.name, jobStatus(job)].filter(Boolean).join(' · '), actions: jobActions(job),
        fraction: !job.total || !['running', 'paused'].includes(job.state) ? null
            : job.phase === 'media' ? job.media / job.total : batchSummary(job).fraction || 0,
        details: `job:${job.id}` === view ? jobDetails(job) : null})));
    if (!jobs.length) $('jobs').append(el('li', 'job muted', 'No jobs yet. Add one above.'));
    const span = ({first, last}) => first ? ` · found ${new Date(first).toISOString().slice(0, 10)}${last - first > 86400000 ? ` – ${new Date(last).toISOString().slice(0, 10)}` : ''}` : '';
    $('stored-count').textContent = `${plural(stats.media, 'video')}, ${plural(hashtags.length, 'hashtag')}`;
    $('stored').replaceChildren(listItem({key: 'all', title: 'All stored videos', status: plural(stats.media, 'video')}),
        ...hashtags.map(tag => listItem({key: `tag:${tag.tag}`, title: `#${tag.tag}`, status: `${plural(tag.videos, 'video')} from all searches${span(tag)}`})));
    const job = viewedJob();
    $('results-title').textContent = `Results · ${job ? `${jobTitle(job)} · ${job.name}` : view === 'all' ? 'All stored videos' : `#${view.slice(4)}, all searches`}`;
    $('empty').textContent = job && job.state === 'searching' ? 'No videos yet; the search is still scrolling TikTok\'s hashtag page.'
        : job && job.state === 'queued' && job.type === 'hashtag' ? 'The search has not started yet.'
        : job ? 'This job has no videos.' : 'No videos stored yet. Add a hashtag job above, or open TikTok videos while capture is on.';
}

function renderSelection() {
    const count = selected.size;
    const job = viewedJob();
    const review = Boolean(job && job.state === 'review');
    $('selection-bar').hidden = !count;
    $('selected-count').textContent = `${plural(count, 'video')} selected`;
    $('collect-selected').hidden = !review;
    $('collect-selected').textContent = `Collect comments for these ${full(count)}`;
    $('add-links').hidden = review;
    $('job-add').disabled = busy;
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
    const views = element.querySelector('.views');
    views.lastElementChild.textContent = compact(card.plays);
    setIcon(views, null, `${full(card.plays)} views`);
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

// [label, tone]; no entry: only the metadata is stored. Dim marks what is
// missing, the warning colour what failed.
const MEDIA = {complete: ['Video downloaded', ''], pending: ['Downloading the video…', 'dim'],
    failed: ['Video download failed', 'problem'], partial: ['Some of the video\'s files failed to download', 'problem'],
    error: ['Video download failed', 'problem']};
const RUN_STATE = {pending: ['clock', 'Queued'], running: ['busy', 'Loading comments…'], done: ['check', 'Done'],
    failed: ['cross', 'Failed', 'problem'], skipped: ['skip', 'Skipped']};

// The card's icon row: comments collected of TikTok's count, the video file,
// and this job's run of the video. Details are on hover.
function renderProgress({comments, media, run}) {
    // A job with limits shows counts only (see jobDetails).
    const share = !limited(viewedJob());
    for (const card of cards) {
        const element = elements.get(card.id);
        const got = comments[card.id] || 0;
        const count = element.querySelector('.got');
        count.lastElementChild.textContent = card.comments ? `${compact(got)}/${compact(card.comments)}` : compact(got);
        setIcon(count, null, !got ? `No comments collected${card.comments ? ` (TikTok counts ${full(card.comments)})` : ''}`
            : `${full(got)} comments and replies collected` + (!card.comments ? '' : share
                ? ` of ${full(card.comments)} counted by TikTok (${Math.min(100, Math.round(100 * got / card.comments))}%)`
                : `, as limited for this job (TikTok counts ${full(card.comments)})`), got ? '' : 'dim');
        const [label, tone] = MEDIA[media[card.id]] || ['Metadata only; the video is not downloaded', 'dim'];
        setIcon(element.querySelector('.file'), null, label, tone);
        const state = element.querySelector('.run');
        const item = run[card.id];
        state.hidden = !item;
        if (item) {
            const [name, text, tone = ''] = RUN_STATE[item.state] || ['clock', item.state];
            // Why the run finished or stopped this video, e.g. how much TikTok returned.
            const why = item.state === 'skipped' && item.reason ? ` (${item.reason})` : '';
            const note = !['running', 'pending'].includes(item.state) && item.message ? `: ${item.message}` : '';
            setIcon(state, name, `${text}${why}${note}`, tone);
            state.dataset.state = item.state;
        }
    }
}

function renderHeader(stats) {
    $('totals').textContent = [plural(stats.media, 'video'), plural(stats.comments, 'comment'), plural(stats.candidates, 'hashtag candidate')].join(' · ');
    const settings = bg().capture_settings;
    const hint = $('capture-hint');
    hint.textContent = settings && settings.paused ? 'Capture is paused (popup header): jobs store nothing until you resume.' :
        settings && !settings.modules.tiktok ? 'Collecting videos is off (popup › Settings): hashtag searches find nothing.' : '';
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
    const [stats, hashtags] = await Promise.all([zs.collection_stats(), zs.dashboard_hashtags()]);
    jobs = zs.jobs_status();
    renderHeader(stats);
    renderJobs(hashtags, stats);
    // The cards (with each video's raw data) reload only when the view or
    // the stored videos change; the live numbers below are index reads.
    const job = viewedJob();
    const want = [view, stats.media, stats.candidates, job && [job.state, job.total, job.search && job.search.found]].join('|');
    if (want !== loadedFor) {
        cards = await zs.dashboard_videos(viewQuery());
        loadedFor = want;
        renderCards();
    }
    renderProgress(await zs.dashboard_progress(cards.map(card => card.id), job && job.id));
    // The download list is searched only while Details are open, every 15 s.
    if (job && detailsOpen && !(files && files.id === job.id && Date.now() - files.at < 15000)) {
        files = {id: job.id, at: Date.now(), ...await zs.job_files(job.id).catch(() => ({files: 0, bytes: 0}))};
    }
    renderSelection();
}

// The form shows the chosen source's fields; the limits apply to both.
function renderSource() {
    const links = document.querySelector('input[name=source]:checked').value === 'links';
    $('source-hashtag').hidden = links;
    $('links').hidden = !links;
    $('source-note').textContent = links
        ? 'Collects the comments of these videos. Selected videos under Results can be added here.'
        : 'Scrolls TikTok\'s hashtag page in its own window; the videos found are the job\'s sampling frame, in TikTok\'s order.';
}

function addJob(event) {
    event.preventDefault();
    return act(async () => {
        const source = document.querySelector('input[name=source]:checked').value;
        const result = await bg().job_create({source, text: $('links').value, tag: $('job-tag').value, maxVideos: $('job-max').value,
            review: $('job-review').checked, name: $('run-name').value,
            limits: {commentsPerVideo: $('limit-comments').value, repliesPerComment: $('limit-replies').value}});
        for (const id of ['links', 'job-tag', 'run-name']) $(id).value = '';
        view = `job:${result.id}`;
        return `Job "${result.name}" ${result.state === 'queued' ? 'queued; it starts when the running job is done' : 'started'}.` +
            (result.unknown.length ? ` ${plural(result.unknown.length, 'line')} skipped (not a TikTok video link or ID).` : '') +
            ` Its files go to Downloads / tidaltales-comments / runs / ${result.name}.`;
    });
}

// The selected videos go into the form's link list, once each.
function addLinks() {
    document.querySelector('input[name=source][value=links]').checked = true;
    renderSource();
    const lines = $('links').value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const urls = cards.filter(card => selected.has(card.id) && !lines.some(line => line.includes(card.id))).map(card => card.url);
    $('links').value = [...lines, ...urls].join('\n');
    selected.clear();
    renderSelection();
    $('links').scrollIntoView({block: 'center'});
    $('links').focus();
}

function collectSelected() {
    const job = viewedJob();
    return act(async () => {
        const message = await bg().job_collect(job.id, [...selected]);
        selected.clear();
        return message;
    });
}

document.addEventListener('DOMContentLoaded', () => {
    $('job-form').addEventListener('submit', addJob);
    for (const radio of document.querySelectorAll('input[name=source]')) radio.addEventListener('change', renderSource);
    renderSource();
    $('captcha-show').addEventListener('click', () => act(() => bg().captcha_show()));
    $('sort').addEventListener('change', renderCards);
    $('select-all').addEventListener('click', () => { for (const card of cards) selected.add(card.id); renderSelection(); });
    $('select-none').addEventListener('click', () => { selected.clear(); renderSelection(); });
    $('add-links').addEventListener('click', addLinks);
    $('collect-selected').addEventListener('click', collectSelected);
    refresh();
    const timer = window.setInterval(refresh, 3000);
    window.addEventListener('unload', () => window.clearInterval(timer), {once: true});
});
