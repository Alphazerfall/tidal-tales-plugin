const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadPopup(overrides = {}) {
    const source = fs.readFileSync(path.join(__dirname, '..', 'popup', 'popup.js'), 'utf8');
    const context = {
        console,
        document: { addEventListener() {} },
        setTimeout() {},
        URL,
        Blob,
        ...overrides
    };
    vm.createContext(context);
    vm.runInContext(`${source}\nthis.popupExports = {contentType, fileDetails, toExportRow, escapeCSV, summarizeItems, renderCaptureSettings, saveCaptureSettings, toApifyComment, commentsForExport, loaderSummary, seminarComments, hashtagCandidates, batchSummary};`, context);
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
    assert.equal(row['Legacy Expected Video Path'], '');
});

test('keeps old story paths separate and marks them unverified', () => {
    const { toExportRow } = loadPopup();
    const row = toExportRow({
        item_id: '99',
        source_platform: 'instagram.com',
        data: {
            pk: '99', expiring_at: 1700000000, user: { username: 'alice' },
            video_versions: [{ url: 'https://cdn.test/video.mp4' }]
        }
    });
    assert.equal(row['Content Type'], 'Story');
    assert.equal(row['Video Paths'], '');
    assert.equal(row['Legacy Expected Video Path'], 'tidaltales/alice/99.mp4');
    assert.equal(row['Download Status'], 'unknown (legacy paths unverified)');
});

test('maps Graph Instagram metadata and builds a canonical post URL', () => {
    const { toExportRow } = loadPopup();
    const row = toExportRow({
        item_id: 'internal-id',
        source_platform: 'instagram.com',
        source_platform_url: 'https://www.instagram.com/alice/',
        data: {
            _tt_type: 'post', shortcode: 'ABC123', taken_at_timestamp: 1700000000,
            owner: { id: '7', username: 'alice', is_verified: true },
            edge_media_to_caption: { edges: [{ node: { text: 'Graph caption' } }] },
            edge_media_preview_like: { count: 11 }, edge_media_preview_comment: { count: 4 }
        }
    });
    assert.equal(row.Username, 'alice');
    assert.equal(row.Caption, 'Graph caption');
    assert.equal(row.Likes, 11);
    assert.equal(row.Comments, 4);
    assert.equal(row.Permalink, 'https://www.instagram.com/p/ABC123/');
    assert.equal(row['Source Page URL'], 'https://www.instagram.com/alice/');
});

test('escapes CSV formulas, quotes and newlines', () => {
    const { escapeCSV } = loadPopup();
    assert.equal(escapeCSV('=SUM(1,2)\n"x"'), '"\'=SUM(1,2)\n""x"""');
});

test('collection counts include disabled modules and separate download issues', () => {
    const {summarizeItems} = loadPopup();
    const summary = summarizeItems([
        {source_platform:'instagram.com',data:{_tt_type:'story'},download_status:'complete'},
        {source_platform:'instagram.com',data:{_tt_type:'reel'},download_status:'pending'},
        {source_platform:'tiktok.com',data:{_tt_type:'video'},download_status:'partial'},
        {source_platform:'tiktok.com',data:{_tt_type:'post'}},
        {source_platform:'tiktok.com',data:{_tt_type:'comment'},download_status:'not_applicable'},
    ]);
    assert.deepEqual(JSON.parse(JSON.stringify(summary)), {
        total:5,counts:{stories:1,posts:0,reels:1,tiktok:2,comments:1,candidates:0},downloads:{complete:1,pending:1,issues:1,unknown:1}
    });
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
const allModules = {stories:true,posts:true,reels:true,tiktok:true,comments:true};

test('pause preserves individual switch choices and resume action', () => {
    const {popup,elements}=controlHarness();
    popup.renderCaptureSettings({paused:true,modules:{...allModules,reels:false}});
    assert.equal(elements.get('capture-state').textContent,'Capture paused');
    assert.equal(elements.get('pause-capture').textContent,'Resume capture');
    assert.equal(elements.get('capture-reels').checked,false);
    assert.equal(elements.get('capture-stories').checked,true);
    popup.renderCaptureSettings({paused:false,modules:{stories:false,posts:false,reels:false,tiktok:false,comments:false}});
    assert.equal(elements.get('capture-state').textContent,'All modules off');
    assert.equal(elements.get('pause-capture').disabled,true);
    // A stale saved Instagram switch does not count as capturing.
    popup.renderCaptureSettings({paused:false,modules:{stories:true,posts:false,reels:false,tiktok:false,comments:false}});
    assert.equal(elements.get('capture-state').textContent,'All modules off');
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
    const pending=popup.saveCaptureSettings({modules:{reels:false}});
    assert.equal(elements.get('capture-reels').disabled,true);
    resolve({paused:false,modules:{...allModules,reels:false}});
    await pending;
    assert.equal(elements.get('capture-reels').checked,false);
    assert.equal(elements.get('capture-reels').disabled,false);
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
        id:9, static_url:{url_list:['https://cdn.test/s.png']}, animated_url:{url_list:['https://cdn.test/s.gif']}
    }}});
    assert.deepEqual(JSON.parse(JSON.stringify(comment.sticker)),
        {id:'9', url:'https://cdn.test/s.png', animatedUrl:'https://cdn.test/s.gif', width:null, height:null});
});

test('loader summary reports progress, rate, and remaining time', () => {
    const {loaderSummary} = loadPopup();
    assert.equal(loaderSummary(null), null);
    const running = loaderSummary({state:'running', mode:'api', comments:300, replies:100, total:1300, saved:401,
        requests:12, retries:1, startedAt:0, now:120000});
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
    const {hashtagCandidates, summarizeItems} = loadPopup();
    const row = (id, tag, ts, extra = {}) => ({item_id:id, candidate_hashtag:tag, timestamp_collected:ts,
        source_platform:'tiktok.com', download_status:'not_applicable', data:{_tt_type:'video', id, desc:`v${ts}`, ...extra}});
    const items = [row('1', 'afd', 1765202400000), row('1', 'cdu', 1765202460000), row('2', 'afd', 1765202400000),
        {item_id:'c', source_platform:'tiktok.com', download_status:'not_applicable', data:{_tt_type:'comment', cid:'c'}},
        {item_id:'3', source_platform:'tiktok.com', download_status:'complete', data:{_tt_type:'video', id:'3'}}];
    const result = JSON.parse(JSON.stringify(hashtagCandidates(items)));
    assert.deepEqual(result.map(r => [r.post_id, r.matched_hashtags, r.post.desc, r.post._tt_type]),
        [['1', ['afd', 'cdu'], 'v1765202460000', undefined], ['2', ['afd'], 'v1765202400000', undefined]]);
    assert.deepEqual([result[0].first_collected_at, result[0].last_collected_at], ['2025-12-08T14:00:00Z', '2025-12-08T14:01:00Z']);
    const summary = JSON.parse(JSON.stringify(summarizeItems(items)));
    assert.deepEqual([summary.counts.candidates, summary.counts.tiktok, summary.counts.comments, summary.downloads.complete, summary.downloads.unknown],
        [2, 1, 1, 1, 0]);
});

test('loader summary describes a hashtag run', () => {
    const {loaderSummary} = loadPopup();
    const summary = loaderSummary({state:'running', job:'hashtag', hashtag:'bundestag', mode:'api', videos:300, total:120000,
        saved:300, requests:10, startedAt:0, now:60000});
    assert.equal(summary.counts, 'Direct · 300 videos for #bundestag (TikTok count ~120,000) · 300 saved');
    assert.equal(summary.rate, '1 min 0 s · 300/min · 10 requests');
});

test('batch summary shows progress, pace, and waiting time', () => {
    const {batchSummary} = loadPopup();
    assert.equal(batchSummary(null), null);
    const summary = batchSummary({state:'running', total:300, done:12, failed:2, pending:286, current:'7312',
        averageMs:100000, waitUntil:120000, now:60000, message:'TikTok is limiting requests; waiting before retrying.'});
    assert.equal(summary.progress, 'Running · 12 / 300 done · 2 failed · now 7312');
    assert.equal(summary.detail, '1 min 40 s per video · ~7 h 56 min left · waiting 1 min 0 s · TikTok is limiting requests; waiting before retrying.');
});
