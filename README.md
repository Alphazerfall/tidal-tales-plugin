# 💾 Tidal Tales Comments — Local TikTok Video and Comment Capture for Firefox
[![DOI](https://zenodo.org/badge/668640065.svg)](https://zenodo.org/doi/10.5281/zenodo.13383205)
[![arXiv](https://img.shields.io/static/v1?message=arXiv:2409.01880&logo=arxiv&labelColor=B31B1B&color=B31B1B&logoColor=white&label=%20
)](https://doi.org/10.48550/arXiv.2409.01880)

<p align="center"><img alt="A screenshot of Tidal Tales Plugin Pop Up" width="50%" src="images/example_screenshot.png"></p>

The Tidal Tales Plugin is a modified version of the original [Zeeschuimer project](https://github.com/digitalmethodsinitiative/zeeschuimer) designed to capture Instagram Stories, posts, Reels and TikTok videos. This variant (Tidal Tales Comments) captures TikTok videos and comments only; since 2.7 it has no Instagram permission, and since 2.8 no Instagram code. The project is based on the research and work done by Stijn Peeters for the [Digital Methods Initiative](https://digitalmethods.net).

## About this variant

**Tidal Tales Comments** is a variant of the Tidal Tales Plugin that adds TikTok comment capture. It has its own extension ID, name, orange icon, and download folder (`Downloads/tidaltales-comments/`), so it can be installed alongside the original plugin. Each extension keeps its own database. If both are active, both capture the same browsing and download the same media into their own folders; turn off the overlapping switches in one of them to avoid duplicate downloads.

This variant has no signed release. Load it as a temporary add-on (see [Development](#development)), or sign it yourself, for example as an unlisted add-on with [`web-ext sign`](https://extensionworkshop.com/documentation/develop/web-ext-command-reference/#web-ext-sign) and your own addons.mozilla.org API key. The release links below install the original plugin.

## Usage

[Download the latest version of the Tidal Tales Plugin](https://github.com/michaelachmann/tidal-tales-plugin/releases/latest) and install the extension using [Firefox](https://www.mozilla.org/en-GB/firefox/):

1. Under **Assets**, download the signed `.xpi` file. The current release is **2.1.0**: [tidal-tales-plugin-2.1.0.xpi](https://github.com/michaelachmann/tidal-tales-plugin/releases/download/v2.1.0/tidal-tales-plugin-2.1.0.xpi). The source-code ZIP and TAR.GZ downloads are not installers.
2. In Firefox, open `about:addons`, click the gear icon, and choose **Install Add-on From File…**.
3. Select the downloaded `.xpi` file and confirm the installation and requested permissions. Installing a newer release with the same extension ID updates the existing installation; you do not need to remove it first.

Once the plugin is installed, browse TikTok videos. The media files and metadata are downloaded while browsing and stored in your downloads location. Under *More exports & data*, *Videos (CSV)* saves a CSV file with all video metadata in your download location. The CSV file includes file paths relative to your Downloads directory, download outcomes, platform, and content type. Only completed or previously verified downloads appear as saved media paths. Since 2.8 the CSV reads TikTok fields only and no longer has the `Expiration` and `Legacy Expected … Path` columns; Instagram records from earlier versions are exported as `Unknown` rows with their raw JSON.


### Capture controls

The popup puts the open TikTok page first: its comment progress (or, on a hashtag page, its candidate videos) with one button, then the collection's counts and **Export comments.jsonl**. Everything else is one line each at the bottom: **Collection run**, **Settings** (the switches for collecting TikTok **videos** (and photo posts) and **comments**, both on by default, and the options below) and **More exports & data**. Your choices are saved across extension reloads and browser restarts. The **Capturing** toggle in the header pauses all capture without changing those choices and resumes it. Queued downloads continue after pausing or disabling a module. Reload a social-media page after resuming if its content was already loaded while capture was off.

The collection line counts videos and comments in the database, including records captured before a switch was turned off; below it the popup mentions only saved, pending or unverified media and records needing attention. **Videos (CSV)** exports every video in the collection, including those from disabled modules. Comments are exported separately (see below). **More exports & data → Clear metadata** removes database records after confirmation, while preserving downloaded files and capture preferences.

### TikTok comments

By default, this variant focuses on the TikTok video you have open:

- **Comments** (on): records TikTok comments and replies.
- **Only the open video** (on): TikTok videos and comments are captured only for the video in the address bar (`tiktok.com/@user/video/…` or `/photo/…`). Feeds, profile grids, suggested videos, and preloaded videos are skipped. Turn it off to capture every TikTok video your browser loads, as the original plugin does.
- **Auto-load comments** (on): opening a video page starts the comment loader automatically. Turn it off to start it manually with **Load all comments** in the popup.
- **Direct requests** (on): the loader requests the comment pages directly, without cookies (see below). Turn it off to scroll the comment list and expand reply threads instead (hashtag pages are always scrolled), so TikTok's page sends its own requests, which the plugin captures; slower, but independent of TikTok's endpoints. Version 2.6 renamed this setting, so an earlier "off" does not carry over.

With **Direct requests** on, the loader first requests the open video's metadata and then all of its comments from the same internal endpoints TikTok's website uses (the video's public page, then `/api/comment/list/` and `/api/comment/list/reply/`), 50 per request with a 0.3–0.7 s random pause. The plugin's background requests the video page with your browser's cookies, like opening it (its video URLs only download with the `tt_chain_token` cookie its response sets), and sends the comment requests **without cookies** and with only `aid=1988` plus the video, cursor and page size: TikTok answers such anonymous requests, but sends an empty response to unsigned requests that carry the browser's TikTok cookies. So the requests are not tied to your TikTok account, and being logged in makes no difference. This is not TikTok's Research API and needs no account or key. Each loaded page is handed straight to the plugin's database. If TikTok refuses a request, the status line shows TikTok's answer (an HTTP error, an empty response or an error code) and the loader falls back to scrolling the comment list and expanding reply threads at a human pace, so TikTok's page sends its own requests; that mode depends on TikTok's page markup (selectors are at the top of `content/comment-loader.js`).

The loader reads the video's comment count (from TikTok's video data, or the count shown on the page) and uses it as its target. TikTok's count includes replies. TikTok sometimes marks a page in the middle of the comment list as the last one (seen on a 62k-comment video at position 300), and can even send an empty page that way with full pages after it (seen on a 15.7k-comment video at position 450), so the list counts as finished only at a page without comments at or past TikTok's total, its last position. Holes of filtered comments cost a request per 50 positions. If the first pass ends below 98 % of it, the loader makes a second pass: it reads the comment list again from the top and reloads every reply thread that returned fewer replies than TikTok announced. Comments are counted by ID, so nothing is counted twice. If a gap remains, the final message reports the coverage, for example "Loaded 1,250 of 1,308 (95 %)"; the rest are usually comments TikTok counts but no longer serves (deleted, hidden or filtered). A manual run with **Max comments** or without replies skips the second pass. Reply threads load three at a time, while the next page of the comment list loads: most threads further down the list hold only a few replies but each costs a request, so one at a time slows to about 6 comments per request. A refusal pauses all of them (the shared cool-down below). The loader remembers, per video, which reply threads it read to their end; a later run of the video skips them, also when TikTok served fewer replies than it announces (it filters some), so a restart resumes quickly instead of asking those threads again. It also remembers how far down the comment list it got and continues there; TikTok re-ranks comments over time, so if comments are still missing at the end, the second pass reads the list again from the top. **Clear metadata** forgets both together with the comments.

The popup shows, for the open video, whether the video itself was captured and which of its files (metadata, video file, images) were saved, with the reason when one failed. Below that, the loader's progress for the open tab: large, comments and replies loaded of TikTok's count with a progress bar. While it runs, the line below the bar shows elapsed time, comments per minute over the last five minutes (the average since the start, until five minutes have passed), requests, retries and the estimated time left at that pace, plus a warning while a refused request waits for its retry; when it ends, the run's message. Under **Details**: the method (**Direct** or **Scrolling**), comments and replies loaded, TikTok's count with the share collected, how many items the database stored (**saved**; this includes the video, so it can be slightly higher than the loaded count; a value far below it means capture is not working), and whether the second pass is running. During the second pass, the line below the bar says so instead of a time left: it re-reads the list from the top, so few comments are new.

A collection run has its own progress bar of videos processed.

For a manual run you can set **Max comments** (top-level comments, approximate) or untick **Replies** under **Settings**; automatic runs load everything. Loading continues if the popup closes; press **Stop** to end early. With **Direct requests** on, the loader runs in the add-on's background rather than inside the TikTok tab, because Firefox slows down timers in background tabs (measured: about 3 s per request there). A run you start with **Load all comments** goes on until it is done, even if TikTok moves the tab on to the next video or you close the tab; the dashboard's card for the video shows its progress. A run that auto-load started stops when its tab opens another video (which, with auto-load on, starts that video) or closes. With Direct requests off, the loader scrolls the page in the tab, so the tab has to stay on the video. If TikTok stops answering (a rate limit or captcha), the loader retries twice and then stops with a message; wait a while and start again. When a loader that scrolls a page (a hashtag search, or comments with Direct requests off) finds a captcha in its tab, it waits instead of giving up: the toolbar icon shows a red **!**, the popup and the dashboard say so, and **Show the captcha** on the dashboard switches to the tab. Solve it there and loading continues by itself. The add-on only detects captchas (any shown element whose id or class contains "captcha"); it never solves them. Faster collection means more requests from your account, so avoid running many videos in parallel.

**Comments, Apify format (JSON)** saves `tidaltales-comments_comments_<timestamp>.json`, an array with one record per comment in the dataset format of Apify's [TikTok Comments Scraper](https://apify.com/clockworks/tiktok-comments-scraper) (`cid`, `text`, `createTime`, `createTimeISO`, `diggCount`, `replyCommentTotal`, `uid`, `uniqueId`, `repliesToId`, `avatarThumbnail`, `likedByAuthor`, `pinnedByAuthor`, `mentions`, `detailedMentions`, `images`, `sticker`, `videoWebUrl`, `submittedVideoUrl`, `input`). Each record also has a `raw` field with the complete comment as TikTok sent it, so fields outside Apify's format (for example the commenter's nickname or region) are kept. Replies have `repliesToId` set to their parent comment. `submittedVideoUrl` and `input` are the page the comment was captured on. Stickers and GIFs come from TikTok's `cmt_sticker_struct` (`sticker.url` is the still image, `sticker.animatedUrl` the animation; GIFs have `raw.cmt_sticker_struct.sticker_type` 14; before 2.16.1 both URLs were empty, but `raw` always held them). Photos attached to a comment are in `images`. Neither is downloaded; only their links are exported. Replies that TikTok embeds in their parent comment are exported as their own records, even if the reply thread was not loaded. If a comment was seen more than once, the most recent observation is exported. Comments are not written as individual files and are not part of the CSV export; avatar and image URLs are signed and expire.

### Dashboard

**Open dashboard** in the popup opens a full page for the whole workflow. **Find videos by hashtag** opens TikTok's hashtag page in a background tab and scrolls it (the same as **Collect hashtag videos** on a tag page); the videos it lists appear as cards with their thumbnail, author, date, caption, views and TikTok's comment count. **Show** switches between each hashtag's candidates, the current run and all stored videos; **Sort** keeps **TikTok's order** (for a hashtag, the order its page listed the videos, i.e. TikTok's relevance ranking) or orders them by comments, views or date. Select videos (or **Select all shown**); a bar at the bottom shows how many are selected. Give the run a name and click **Collect comments**: this loads and starts a collection run, as under **Collection run** in the popup. The header shows the totals (videos, comments, hashtag candidates). Every card shows its progress live: comments collected and their share of TikTok's count (each comment is stored once), whether the video file was saved, its state in the run (queued, loading, done, failed, skipped) and, once the run has handled it, why it ended (for example how much of TikTok's count TikTok returned). Clicking a card's thumbnail opens its detail page; **Open on TikTok** opens the video on TikTok. The run panel shows the run's progress with **Pause**/**Resume** and **Open run folder**. Thumbnails load from TikTok's image servers, as when browsing; their links expire after a while, and an expired one shows a grey box. Firefox throttles background tabs, so if a hashtag search stops early, **Show the TikTok tab** and search again. Cards show the whole cover, uncropped. The dashboard reads the local database only; nothing is uploaded.

The **detail page** plays the video and lists its comments. The video is fetched from TikTok when the page opens, with your TikTok cookies and TikTok as referrer, as when it plays on TikTok (TikTok's embeddable player refuses extension pages, and extension pages may not open the downloaded file); a stored video link expires after about two days, and the page then fetches the video's TikTok page once for a new one. It needs the video to still be online. The page also shows why the last run ended for the video. Comments: threads sorted by likes, replies, newest or oldest, with replies under their comment (click **N replies collected** to open them; a reply whose parent was not collected is listed on its own). The header counts comments, replies, commenters, GIFs and photos. **Comments over time** shows comments per UTC hour (if they span up to three days), day (up to 120 days) or 7 days, with the busiest one labelled; hover or use the arrow keys for each value, **Show as table** lists them all, and clicking a column limits the list to it (click the chip above the list to undo). **Most active commenters** ranks the ten who wrote the most comments and replies; clicking a name shows their comments. **Search** matches text or a name; `@name` matches that commenter exactly and comments mentioning them. **Only with GIF or photo** filters too. All filters combine and list matching comments and replies on their own, marking replies. GIFs and photos load from TikTok's servers like thumbnails; an expired link shows a placeholder. TikTok offers comment photos as HEIC, which Firefox cannot show, and as JPEG; the page uses the JPEG. Times are UTC, as in the exports. 100 threads are drawn at a time (**Show more**); loading 30,000 comments takes under a second.

### Hashtag sampling workflow

The plugin supports a three-step workflow for building a sample of TikTok videos from hashtags. Filtering and sampling happen in your analysis notebook, so the seed, filters and counts are documented in code.

1. **Collect candidates.** In the dashboard, **Find videos by hashtag**; or open a hashtag page (`tiktok.com/tag/<name>`), open the popup, and click **Collect hashtag videos**. The loader scrolls the hashtag page, so TikTok's page requests the video list itself (TikTok's hashtag endpoints answer the plugin's own unsigned requests with an empty body), and the plugin stores each listed video as a *hashtag candidate*: TikTok's metadata only, no media download, tagged with the hashtag. A video found under several hashtags keeps all of them. Repeat for every hashtag. TikTok ranks and caps these lists, so the number collected is usually far below TikTok's overall video count for the hashtag.
2. **Export and sample.** **Hashtag candidates** saves `candidates_<timestamp>.jsonl`, one line per unique video:
   ```json
   {"record_type": "tiktok_candidate", "post_id": "…", "matched_hashtags": ["afd", "cdu"],
    "first_collected_at": "…", "last_collected_at": "…", "post": { …TikTok's own item… }}
   ```
   `post` has TikTok's native fields (`id`, `desc`, `createTime`, `author.uniqueId`, `stats`, `textLanguage`, `challenges`, …). Filter and draw the sample in the notebook.
3. **Collect the sample.** Under **Collection run**, give the run a name (e.g. `afd-dez-2026`; without one, its start time names it) and paste the sampled videos, one per line, as URLs (`https://www.tiktok.com/@user/video/<id>`) or as bare video IDs. A bare ID takes its author from the database if the video was collected before (e.g. as a candidate), else the placeholder `_` (`/@_/video/<id>`); TikTok's API needs only the ID. Posts that TikTok marks as private, secret or friends-only, or whose author's account is private, are not collected: the batch lists them as skipped, and neither the video nor its comments are stored, also when browsing. Click **Load list**, then **Start batch**. With **Direct requests** on (the default), the batch opens no tab: it requests each video's details and comments directly, stores them as if captured on the video's page, and downloads the media (`<id>.json`, `<id>.mp4`, `<id>_cover.jpg` below `tidaltales-comments/tiktok/<username>/`). Whether TikTok's CDN serves the `.mp4` for these cookieless detail requests is not yet verified live; the CSV export shows failed media downloads. With Direct requests off, the batch opens each video in one background tab, which captures its metadata and media, and scrolls its comments. It pauses 4–8 s between videos. A refused request is retried at the same position after 2 s, 4 s, 30 s, 1, 2 and 5 minutes (any run, also in a tab), so a long video survives a temporary rate limit. If TikTok still refuses, the batch waits 10 minutes and retries the video, up to three times, then pauses. A video is stopped only after 15 minutes without progress, so very large videos (60k comments take over an hour) run to the end. A retry skips reply threads already stored, so a large video continues where it stopped (any run does this, also in a tab). After an HTTP 403 or 429 all direct requests (batch, tabs and auto-load) pause for 5 minutes. Deleted videos (TikTok's status 10204) and private ones are listed as skipped with their cause; other TikTok status codes, such as region blocks, are not mapped yet and appear in the video's message. The popup shows progress, time per video and time left, and the toolbar icon shows the processed count (`12/50`: orange while running, red when paused, `✓` when done); **Pause batch** / **Resume batch** continue where it stopped, also after a browser restart. Each run owns a folder, `Downloads/tidaltales-comments/runs/<name>/`, which fills as the run goes, without asking: `sample.txt` (the loaded list), `candidates.jsonl` (every hashtag candidate in the database, the sampling frame) and `run.json` when the list is loaded; `comments/<id>.jsonl` (that video's comments in the `comments.jsonl` format below, `run_id` `tidaltales-comments-<name>`) and `report.json` (per-video outcome: comments and replies loaded, whether the video was captured, skip reasons and messages) after each video; `comments.jsonl` (all of the run's comments) and the final `run.json` when it is done. `run.json` records the plugin version, times, the sample's hashtags, the capture settings and the pacing, for your methods section. **Open run folder** shows the folder. A temporary add-on can lose its database when Firefox closes, so these files are the run's backup. Reusing a name overwrites that run's files. If a save fails, the run's status says so. In scroll mode, background tabs are throttled by Firefox, so a batch runs somewhat slower when its tab is not visible.

**Export comments (comments.jsonl)** saves the comments in the seminar corpus format, one record per line:

```json
{"record_type": "tiktok_comment", "schema_version": 1, "post_id": "…", "comment_id": "…",
 "parent_comment_id": null, "text": "…", "username": "…", "created": "2026-11-03T18:22:10Z",
 "likes": 12, "reply_count": 0, "run_id": "tidaltales-comments-<timestamp>", "retrieved_at": "…"}
```

`parent_comment_id` is `null` for top-level comments and the parent's ID for replies; `run_id` identifies the export. Comments with missing or non-numeric IDs are skipped, and the popup reports how many. The export contains every comment in the plugin's database; filter by `post_id` if it also holds comments from outside the sample. Comments are personal data: check the legal basis for processing them with your supervisor and data protection office, and replace usernames with codes before analysis.

## Local files and capture limitations

Metadata and media stay on your computer; there is no 4CAT upload or other backend.

Files are written below your Firefox Downloads directory:

- Stories use `tidaltales-comments/<username>/<id>.json` and media beside it.
- Instagram records from versions before 2.7 used `tidaltales-comments/instagram/<username>/<id>.*`.
- TikTok uses `tidaltales-comments/tiktok/<username>/<id>.*`.
- The original plugin uses the same layout below `tidaltales/`.
- Carousel media have numbered suffixes. Each item has a raw JSON metadata file.

Capture follows data delivered during browsing, including items a platform loads in a batch; it is not proof that every item appeared on screen. Some previews omit video URLs or captions. Opening the individual post can provide richer metadata, which updates a matching capture. Media links can expire or downloads can fail; check the popup and CSV status rather than assuming every file saved. Downloads are queued to limit concurrent work. Keep Firefox running until they finish. Clearing the database keeps downloaded files and does not cancel queued downloads.

TikTok media downloads include `Referer: https://www.tiktok.com/`, which its CDN may require even for a valid signed video URL. Media responses identified as HTML or other error documents are reported as failures rather than completed videos. If a download fails, revisit the post to collect a fresh URL and retry.

The existing local database is retained; 2.9 adds indexes to it (built once when the add-on first starts) so the popup's counts no longer load every record. Videos are deduplicated within a navigation and platform; revisiting a video creates a new observation while reusing its media file, and the counts show each video once (saved if any visit saved it). A comment is stored once: a later capture (another visit, a resumed run) updates it with TikTok's newest counts. 2.14 removes the duplicate comment rows earlier versions stored, once, when the add-on first starts (keeping the newest copy of each); this can take a few seconds on a large collection. 2.16 drops an index that 2.11–2.15 used for the dashboard's per-video counts: walking it took 15 s on 36,000 comments and held up loading. Raw JSON files refresh when the item is captured again.

## Development

To try this checkout, open `about:debugging#/runtime/this-firefox` in Firefox, choose **Load Temporary Add-on**, and select this repository's `manifest.json`. Temporary installations are removed when Firefox restarts. For regular use, install the signed release described above.

### Checks

Run the dependency-free regression suite with Node.js:

```sh
node --test tests/*.test.cjs
```

These tests use synthetic platform responses and browser API mocks. They cover parser formats, local download outcomes, capture deduplication, navigation, CSV and comment export, and the comment loader's control loop; they do not replace checking live TikTok in Firefox. In particular, the comment loader's page selectors can only be verified on a live TikTok video page.

## Original Zeeschuimer

The original Zeeschuimer is a browser extension that monitors internet traffic while you are browsing a social media site and collects data about the items you see in a platform's web interface for later systematic analysis. It was primarily intended for researchers who wished to systematically study content on social media platforms that resist conventional scraping or API-based data collection. To learn more about the original Zeeschuimer project, see the original [GitHub repository](https://github.com/digitalmethodsinitiative/zeeschuimer).

## Modifications for Real-Time Data Capture

We removed the 4CAT backend by instantly downloading and saving ephemeral stories (metadata, images, and videos) directly to the local disk using only Firefox. This approach ensures that researchers only store their data on their local machine, avoiding concerns about server-based data protection and removing the need for any additional software.

## Future Work

This research software has been developed rapidly to meet the demands of an ongoing project, and while it may not be perfect, it effectively handles data locally using only Firefox. Since everything runs locally, there's no need for user management or additional backend services. Users are welcome to clone and modify the project to suit their own needs.

## License

The Tidal Tales plugin is licensed under the Mozilla Public License Version 2.0. Refer to the [LICENSE](LICENSE) file for more information.

## Credits

We acknowledges the research and development efforts by Stijn Peeters for the original Zeeschuimer project. The modifications made for implementing the real-time data capture mechanism were carried out by [Michael Achmann-Denkler](https://go.ur.de/michael-achmann) to support his PhD project and teaching at the University of Regensburg.

## Citation
```
Michael Achmann-Denkler. (2024). michaelachmann/tidal-tales-plugin: First Tidal Tales Release (v2.0.0). Zenodo. https://doi.org/10.5281/zenodo.13383206
```
