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

let captureSettings = null;
let savingSettings = false;
let exporting = false;

function renderCaptureSettings(settings) {
    captureSettings = settings;
    const active = Object.values(settings.modules).filter(Boolean).length;
    const collecting = !settings.paused && active > 0;
    document.getElementById('capture-state').textContent = settings.paused ? 'Paused' :
        active === 0 ? 'All off' : 'Capturing';
    document.getElementById('state-dot').classList.toggle('active', collecting);
    // The header toggle pauses and resumes everything.
    const pause = document.getElementById('pause-capture');
    pause.title = settings.paused ? 'Resume capture' : 'Pause all capture';
    pause.disabled = savingSettings || (!settings.paused && active === 0);
    // Only shown when something is wrong; normal operation needs no hint.
    const hint = document.getElementById('capture-hint');
    hint.textContent = settings.paused ? 'Capture is paused: nothing new is collected. Queued downloads still finish.' :
        active === 0 ? 'Collecting is off. Turn on videos or comments in Settings.' : '';
    hint.hidden = !hint.textContent;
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
        captureSettings = await background().setCaptureSettings(patch);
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
        const [stats, settings] = await Promise.all([background().collection_stats(), background().getCaptureSettings()]);
        // A polling response must not overwrite a toggle currently being saved.
        if (!savingSettings) renderCaptureSettings(settings);
        const {total, downloads, media: mediaRecords} = stats;
        const counts = {tiktok: mediaRecords, comments: stats.comments, candidates: stats.candidates};
        for (const [key, count] of Object.entries(counts)) {
            document.getElementById(`count-${key}`).textContent = new Intl.NumberFormat().format(count);
        }
        document.getElementById('export-csv').disabled = mediaRecords === 0 || exporting;
        document.getElementById('export-candidates').disabled = counts.candidates === 0 || exporting;
        document.getElementById('export-comments').disabled = counts.comments === 0 || exporting;
        document.getElementById('export-comments-jsonl').disabled = counts.comments === 0 || exporting;
        document.getElementById('clear-data').disabled = total === 0;
        document.getElementById('collection-total').textContent = `${new Intl.NumberFormat().format(total)} records`;
        // Only what needs attention: pending or unverified media, or nothing yet.
        document.getElementById('download-total').textContent = !total ? 'Nothing collected yet.' :
            [downloads.complete ? `${downloads.complete} media saved` : '', downloads.pending ? `${downloads.pending} pending` : '',
                downloads.unknown ? `${downloads.unknown} unverified` : ''].filter(Boolean).join(' · ');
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
        // Queued behind capture work, so no response is half-stored.
        const page = browser.extension.getBackgroundPage();
        await page.zeeschuimer.enqueue(() => page.db.items.clear());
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
        saveFile(jsonl(candidates), 'application/x-ndjson', 'candidates', 'jsonl');
        return `Exported ${candidates.length} candidate video${candidates.length === 1 ? '' : 's'}.`;
    });
}

function exportSeminarComments() {
    return runExport('export-comments-jsonl', items => {
        const timestamp = fileTimestamp();
        const {records, skipped} = seminarComments(items, `tidaltales-comments-${timestamp}`);
        if (!records.length) throw new Error('There are no collected comments to export.');
        saveFile(jsonl(records), 'application/x-ndjson', 'comments', 'jsonl', timestamp);
        return `Exported ${records.length} comment${records.length === 1 ? '' : 's'} for the seminar corpus` +
            (skipped ? ` (${skipped} skipped: missing or non-numeric IDs).` : '.');
    });
}

const VIDEO_PAGE = /^https:\/\/(?:www\.)?tiktok\.com\/@[^/]+\/(?:video|photo)\/\d+/;
const TAG_PAGE = /^https:\/\/(?:www\.)?tiktok\.com\/tag\/[^/?#]+/;
let loaderTab = null;
let loaderJob = 'comments';
let loaderStatus = null;
let videoStatus = null;

// One line on the open video itself: captured? its files saved? why not?
// `video` is zeeschuimer.video_status(): {status, error, files: [{type, status, error}]}.
function mediaSummary(video, collectingVideos) {
    if (!video) return collectingVideos ? 'Video not captured yet.' : 'Collecting videos is off (Settings).';
    const ok = file => ['complete', 'exists'].includes(file.status);
    const label = file => ({metadata: 'metadata', video: 'video file'}[file.type] || 'image');
    const saved = video.files.filter(ok);
    if (video.status === 'pending' || !video.files.length) return 'Video captured · downloading its files…';
    if (video.status === 'complete') return `Video saved: ${[...new Set(saved.map(label))].join(', ')}.`;
    const missing = video.files.filter(file => !ok(file)).map(file => `${label(file)} (${file.error || file.status})`);
    return `Video captured, ${saved.length} of ${video.files.length} files saved. Not saved: ${missing.join('; ')}.` +
        (video.error ? ` ${video.error}` : '');
}

// The loader runs inside the TikTok tab, so it keeps going after the popup
// closes; the background page injects it (a no-op if present) and relays.
function loaderCommand(message) {
    return background().loader_command(loaderTab.id, message);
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
    // Comments stored by earlier runs count as loaded, but not toward the pace.
    const perMinute = elapsed > 0 ? (loaded - (status.known || 0)) / (elapsed / 60000) : 0;
    const mode = {api: 'Direct', scroll: 'Scrolling'}[status.mode] || 'Starting';
    if (status.job === 'hashtag') {
        const videos = status.videos || 0;
        const minutes = elapsed / 60000;
        const headline = `${number(videos)} videos`;
        let counts = `${mode} · ${number(videos)} videos for #${status.hashtag}`;
        if (status.total) counts += ` (TikTok count ~${number(status.total)})`;
        if (status.mode === 'api') counts += ` · ${number(status.saved)} saved`;
        let rate = `${formatDuration(elapsed)} · ${number(Math.round(minutes > 0 ? videos / minutes : 0))}/min · ${number(status.requests)} requests`;
        if (status.retries) rate += ` · ${number(status.retries)} retries`;
        return {headline, counts, rate};
    }
    // TikTok's comment count includes replies, so both count toward it.
    const fraction = status.total ? Math.min(1, loaded / status.total) : null;
    const headline = status.total ? `${number(loaded)} of ~${number(status.total)} comments` : `${number(loaded)} comments`;
    let counts = `${mode} · ${number(status.comments)} comments + ${number(status.replies)} replies`;
    if (status.total) counts += ` of ~${number(status.total)} (${Math.floor(fraction * 100)}%)`;
    if (status.mode === 'api') counts += ` · ${number(status.saved)} saved`;
    if (status.pass === 2) counts += ' · second pass';
    let rate = `${formatDuration(elapsed)} · ${number(Math.round(perMinute))}/min · ${number(status.requests)} requests`;
    if (status.retries) rate += ` · ${number(status.retries)} retries`;
    if (status.state === 'running' && status.total > loaded && perMinute > 0) {
        rate += ` · ~${formatDuration((status.total - loaded) / perMinute * 60000)} left`;
    }
    return {headline, counts, rate, fraction};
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
    document.getElementById('loader-title').textContent = !loaderTab ? 'No TikTok page open' : hashtag ? 'This hashtag' : 'This video';
    document.getElementById('loader-max-label').textContent = hashtag ? 'Max videos' : 'Max comments';
    document.getElementById('loader-replies-option').hidden = hashtag;
    button.textContent = running ? 'Stop' : hashtag ? 'Collect hashtag videos' : 'Load all comments';
    button.hidden = !loaderTab;
    button.disabled = !running && !capturing;
    // One line: what to do, or what happened (the run's message and error).
    if (!loaderTab) status.textContent = 'Open a TikTok video to load its comments, or a hashtag page (tiktok.com/tag/…) for candidates.';
    else if (!running && !capturing) status.textContent = `Turn on collecting ${hashtag ? 'videos' : 'comments'} in Settings first.`;
    else if (loaderStatus && loaderStatus.state !== 'idle') {
        status.textContent = [loaderStatus.message, loaderStatus.lastError].filter(Boolean).join(' ');
    } else status.textContent = '';
    // The headline and bar carry the progress; method, pace and requests
    // are one click away under Details.
    const summary = loaderTab ? loaderSummary(loaderStatus) : null;
    const headline = document.getElementById('loader-headline');
    headline.textContent = summary ? summary.headline : '';
    headline.hidden = !summary;
    document.getElementById('loader-counts').textContent = summary ? summary.counts : '';
    document.getElementById('loader-rate').textContent = summary ? summary.rate : '';
    document.getElementById('loader-details').hidden = !summary;
    const media = document.getElementById('video-status');
    media.textContent = videoStatus ? mediaSummary(videoStatus.data, Boolean(captureSettings && captureSettings.modules.tiktok)) : '';
    media.hidden = !media.textContent;
    media.classList.toggle('problem', Boolean(videoStatus && videoStatus.data && ['failed', 'partial'].includes(videoStatus.data.status)));
    setProgress('loader-progress', summary ? summary.fraction : null);
}

async function refreshLoader() {
    try {
        const [tab] = await browser.tabs.query({active: true, currentWindow: true});
        loaderTab = tab && (VIDEO_PAGE.test(tab.url || '') || TAG_PAGE.test(tab.url || '')) ? tab : null;
        loaderJob = loaderTab && TAG_PAGE.test(loaderTab.url) ? 'hashtag' : 'comments';
        loaderStatus = loaderTab ? await loaderCommand({action: 'status'}) : null;
        const videoId = loaderTab && (loaderTab.url.match(/\/(?:video|photo)\/(\d+)/) || [])[1];
        videoStatus = videoId ? {data: await background().video_status(videoId)} : null;
    } catch (error) {
        console.error('Could not reach the comment loader', error);
        loaderTab = null;
        loaderStatus = null;
        videoStatus = null;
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
    let progress = `${label}${status.name ? ` · ${status.name}` : ''} · ${number(status.done)} / ${number(status.total)} done`;
    if (status.failed) progress += ` · ${number(status.failed)} failed`;
    if (status.skipped) progress += ` · ${number(status.skipped)} skipped (private or deleted)`;
    if (status.current) progress += ` · now ${status.current}`;
    const parts = [];
    if (status.averageMs) {
        parts.push(`${formatDuration(status.averageMs)} per video`);
        if (status.state === 'running' && status.pending) parts.push(`~${formatDuration(status.averageMs * status.pending)} left`);
    }
    if (status.waitUntil && status.waitUntil > status.now) parts.push(`waiting ${formatDuration(status.waitUntil - status.now)}`);
    if (status.message) parts.push(status.message);
    const fraction = status.total ? (status.done + status.failed + (status.skipped || 0)) / status.total : null;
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
    document.getElementById('batch-folder').disabled = !batchStatus;
}

let batchShown = false;

async function refreshBatch() {
    try { batchStatus = background().batch_status(); }
    catch (error) { console.error('Could not read the batch status', error); }
    // The batch section starts collapsed; open it once while a batch is
    // under way (the toolbar badge shows its progress otherwise).
    if (batchStatus && ['running', 'paused'].includes(batchStatus.state) && !batchShown) {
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
        const {queued, unknown, name} = await background().batch_load(document.getElementById('batch-input').value,
            document.getElementById('batch-name').value);
        return `Run "${name}": ${queued} video${queued === 1 ? '' : 's'} queued; its files go to Downloads / tidaltales-comments / runs / ${name}.` +
            (unknown.length ? ` ${unknown.length} line${unknown.length === 1 ? '' : 's'} skipped (not a TikTok video URL or ID).` : '');
    });
}

function toggleBatch() {
    return batchAction(async () => {
        if (batchStatus && batchStatus.state === 'running') await background().batch_pause();
        else await background().batch_start();
    });
}

function openRunFolder() {
    return batchAction(async () => { await background().run_show_folder(); });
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
    document.getElementById('batch-folder').addEventListener('click', openRunFolder);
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
