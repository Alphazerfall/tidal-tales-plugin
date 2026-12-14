const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadPopup(overrides = {}) {
    // The popup page loads js/exports.js before popup.js.
    const source = ['js/exports.js', 'popup/popup.js'].map(file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')).join('\n');
    const context = {
        console,
        document: { addEventListener() {} },
        setTimeout() {},
        URL,
        Blob,
        ...overrides
    };
    vm.createContext(context);
    vm.runInContext(`${source}\nthis.popupExports = {contentType, fileDetails, toExportRow, escapeCSV, renderCaptureSettings, saveCaptureSettings, toApifyComment, commentsForExport, loaderSummary, mediaSummary, seminarComments, hashtagCandidates, batchSummary, commentThreads, commentTimeline, topCommenters};`, context);
    return context.popupExports;
}

test('exports only recorded local files as actual paths', () => {
    const { toExportRow } = loadPopup();
    const row = toExportRow({
        id: 7,
        item_id: '42',
        source_platform: 'tiktok.com',
        source_platform_url: 'https://www.tiktok.com/@alice/video/42',
        timestamp_collected: 1700000000000,
        download_status: 'partial',
        local_files: [
            { filename: 'tidaltales/tiktok/alice/42.json', type: 'metadata', status: 'complete' },
            { filename: 'tidaltales/tiktok/alice/42.mp4', type: 'video', status: 'interrupted', error: 'NETWORK_FAILED' }
        ],
        data: { id: '42', _tt_type: 'video', author: { uniqueId: 'alice' }, desc: 'hello' }
    });
    assert.equal(row.Platform, 'TikTok');
    assert.equal(row['Content Type'], 'TikTok video');
    assert.equal(row['JSON Paths'], 'tidaltales/tiktok/alice/42.json');
    assert.equal(row['Video Paths'], '');
    assert.equal(row['Download Errors'], 'tidaltales/tiktok/alice/42.mp4: NETWORK_FAILED');
    assert.equal(row.Permalink, 'https://www.tiktok.com/@alice/video/42');
    assert.equal(row.Caption, 'hello');
});

test('escapes CSV formulas, quotes and newlines', () => {
    const { escapeCSV } = loadPopup();
    assert.equal(escapeCSV('=SUM(1,2)\n"x"'), '"\'=SUM(1,2)\n""x"""');
});

function controlHarness(setCaptureSettings) {
    const elements = new Map();
    const document = {addEventListener(){},getElementById(id){
        if (!elements.has(id)) elements.set(id,{classList:{toggle(){}},textContent:'',disabled:false,checked:false});
        return elements.get(id);
    }};
    const popup = loadPopup({document,browser:{extension:{getBackgroundPage:()=>({zeeschuimer:{setCaptureSettings}})}}});
    return {popup,elements};
}
const allModules = {tiktok:true,comments:true};

test('pause preserves individual switch choices and resume action', () => {
    const {popup,elements}=controlHarness();
    popup.renderCaptureSettings({paused:true,modules:{...allModules,comments:false}});
    assert.equal(elements.get('capture-state').textContent,'Paused');
    assert.equal(elements.get('pause-capture').title,'Resume capture');
    assert.equal(elements.get('capture-comments').checked,false);
    assert.equal(elements.get('capture-tiktok').checked,true);
    popup.renderCaptureSettings({paused:false,modules:{tiktok:false,comments:false}});
    assert.equal(elements.get('capture-state').textContent,'All off');
    assert.equal(elements.get('pause-capture').disabled,true);
});

test('failed settings save restores confirmed settings and reports failure',async()=>{
    const {popup,elements}=controlHarness(async()=>{throw new Error('Disk unavailable');});
    popup.renderCaptureSettings({paused:false,modules:{...allModules}});
    await popup.saveCaptureSettings({modules:{tiktok:false}});
    assert.equal(elements.get('capture-tiktok').checked,true);
    assert.equal(elements.get('capture-tiktok').disabled,false);
    assert.equal(elements.get('status').textContent,'Disk unavailable');
});

test('capture switches are locked until their change is persisted',async()=>{
    let resolve;
    const {popup,elements}=controlHarness(()=>new Promise(r=>{resolve=r;}));
    popup.renderCaptureSettings({paused:false,modules:{...allModules}});
    const pending=popup.saveCaptureSettings({modules:{comments:false}});
    assert.equal(elements.get('capture-comments').disabled,true);
    resolve({paused:false,modules:{...allModules,comments:false}});
    await pending;
    assert.equal(elements.get('capture-comments').checked,false);
    assert.equal(elements.get('capture-comments').disabled,false);
});

test('maps raw TikTok comments to the Apify comments dataset shape', () => {
    const {toApifyComment} = loadPopup();
    const item = {source_platform:'tiktok.com', source_platform_url:'https://www.tiktok.com/@alice/video/700',
        data:{_tt_type:'comment', cid:'5', text:'hi @bob!', create_time:1700000000, digg_count:3,
            reply_comment_total:2, reply_id:'0', aweme_id:'700', is_author_digged:true, author_pin:false,
            user:{uid:'11', unique_id:'carol', avatar_thumb:{url_list:['https://cdn.test/a.jpg']}},
            text_extra:[{start:3, end:7, user_id:'12', sec_uid:'s12'}, {start:0, end:2, hashtag_name:'x'}]}};
    const exported = JSON.parse(JSON.stringify(toApifyComment(item)));
    const {_tt_type, ...raw} = item.data;
    assert.deepEqual(exported.raw, raw);
    delete exported.raw;
    assert.deepEqual(exported, {
        cid:'5', text:'hi @bob!', createTime:1700000000, createTimeISO:'2023-11-14T22:13:20.000Z',
        diggCount:3, replyCommentTotal:2, uid:'11', uniqueId:'carol', repliesToId:null,
        avatarThumbnail:'https://cdn.test/a.jpg', likedByAuthor:true, pinnedByAuthor:false,
        mentions:['@bob'], detailedMentions:[{id:'12', name:'bob', profileUrl:'https://www.tiktok.com/@bob', secUid:'s12'}],
        images:[], sticker:null, videoWebUrl:'https://www.tiktok.com/@alice/video/700',
        submittedVideoUrl:'https://www.tiktok.com/@alice/video/700', input:'https://www.tiktok.com/@alice/video/700'
    });
});

test('comment export keeps the latest observation, links replies, and tolerates missing fields', () => {
    const {commentsForExport} = loadPopup();
    const comment = (cid, collected, extra) => ({item_id:cid, timestamp_collected:collected, source_platform:'tiktok.com',
        source_platform_url:'https://www.tiktok.com/foryou', data:{_tt_type:'comment', cid, aweme_id:'700', ...extra}});
    const result = commentsForExport([
        comment('1', 1, {digg_count:1}), comment('1', 2, {digg_count:9}),
        comment('2', 1, {reply_id:'1', user:null, create_time:'bad'}),
        {item_id:'700', source_platform:'tiktok.com', data:{_tt_type:'video', id:'700', author:{uniqueId:'alice'}}},
    ]);
    assert.deepEqual(JSON.parse(JSON.stringify(result.map(c => [c.cid, c.diggCount, c.repliesToId]))), [['1', 9, null], ['2', null, '1']]);
    assert.equal(result[0].videoWebUrl, 'https://www.tiktok.com/@alice/video/700');
    assert.deepEqual([result[1].uid, result[1].createTime, result[1].createTimeISO], [null, null, null]);
});

test('exports TikTok stickers from cmt_sticker_struct', () => {
    const {toApifyComment} = loadPopup();
    const comment = toApifyComment({data:{_tt_type:'comment', cid:'1', text:'', cmt_sticker_struct:{
        id:'9', sticker_type:14,
        static_url:{high_resolution_url:{url_list:['https://cdn.test/s.png'], width:150, height:144}},
        animated_url:{high_resolution_url:{url_list:['https://cdn.test/s.gif'], width:150, height:144}}
    }}});
    assert.deepEqual(JSON.parse(JSON.stringify(comment.sticker)),
        {id:'9', url:'https://cdn.test/s.png', animatedUrl:'https://cdn.test/s.gif', width:150, height:144});
});

test('comment viewer threads replies under their parent and keeps only https media', () => {
    const {commentThreads} = loadPopup();
    const row = (cid, extra) => ({item_id: cid, source_platform: 'tiktok.com', timestamp_collected: 1,
        data: {_tt_type: 'comment', cid, aweme_id: '700', text: `t${cid}`, user: {unique_id: `u${cid}`}, ...extra}});
    const gif = {animated_url: {high_resolution_url: {url_list: ['https://cdn.test/a.gif']}}};
    const {threads, stats} = JSON.parse(JSON.stringify(commentThreads([
        row('1', {create_time: 10, digg_count: 5}), row('2', {reply_id: '1', create_time: 30}), row('3', {reply_id: '1', create_time: 20, cmt_sticker_struct: gif}),
        row('4', {reply_id: '99', create_time: 40, image_list: [{origin_url: {url_list: ['javascript:alert(1)']}}]})])));
    assert.deepEqual(threads.map(thread => [thread.id, thread.replies.map(reply => reply.id)]), [['1', ['3', '2']], ['4', []]]);
    assert.equal(threads[0].replies[0].gif, 'https://cdn.test/a.gif');
    assert.deepEqual(threads[1].images, []);
    assert.deepEqual(stats, {comments: 4, replies: 2, commenters: 4, gifs: 1, photos: 0, first: 10, last: 40});
});

test('comment timeline buckets by hour or day and keeps empty buckets; top commenters rank by count', () => {
    const {commentTimeline, topCommenters} = loadPopup();
    const hours = JSON.parse(JSON.stringify(commentTimeline([7200, 7300, 18000, NaN])));
    assert.deepEqual(hours, {unit: 3600, buckets: [{start: 7200, count: 2}, {start: 10800, count: 0}, {start: 14400, count: 0}, {start: 18000, count: 1}]});
    assert.equal(commentTimeline([0, 10 * 86400]).unit, 86400);
    assert.deepEqual(JSON.parse(JSON.stringify(commentTimeline([]))), {unit: null, buckets: []});
    assert.deepEqual(JSON.parse(JSON.stringify(topCommenters([{user: 'b'}, {user: 'a'}, {user: 'b'}, {user: null}, {user: 'a'}, {user: 'c'}], 2))),
        [{user: 'a', count: 2}, {user: 'b', count: 2}]);
});

test('loader summary reports progress, rate, and remaining time', () => {
    const {loaderSummary} = loadPopup();
    assert.equal(loaderSummary(null), null);
    const running = loaderSummary({state:'running', mode:'api', comments:300, replies:100, total:1300, saved:401,
        requests:12, retries:1, startedAt:0, now:120000});
    // The headline is what the popup shows large; the rest sits under Details.
    assert.equal(running.headline, '400 of ~1,300 comments');
    assert.equal(running.counts, 'Direct · 300 comments + 100 replies of ~1,300 (30%) · 401 saved');
    assert.equal(Math.round(running.fraction * 1000), 308);
    assert.equal(loaderSummary({state:'running', mode:'api', comments:1, replies:0, total:1, startedAt:0, now:1, pass:2}).counts,
        'Direct · 1 comments + 0 replies of ~1 (100%) · 0 saved · second pass');
    assert.equal(running.rate, '2 min 0 s · 200/min · 12 requests · 1 retries · ~4 min 30 s left');
    const done = loaderSummary({state:'done', mode:'scroll', comments:40, replies:0, requests:0, startedAt:0, endedAt:30000, now:90000});
    assert.equal(done.counts, 'Scrolling · 40 comments + 0 replies');
    assert.equal(done.fraction, null);
    assert.equal(done.rate, '30 s · 80/min · 0 requests');
});

test('option switches render from settings', () => {
    const {popup,elements}=controlHarness();
    popup.renderCaptureSettings({paused:false,modules:{...allModules},options:{openVideoOnly:true,autoLoadComments:false}});
    assert.equal(elements.get('option-openVideoOnly').checked,true);
    assert.equal(elements.get('option-autoLoadComments').checked,false);
});

test('seminar comments.jsonl records match the corpus schema', () => {
    const {seminarComments} = loadPopup();
    const comment = (cid, extra) => ({item_id:cid, timestamp_collected:1765202400123, source_platform:'tiktok.com',
        data:{_tt_type:'comment', cid, aweme_id:'700', reply_id:'0', text:'hi', create_time:1762194130,
            digg_count:12, reply_comment_total:3, user:{unique_id:'bob'}, ...extra}});
    const {records, skipped} = seminarComments([
        comment('1'), comment('2', {reply_id:'1', reply_comment_total:undefined, digg_count:null}),
        comment('x'), comment('3', {aweme_id:undefined}),
        {item_id:'700', source_platform:'tiktok.com', data:{_tt_type:'video', id:'700'}},
    ], 'run-1');
    assert.equal(skipped, 2);
    assert.deepEqual(JSON.parse(JSON.stringify(records)), [
        {record_type:'tiktok_comment', schema_version:1, post_id:'700', comment_id:'1', parent_comment_id:null,
            text:'hi', username:'bob', created:'2025-11-03T18:22:10Z', likes:12, reply_count:3,
            run_id:'run-1', retrieved_at:'2025-12-08T14:00:00Z'},
        {record_type:'tiktok_comment', schema_version:1, post_id:'700', comment_id:'2', parent_comment_id:'1',
            text:'hi', username:'bob', created:'2025-11-03T18:22:10Z', likes:0, reply_count:0,
            run_id:'run-1', retrieved_at:'2025-12-08T14:00:00Z'}
    ]);
});

test('hashtag candidates merge hashtags per video and keep the TikTok item', () => {
    const {hashtagCandidates} = loadPopup();
    const row = (id, tag, ts, extra = {}) => ({item_id:id, candidate_hashtag:tag, timestamp_collected:ts,
        source_platform:'tiktok.com', download_status:'not_applicable', data:{_tt_type:'video', id, desc:`v${ts}`, ...extra}});
    const items = [row('1', 'afd', 1765202400000), row('1', 'cdu', 1765202460000), row('2', 'afd', 1765202400000),
        {item_id:'c', source_platform:'tiktok.com', download_status:'not_applicable', data:{_tt_type:'comment', cid:'c'}},
        {item_id:'3', source_platform:'tiktok.com', download_status:'complete', data:{_tt_type:'video', id:'3'}}];
    const result = JSON.parse(JSON.stringify(hashtagCandidates(items)));
    assert.deepEqual(result.map(r => [r.post_id, r.matched_hashtags, r.post.desc, r.post._tt_type]),
        [['1', ['afd', 'cdu'], 'v1765202460000', undefined], ['2', ['afd'], 'v1765202400000', undefined]]);
    assert.deepEqual([result[0].first_collected_at, result[0].last_collected_at], ['2025-12-08T14:00:00Z', '2025-12-08T14:01:00Z']);
});

test('loader summary describes a hashtag run', () => {
    const {loaderSummary} = loadPopup();
    const summary = loaderSummary({state:'running', job:'hashtag', hashtag:'bundestag', mode:'api', videos:300, total:120000,
        saved:300, requests:10, startedAt:0, now:60000});
    assert.equal(summary.counts, 'Direct · 300 videos for #bundestag (TikTok count ~120,000) · 300 saved');
    assert.equal(summary.rate, '1 min 0 s · 300/min · 10 requests');
});

test('time left uses the loader\'s recent pace, not the average since the start', () => {
    const {loaderSummary} = loadPopup();
    // 6,000 in 10 min is 600/min on average; the last minutes ran at 200/min.
    const summary = loaderSummary({state:'running', mode:'api', comments:2000, replies:4000, total:10000, saved:6000,
        requests:500, startedAt:0, now:600000, recentPerMinute:200});
    assert.equal(summary.rate, '10 min 0 s · 200/min · 500 requests · ~20 min 0 s left');
});

test('the second pass says what it does instead of a time left', () => {
    const {loaderSummary} = loadPopup();
    const summary = loaderSummary({state:'running', mode:'api', pass:2, comments:28443, replies:5968, total:62100,
        requests:2255, startedAt:0, now:2040000, recentPerMinute:0});
    assert.equal(summary.rate, '34 min 0 s · 0/min · 2,255 requests · second pass: re-reading the list for comments the first pass missed');
});

test('batch summary shows progress, pace, and waiting time', () => {
    const {batchSummary} = loadPopup();
    assert.equal(batchSummary(null), null);
    const summary = batchSummary({state:'running', total:300, done:12, failed:2, pending:286, current:'7312',
        averageMs:100000, waitUntil:120000, now:60000, message:'TikTok is limiting requests; waiting before retrying.'});
    assert.equal(summary.progress, 'Running · 12 / 300 done · 2 failed · now 7312');
    assert.equal(summary.detail, '1 min 40 s per video · ~7 h 56 min left · waiting 1 min 0 s · TikTok is limiting requests; waiting before retrying.');
});

test('media summary says whether the open video and its files were saved', () => {
    const {mediaSummary} = loadPopup();
    assert.equal(mediaSummary(null, true), 'Video not captured yet.');
    assert.equal(mediaSummary(null, false), 'Collecting videos is off (Settings).');
    assert.equal(mediaSummary({status: 'pending', files: []}, true), 'Video captured · downloading its files…');
    const files = [{type: 'metadata', status: 'complete'}, {type: 'video', status: 'complete'}, {type: 'image', status: 'exists'}];
    assert.equal(mediaSummary({status: 'complete', files}, true), 'Video saved: metadata, video file, image.');
    files[1] = {type: 'video', status: 'error', error: 'Server returned text/html instead of media'};
    assert.equal(mediaSummary({status: 'partial', files}, true),
        'Video captured, 2 of 3 files saved. Not saved: video file (Server returned text/html instead of media).');
});
