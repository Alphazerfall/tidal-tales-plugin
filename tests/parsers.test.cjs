const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function load(name) {
    let registration;
    const context = {
        URL,
        zeeschuimer: {
            register_module(label, platform, callback) {
                registration = { label, platform, callback };
            }
        }
    };
    const filename = path.join(__dirname, '..', 'modules', `${name}.js`);
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
    return registration;
}

test('TikTok extracts API, SIGI and universal payloads and filters live video', () => {
    const module = load('tiktok');
    assert.equal(module.platform, 'tiktok.com');
    const api = module.callback(JSON.stringify({ itemList: [{ id: '1', desc: 'x' }, { id: 'live', liveRoomInfo: {} }] }),
        'https://www.tiktok.com/@a', 'https://www.tiktok.com/api/post/item_list/');
    assert.deepEqual(Array.from(api, x => [x.id, x._tt_type]), [['1', 'video']]);

    const item = { id: '2', author: { uniqueId: 'a' }, video: { downloadAddr: 'video' } };
    const html = `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({
        __DEFAULT_SCOPE__: { 'webapp.video-detail': { itemInfo: { itemStruct: item } } }
    })}</script>`;
    const embedded = module.callback(html, 'https://www.tiktok.com/@a/video/2', 'https://www.tiktok.com/@a/video/2');
    assert.equal(embedded[0].video.downloadAddr, 'video');
    assert.equal(embedded[0]._tt_type, 'video');
});

test('TikTok extracts comments and replies with raw fields and video ID', () => {
    const module = load('tiktok');
    const page = 'https://www.tiktok.com/@alice/video/700';
    const top = module.callback(JSON.stringify({ comments: [
        { cid: '1', text: 'hi', aweme_id: '700', user: { unique_id: 'bob' }, reply_id: '0' },
        { text: 'no id' }, null
    ], has_more: 1 }), page, 'https://www.tiktok.com/api/comment/list/?aweme_id=700&cursor=0');
    assert.deepEqual(Array.from(top, x => [x.id, x._tt_type, x.aweme_id]), [['1', 'comment', '700']]);
    assert.equal(top[0].user.unique_id, 'bob');

    const replies = module.callback(JSON.stringify({ comments: [{ cid: 2, text: 're', reply_id: '1' }] }),
        page, 'https://www.tiktok.com/api/comment/list/reply/?item_id=700&comment_id=1');
    assert.deepEqual(Array.from(replies, x => [x.id, x.aweme_id, x.reply_id]), [['2', '700', '1']]);

    assert.equal(module.callback(JSON.stringify({ comments: null }), page,
        'https://www.tiktok.com/api/comment/list/?aweme_id=700').length, 0);
    // A comment response never yields video items.
    assert.equal(module.callback(JSON.stringify({ comments: [], itemList: [{ id: '9' }] }), page,
        'https://www.tiktok.com/api/comment/list/?aweme_id=700').length, 0);
});

test('TikTok emits replies embedded in a top-level comment and parses video detail', () => {
    const module = load('tiktok');
    const page = 'https://www.tiktok.com/@alice/video/700';
    const result = module.callback(JSON.stringify({ comments: [
        { cid: '1', aweme_id: '700', reply_comment: [{ cid: '2', reply_id: '1', aweme_id: '700' }, null] }
    ] }), page, 'https://www.tiktok.com/api/comment/list/?aweme_id=700');
    assert.deepEqual(Array.from(result, x => [x.id, x.reply_id || '0']), [['1', '0'], ['2', '1']]);

    const detail = module.callback(JSON.stringify({ statusCode: 0, itemInfo: { itemStruct: { id: '700', desc: 'x' } } }),
        page, 'https://www.tiktok.com/api/item/detail/?itemId=700');
    assert.deepEqual(Array.from(detail, x => [x.id, x._tt_type]), [['700', 'video']]);
});

test('TikTok parser rejects other domains and preload responses', () => {
    const tiktok = load('tiktok');
    assert.equal(tiktok.callback(JSON.stringify({ itemList: [{ id: '1' }] }),
        'https://example.com/', 'https://example.com/api/item_list/').length, 0);
    assert.equal(tiktok.callback(JSON.stringify({ itemList: [{ id: '1' }] }),
        'https://tiktok.com/', 'https://tiktok.com/api/preload/item_list/').length, 0);
});
