const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require('node:path').join(__dirname, '../js/local-storage.js'), 'utf8');

function load(downloadsApi = {}, timeoutMs) {
    const revoked = [];
    const context = {
        console,
        Blob,
        URL: class extends URL {},
        setTimeout,
        clearTimeout,
        browser: { downloads: downloadsApi }
    };
    context.URL.createObjectURL = () => 'blob:test';
    context.URL.revokeObjectURL = url => revoked.push(url);
    context.window = context;
    if (timeoutMs) context.TIDAL_DOWNLOAD_TIMEOUT_MS = timeoutMs;
    vm.runInNewContext(source, context);
    return { storage: context.tidalStorage, revoked };
}

test('understands TikTok address objects and image posts', () => {
    const { storage } = load();
    const files = storage.plan({ source_platform: 'tiktok.com', data: {
        id: '42', author: { uniqueId: 'creator' },
        video: { downloadAddr: { urlList: ['https://cdn.test/video'] } },
        imagePost: { images: [{ displayImage: { urlList: ['https://cdn.test/image.webp'] } }] }
    }});
    assert.deepEqual(Array.from(files, f => f.filename), [
        'tidaltales-comments/tiktok/creator/42.json',
        'tidaltales-comments/tiktok/creator/42.mp4',
        'tidaltales-comments/tiktok/creator/42_1.webp'
    ]);
});

test('waits for terminal state, serializes downloads, and revokes blob URLs', async () => {
    const listeners = new Set();
    let active = 0;
    let maxActive = 0;
    let id = 0;
    const api = {
        search: async query => query.id ? [{ id: query.id, state: 'in_progress' }] : [],
        download: async () => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            const next = ++id;
            setTimeout(() => {
                active -= 1;
                for (const listener of listeners) listener({ id: next, state: { current: 'complete' } });
            }, 5);
            return next;
        },
        onChanged: { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) }
    };
    const { storage, revoked } = load(api);
    const result = await storage.save({ source_platform: 'tiktok.com', data: {
        id: '1', author: { uniqueId: 'a' }, imagePost: { images: [{ imageURL: 'https://cdn.test/a.jpg' }] }
    }});
    assert.equal(result.download_status, 'complete');
    assert.deepEqual(Array.from(result.local_files, f => f.status), ['complete', 'complete']);
    assert.equal(maxActive, 1);
    assert.deepEqual(revoked, ['blob:test']);
});

test('only accepts an exact completed filename and reports interruption', async () => {
    const listeners = new Set();
    const api = {
        search: async query => query.id ? [{ id: query.id, state: 'in_progress' }] : [
            { filename: '/Downloads/tidaltales-comments/tiktok/a/10.json.bak', state: 'complete', exists: true }
        ],
        download: async () => {
            setTimeout(() => {
                for (const listener of listeners) listener({ id: 7, state: { current: 'interrupted' }, error: { current: 'NETWORK_FAILED' } });
            }, 1);
            return 7;
        },
        onChanged: { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) }
    };
    const { storage, revoked } = load(api);
    const result = await storage.save({ source_platform: 'tiktok.com', data: {
        id: '10', author: { uniqueId: 'a' }, imagePost: { images: [{ imageURL: 'https://cdn.test/a.jpg' }] }
    }});
    assert.equal(result.download_status, 'failed');
    assert.equal(result.local_files[0].status, 'interrupted');
    assert.equal(result.local_files[0].error, 'NETWORK_FAILED');
    assert.equal(result.local_files[1].status, 'interrupted');
    assert.deepEqual(revoked, ['blob:test']);
});

test('refreshes metadata while deduplicating already-saved media', async () => {
    const listeners = new Set();
    const started = [];
    let id = 0;
    const api = {
        search: async query => query.id ? [{ id: query.id, state: 'in_progress' }] : [
            { filename: `/Downloads/${query.query[0]}`, state: 'complete', exists: true }
        ],
        download: async options => {
            started.push(options.filename);
            const next = ++id;
            setTimeout(() => {
                for (const listener of listeners) listener({ id: next, state: { current: 'complete' } });
            }, 1);
            return next;
        },
        onChanged: { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) }
    };
    const { storage } = load(api);
    const row = { source_platform: 'tiktok.com', data: {
        id: '10', author: { uniqueId: 'a' }, imagePost: { images: [{ imageURL: 'https://cdn.test/a.jpg' }] }
    }};
    await storage.save(row);
    await storage.save(row);
    assert.deepEqual(started, [
        'tidaltales-comments/tiktok/a/10.json',
        'tidaltales-comments/tiktok/a/10.json'
    ]);
});

test('marks partial video captures as missing instead of complete', async () => {
    const listeners = new Set();
    const api = {
        search: async query => query.id ? [{ id: query.id, state: 'in_progress' }] : [],
        download: async () => {
            setTimeout(() => { for (const fn of listeners) fn({ id: 1, state: { current: 'complete' } }); }, 1);
            return 1;
        },
        onChanged: { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) }
    };
    const { storage } = load(api);
    const result = await storage.save({ source_platform: 'tiktok.com', data: { id: 'partial', author: { uniqueId: 'a' } } });
    assert.equal(result.download_status, 'partial');
    assert.equal(result.local_files.at(-1).status, 'missing');
});

test('rejects non-http media before calling downloads.download', async () => {
    let calls = 0;
    const listeners = new Set();
    const api = {
        search: async query => query.id ? [{ id: query.id, state: 'in_progress' }] : [],
        download: async options => {
            calls += 1;
            setTimeout(() => { for (const fn of listeners) fn({ id: calls, state: { current: 'complete' } }); }, 1);
            return calls;
        },
        onChanged: { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) }
    };
    const { storage } = load(api);
    const result = await storage.save({ source_platform: 'tiktok.com', data: {
        id: 'bad', author: { uniqueId: 'a' }, imagePost: { images: [{ imageURL: 'file:///etc/passwd' }] }
    }});
    assert.equal(calls, 1); // metadata only
    assert.equal(result.local_files[1].status, 'error');
});

test('cancels a timed-out download before advancing the queue', async () => {
    const listeners = new Set();
    const calls = [];
    let next = 0;
    const api = {
        search: async query => query.id ? [{ id: query.id, state: 'in_progress' }] : [],
        download: async options => {
            const id = ++next;
            calls.push(`start:${options.filename}`);
            if (id !== 1) setTimeout(() => { for (const fn of listeners) fn({ id, state: { current: 'complete' } }); }, 1);
            return id;
        },
        cancel: async id => calls.push(`cancel:${id}`),
        onChanged: { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) }
    };
    const { storage } = load(api, 5);
    const result = await storage.save({ source_platform: 'tiktok.com', data: {
        id: 'timeout', author: { uniqueId: 'a' }, imagePost: { images: [{ imageURL: 'https://cdn.test/a.jpg' }] }
    }});
    assert.equal(result.local_files[0].status, 'timeout');
    assert.equal(calls[1], 'cancel:1');
    assert.match(calls[2], /^start:/);
});
test('TikTok media includes its origin referrer; metadata does not', async () => {
    const calls = [];
    const api = {
        search: async query => query.id ? [{state:'complete', mime:'video/mp4'}] : [],
        download: async options => { calls.push(options); return calls.length; }
    };
    const {storage} = load(api);
    const signedURL = 'https://v16-webapp-prime.tiktok.com/video/test/?signature=preserve%2Bexact&expire=123';
    await storage.save({source_platform:'tiktok.com', source_platform_url:'https://www.tiktok.com/@test?private=value', data:{
        id:'test', author:{uniqueId:'test'}, video:{playAddr:signedURL,cover:'https://cdn.test/cover.jpg'}
    }});
    assert.equal(calls[0].headers,undefined);
    assert.equal(calls[1].url,signedURL);
    for (const call of calls.slice(1)) {
        assert.deepEqual(JSON.parse(JSON.stringify(call.headers)),[{name:'Referer',value:'https://www.tiktok.com/'}]);
    }
});

test('completed HTML denial pages are errors and never reused as existing media', async () => {
    const calls=[];
    const api={
        search: async query => query.id
            ? [{state:'complete',mime:'text/html; charset=utf-8'}]
            : [{state:'complete',exists:true,filename:'/Downloads/tidaltales/tiktok/test/denied.mp4',mime:'text/html'}],
        download: async options => { calls.push(options); return calls.length; }
    };
    const {storage}=load(api);
    const result=await storage.save({source_platform:'tiktok.com',data:{id:'denied',author:'test',video:{playAddr:'https://cdn.test/v.mp4'}}});
    assert.equal(calls.length,2);
    assert.equal(result.local_files[0].status,'complete');
    assert.equal(result.local_files[1].status,'error');
    assert.match(result.local_files[1].error,/instead of media/);
    assert.equal(result.download_status,'partial');
});

test('binary MIME responses remain valid media downloads', async () => {
    const api={search:async q=>q.id?[{state:'complete',mime:'application/octet-stream'}]:[],download:async()=>1};
    const {storage}=load(api);
    const result=await storage.save({source_platform:'tiktok.com',data:{id:'binary',video:{playAddr:'https://cdn.test/v'}}});
    assert.equal(result.download_status,'complete');
});

test('a job\'s text files do not wait behind queued media downloads', async () => {
    const listeners = new Set();
    let id = 0;
    const api = {
        search: async () => [],
        // Media never finish here; text files finish at once.
        download: async options => {
            const next = ++id;
            if (options.url === 'blob:test') setTimeout(() => { for (const listener of listeners) listener({ id: next, state: { current: 'complete' } }); }, 1);
            return next;
        },
        onChanged: { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) }
    };
    const { storage } = load(api, 60000);
    storage.save({ source_platform: 'tiktok.com', data: { id: '1', author: { uniqueId: 'a' }, video: { playAddr: 'https://cdn.test/v.mp4' } } });
    await new Promise(resolve => setTimeout(resolve, 5));
    const saved = await Promise.race([storage.saveText('tidaltales-comments/runs/r/report.json', '{}'),
        new Promise(resolve => setTimeout(() => resolve('blocked'), 200))]);
    assert.equal(saved.status, 'complete');
});
