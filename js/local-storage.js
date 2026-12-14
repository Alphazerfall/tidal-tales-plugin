(function (root) {
    "use strict";

    // Separate from the original plugin's "tidaltales" folder so both
    // versions can be installed and capture at the same time.
    const ROOT = "tidaltales-comments";
    const downloads = new Map();
    // Downloads run one at a time per lane. The extension's own text files
    // (a job's report and comments) have their own lane: behind a job's
    // hundreds of queued videos they would hold up the job itself.
    const queues = { media: Promise.resolve(), text: Promise.resolve() };

    function segment(value, fallback) {
        let clean = String(value == null ? "" : value)
            .normalize("NFKC")
            .replace(/[\\/\u0000-\u001f\u007f:*?"<>|]/g, "_")
            .replace(/^\.+|\.+$/g, "")
            .replace(/\s+/g, " ")
            .trim();
        if (!clean || clean === "." || clean === "..") clean = fallback;
        return clean.slice(0, 120).replace(/^\.+|\.+$/g, "").trim() || fallback;
    }

    function firstUrl(value) {
        if (typeof value === "string") return value;
        if (!value || typeof value !== "object") return "";
        const list = value.urlList || value.url_list || value.urls;
        if (Array.isArray(list)) return list.find(url => typeof url === "string") || "";
        return firstUrl(value.url || value.uri);
    }

    function extension(url, fallback) {
        try {
            const match = new URL(url).pathname.match(/\.([a-zA-Z0-9]{2,5})$/);
            if (match && /^(?:jpe?g|png|webp|gif|mp4|mov|webm)$/i.test(match[1])) {
                return match[1].toLowerCase().replace("jpeg", "jpg");
            }
        } catch (_) { /* use the media default */ }
        return fallback;
    }

    // Files for one TikTok item: its raw JSON, then the video (or the images
    // of a photo post) and the cover, below tiktok/<username>/<id>.
    function plan(row) {
        const data = row && row.data && typeof row.data === "object" ? row.data : {};
        const author = data.author;
        const username = segment(author && typeof author === "object" ? (author.uniqueId || author.unique_id || author.nickname) : author, "unknown");
        const id = segment(data.id || data.aweme_id, "unknown");
        const base = `${ROOT}/tiktok/${username}/${id}`;
        const result = [{ filename: `${base}.json`, type: "metadata", data: data }];

        const video = firstUrl(data.video && (data.video.playAddr || data.video.downloadAddr || data.video.play_addr || data.video.download_addr)) ||
            firstUrl(data.playAddr || data.downloadAddr || data.video_url);
        if (video) result.push({ filename: `${base}.${extension(video, "mp4")}`, type: "video", url: video });

        const images = data.imagePost && (data.imagePost.images || data.imagePost.imageList) || data.images;
        if (Array.isArray(images)) {
            images.forEach((image, index) => {
                const url = firstUrl(image && (image.displayImage || image.imageURL || image.imageUrl || image));
                if (url) result.push({ filename: `${base}_${index + 1}.${extension(url, "jpg")}`, type: "image", url: url });
            });
        }

        const cover = !video ? "" : firstUrl(data.video && (data.video.cover || data.video.originCover || data.video.dynamicCover));
        if (cover) result.push({ filename: `${base}_cover.${extension(cover, "jpg")}`, type: "image", url: cover });
        if (!video && !(Array.isArray(images) && images.length)) {
            result.push({ filename: `${base}.mp4`, type: "video", missing: true, error: "Video URL is missing from the captured metadata" });
        }
        // TikTok's CDN requires the browsing origin even when the signed URL
        // and session cookies are valid. Use only the origin, never a user's
        // page path/query, and keep it off metadata.
        for (const task of result) {
            if (task.url) task.headers = [{name: "Referer", value: "https://www.tiktok.com/"}];
        }
        return result;
    }

    function isErrorDocument(item) {
        const mime = String(item && item.mime || "").split(";")[0].trim().toLowerCase();
        return ["text/html", "application/xhtml+xml", "application/json", "text/plain"].includes(mime);
    }

    function exactFilename(download, filename) {
        const actual = String(download && download.filename || "").replace(/\\/g, "/");
        const wanted = filename.replace(/\\/g, "/");
        return actual === wanted || actual.endsWith(`/${wanted}`);
    }

    async function alreadyDownloaded(filename) {
        const matches = await browser.downloads.search({ query: [filename], state: "complete" });
        return matches.some(item => exactFilename(item, filename) && item.exists === true && item.state === "complete" && !isErrorDocument(item));
    }

    function waitForDownload(id, timeoutMs) {
        return new Promise(resolve => {
            let done = false;
            let timer;
            const finish = result => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                if (browser.downloads.onChanged && browser.downloads.onChanged.removeListener) {
                    browser.downloads.onChanged.removeListener(change);
                }
                resolve(result);
            };
            const change = delta => {
                if (delta.id !== id || !delta.state) return;
                if (delta.state.current === "complete") finish({ status: "complete" });
                if (delta.state.current === "interrupted") finish({ status: "interrupted", error: delta.error && delta.error.current || "Download interrupted" });
            };
            if (browser.downloads.onChanged && browser.downloads.onChanged.addListener) {
                browser.downloads.onChanged.addListener(change);
            }
            timer = setTimeout(() => finish({ status: "timeout", error: "Download did not finish before the timeout" }), timeoutMs);
            browser.downloads.search({ id: id }).then(items => {
                const item = items[0];
                if (item && item.state === "complete") finish({ status: "complete" });
                else if (item && item.state === "interrupted") finish({ status: "interrupted", error: item.error || "Download interrupted" });
            }).catch(() => {});
        });
    }

    async function download(task) {
        let objectUrl = null;
        try {
            if (task.missing) {
                return { filename: task.filename, type: task.type, status: "missing", error: task.error };
            }
            // Metadata is deliberately refreshed: collectors can first see a partial
            // item and enrich that same item after a later response arrives.
            if (task.type !== "metadata" && await alreadyDownloaded(task.filename)) {
                return { filename: task.filename, type: task.type, status: "exists" };
            }
            if (task.type === "metadata") {
                const text = task.text != null ? task.text : JSON.stringify(task.data, null, 2);
                objectUrl = URL.createObjectURL(new Blob([text], { type: "application/json" }));
            } else {
                let parsed;
                try { parsed = new URL(task.url); } catch (_) { parsed = null; }
                if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
                    throw new Error("Media URL must use HTTP or HTTPS");
                }
            }
            const id = await browser.downloads.download({
                url: objectUrl || task.url,
                filename: task.filename,
                conflictAction: "overwrite",
                saveAs: false,
                ...(task.headers ? {headers: task.headers} : {})
            });
            const terminal = await waitForDownload(id, root.TIDAL_DOWNLOAD_TIMEOUT_MS || 120000);
            if (terminal.status === "timeout" && browser.downloads.cancel) {
                try { await browser.downloads.cancel(id); } catch (_) { /* already terminal */ }
            }
            if (terminal.status === "complete" && task.type !== "metadata") {
                // A completed transfer can still be a CDN error document.
                // Accept binary/unspecified MIME types used by legitimate CDNs.
                const [item] = await browser.downloads.search({id});
                if (isErrorDocument(item)) {
                    terminal.status = "error";
                    terminal.error = `Server returned ${item.mime} instead of media; revisit the post to retry`;
                }
            }
            return Object.assign({ filename: task.filename, type: task.type }, terminal);
        } catch (error) {
            return { filename: task.filename, type: task.type, status: "error", error: error && error.message || String(error) };
        } finally {
            if (objectUrl) URL.revokeObjectURL(objectUrl);
        }
    }

    function schedule(task, lane = "media") {
        // Never coalesce metadata revisions; the global queue still serializes them.
        if (task.type !== "metadata" && downloads.has(task.filename)) return downloads.get(task.filename);
        const pending = queues[lane].then(() => download(task), () => download(task));
        queues[lane] = pending.catch(() => {});
        if (task.type !== "metadata") {
            downloads.set(task.filename, pending);
            pending.finally(() => downloads.delete(task.filename));
        }
        return pending;
    }

    async function save(row) {
        const local_files = await Promise.all(plan(row).map(task => schedule(task)));
        const ok = local_files.filter(file => file.status === "complete" || file.status === "exists").length;
        let download_status = "failed";
        if (ok === local_files.length) download_status = "complete";
        else if (ok > 0) download_status = "partial";
        return { local_files: local_files, download_status: download_status };
    }

    // A text file of the extension's own (e.g. a job's comments), written
    // like metadata, overwriting older copies, in the text lane.
    function saveText(filename, text) {
        return schedule({ filename: filename, type: "metadata", text: text }, "text");
    }

    root.tidalStorage = { save: save, plan: plan, saveText: saveText };
})(typeof window !== "undefined" ? window : globalThis);
