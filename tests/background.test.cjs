const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
// A video's public page as TikTok serves it: details in the rehydration JSON.
const videoPage=item=>`<html><script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({__DEFAULT_SCOPE__:{'webapp.video-detail':{itemInfo:{itemStruct:item}}}})}</script></html>`;
function harness(options={}) {
    const tables = options.tables || {};
    const get=(r,key)=>key.split('.').reduce((v,k)=>v==null?v:v[k],r);
    // A compound index '[a+b.c]': the row's key, or null when a part is missing.
    // IndexedDB key order: numbers < strings < arrays (Dexie.minKey/maxKey are -Infinity and [[]]).
    const rank=v=>typeof v==='number'?0:typeof v==='string'?1:2;
    const cmp=(a,b)=>{ if(rank(a)!==rank(b)) return rank(a)-rank(b);
        if(Array.isArray(a)){ for(let i=0;i<Math.min(a.length,b.length);i++){const c=cmp(a[i],b[i]); if(c) return c;} return a.length-b.length; }
        return a<b?-1:a>b?1:0; };
    const compound=index=>r=>{const parts=index.slice(1,-1).split('+').map(k=>get(r,k));return parts.every(v=>v!=null)?parts:null;};
    function table(name) {
        const rows = tables[name] ? tables[name].rows : [];
        return {rows, async get(key) { return rows.find(r => r.key === key); },
            async bulkGet(keys) { return keys.map(key => rows.find(r => r.key === key)); },
            async put(row) { if(options.failSettingsPut && name==='settings' && row.key==='capture-settings') throw new Error('write failed');
                const i=rows.findIndex(r=>r.key===row.key); if(i<0) rows.push(row); else rows[i]=row; },
            async add(row) { const id=rows.length+1; rows.push({...row,id}); return id; },
            async update(id, values) { Object.assign(rows.find(r=>r.id===id)||{}, values); },
            async clear() { rows.length=0; },
            async bulkDelete(ids) { for(let i=rows.length-1;i>=0;i--) if(ids.includes(rows[i].id)) rows.splice(i,1); },
            toCollection() { return {async modify(fn) { rows.forEach(fn); }}; },
            async count() { return rows.length; },
            // where({a,b}), where('data.x').equals(v)/anyOf([..]), where('[a+b]').between([x,min],[x,max]);
            // orderBy('[a+b]').keys()/uniqueKeys() for compound indexes.
            where(query) {
                const collection=predicate=>({
                    filter(fn) { const prev=predicate; predicate=r=>prev(r)&&fn(r); return this; },
                    async first() { if(options.beforeFirst) await options.beforeFirst(name); return rows.find(predicate); },
                    async toArray() { return rows.filter(predicate); },
                    async keys() { return rows.filter(predicate).map(query.startsWith?.('[')?compound(query):r=>get(r,query)); },
                    async each(fn) { rows.filter(predicate).forEach(fn); },
                    async count() { return rows.filter(predicate).length; },
                    async delete() { for(let i=rows.length-1;i>=0;i--) if(predicate(rows[i])) rows.splice(i,1); }
                });
                if(typeof query==='string') return {equals:v=>collection(r=>get(r,query)===v), anyOf:vs=>collection(r=>vs.includes(get(r,query))),
                    between:(lo,hi)=>collection(r=>{const key=compound(query)(r);return key!=null&&cmp(key,lo)>=0&&cmp(key,hi)<0;}),
                    startsWith:prefix=>collection(r=>String(get(r,query)).startsWith(prefix))};
                return collection(r=>Object.entries(query).every(([k,v])=>r[k]===v));
            },
            orderBy(index) { const key=compound(index), keys=()=>rows.map(key).filter(k=>k!=null);
                return {async keys() { return keys(); }, async toArray() { return rows.filter(r=>key(r)!=null); },
                    async uniqueKeys() { return [...new Map(keys().map(k=>[JSON.stringify(k),k])).values()]; }}; }
        };
    }
    class Dexie { static minKey=-Infinity; static maxKey=[[]]; constructor() { for(const name of ['items','nav','settings','avatars']) this[name]=tables[name]=table(name); }
        version(){return {stores(){return {upgrade(){}};}};} async transaction(...args){ return args.at(-1)(); } }
    let filter, beforeRequestListener, messageListener;
    const downloads=[], injected=[], texts={}, badge={}, opened=[];
    const context={Dexie, console, navigator:{userAgent:'test'}, TextDecoder, URL, AbortSignal,
        tidalStorage:{async save(row){downloads.push(row);return {download_status:'complete',local_files:[]};},
            async saveText(filename,text){texts[filename]=text;return {status:options.saveTextStatus||'complete'};}},
        browser:{windows:{create:async details=>{opened.push(details.url);return {tabs:[{id:8}]};}},tabs:{get:async()=>({url:(typeof options.tabUrl==='function'?options.tabUrl():options.tabUrl)||'https://www.tiktok.com/'}),onRemoved:{addListener(){}},
                create:async details=>{opened.push(details.url);return {id:7};},
                onUpdated:{addListener(){},removeListener(){}},
                executeScript:async(tabId,details)=>{injected.push([tabId,details]);return [{state:'running'}];}},
            browserAction:{setBadgeText({text}){badge.text=text;},setBadgeBackgroundColor({color}){badge.color=color;},setTitle({title}){badge.title=title;}},
            runtime:{id:'self',getManifest:()=>({version:'9.9.9'}),onMessage:{addListener(callback){messageListener=callback;}}},
            webRequest:{onBeforeSendHeaders:{addListener(){}},onBeforeRequest:{addListener(callback){beforeRequestListener=callback;}},filterResponseData(){return filter={write(){},disconnect(){this.disconnected=true;}};}},
            webNavigation:{onCommitted:{addListener(){}},onHistoryStateUpdated:{addListener(){}}}}};
    context.window=context; vm.createContext(context);
    for(const file of ['js/exports.js','js/zs-background.js','content/comment-loader.js','js/batch.js']) vm.runInContext(fs.readFileSync(file,'utf8'),context);
    return {zs:context.zeeschuimer,tables,downloads,injected,texts,badge,opened,context,getFilter:()=>filter,
        getBeforeRequestListener:()=>beforeRequestListener,getMessageListener:()=>messageListener};
}
test('navigation index increments and ignores subframes',async()=>{
    const {zs,tables}=harness(); await zs.ready;
    await zs.nav_handler({tabId:2,frameId:0}); await zs.nav_handler({tabId:2,frameId:0});
    await zs.nav_handler({tabId:2,frameId:3}); assert.equal(tables.nav.rows[0].index,1);
});
test('concurrent responses deduplicate IDs',async()=>{
    const {zs,tables,downloads}=harness();await zs.ready;
    await zs.setCaptureSettings({options:{openVideoOnly:false}});
    zs.parse_tiktok=()=>[{id:'123',_tt_type:'video'}];
    const parse=()=>zs.parse_request('{}','https://www.tiktok.com/','https://www.tiktok.com/api/item/detail/',2);
    await Promise.all([zs.enqueue(parse),zs.enqueue(parse)]);
    assert.equal(tables.items.rows.length,1);assert.equal(downloads.length,1);
    assert.equal(tables.items.rows[0].item_id,'123');
});
test('response is forwarded and disconnected before asynchronous parsing',async()=>{
    const {zs,getFilter,getBeforeRequestListener}=harness();await zs.ready;
    const seen=[];zs.parse_request=async response=>{assert.equal(getFilter().disconnected,true);seen.push(response);};
    getBeforeRequestListener()({requestId:'1',tabId:1,url:'https://www.tiktok.com/'});
    const filter=getFilter();const data=new TextEncoder().encode('{"text":"✓"}');
    filter.ondata({data:data.slice(0,11)});filter.ondata({data:data.slice(11)});filter.onstop();
    await zs.queue;assert.deepEqual(seen,['{"text":"✓"}']);
});
test('detail response enriches an existing row and queues another save',async()=>{
    const {zs,tables,downloads}=harness();await zs.ready;
    await zs.setCaptureSettings({options:{openVideoOnly:false}});
    let item={id:'123',_tt_type:'video',desc:'caption',images:[]};
    zs.parse_tiktok=()=>[item];
    const parse=()=>zs.parse_request('{}','https://www.tiktok.com/','https://www.tiktok.com/api/item/detail/',2);
    await zs.enqueue(parse);
    item={id:'123',_tt_type:'video',desc:null,images:[{url:'https://example.com/a.jpg'}]};
    await zs.enqueue(parse);await Promise.all(zs.download_jobs.values());
    assert.equal(tables.items.rows.length,1);assert.equal(downloads.length,2);
    assert.equal(tables.items.rows[0].data.desc,'caption');
    assert.equal(tables.items.rows[0].data.images.length,1);
});

test('capture settings default to TikTok only, merge partial updates, and survive restart',async()=>{
    const first=harness();await first.zs.ready;
    assert.deepEqual(JSON.parse(JSON.stringify(await first.zs.getCaptureSettings())), {
        paused:false,modules:{tiktok:true,comments:true},
        options:{openVideoOnly:true,autoLoadComments:true}
    });
    await first.zs.setCaptureSettings({modules:{comments:false},options:{autoLoadComments:false}});
    const second=harness({tables:first.tables});await second.zs.ready;
    assert.deepEqual(JSON.parse(JSON.stringify(await second.zs.getCaptureSettings())), {
        paused:false,modules:{tiktok:true,comments:false},
        options:{openVideoOnly:true,autoLoadComments:false}
    });
    // Unknown names are dropped, as when loading.
    assert.deepEqual(JSON.parse(JSON.stringify((await second.zs.setCaptureSettings({options:{unknown:true}})).options)),{openVideoOnly:true,autoLoadComments:false});
    // Instagram switches saved by earlier versions are dropped on load.
    const old=harness({tables:{settings:{rows:[{key:'capture-settings',value:{modules:{stories:true,tiktok:false}}}]}}});await old.zs.ready;
    assert.deepEqual(JSON.parse(JSON.stringify(old.zs.capture_settings.modules)),{tiktok:false,comments:true});
    assert.equal('reels' in (await old.zs.setCaptureSettings({modules:{reels:true}})).modules,false);
});

test('fully disabled platforms skip parsing and downloads',async()=>{
    const {zs,tables,downloads}=harness();await zs.ready;
    await zs.setCaptureSettings({modules:{tiktok:false,comments:false}});
    let calls=0;zs.parse_tiktok=()=>{calls++;return [{id:'1',_tt_type:'video'}];};
    await zs.parse_request('{}','https://www.tiktok.com/','https://www.tiktok.com/api/item/detail',2);
    assert.equal(calls,0);assert.equal(tables.items.rows.length,0);assert.equal(downloads.length,0);
});

test('failed settings persistence does not change the active settings',async()=>{
    const {zs}=harness({failSettingsPut:true});await zs.ready;
    await assert.rejects(zs.setCaptureSettings({paused:true}),/write failed/);
    assert.equal((await zs.getCaptureSettings()).paused,false);
});

test('capture is rechecked after an asynchronous duplicate lookup',async()=>{
    let reachedLookup, releaseLookup;
    const lookupStarted=new Promise(resolve=>{reachedLookup=resolve;});
    const lookupReleased=new Promise(resolve=>{releaseLookup=resolve;});
    let blockItems=true;
    const {zs,tables,downloads}=harness({tabUrl:'https://www.tiktok.com/@a/video/1',beforeFirst:async name=>{
        if(name==='items' && blockItems){blockItems=false;reachedLookup();await lookupReleased;}
    }});await zs.ready;
    zs.parse_tiktok=()=>[{id:'1',_tt_type:'video'}];
    const capture=zs.parse_request('{}','https://www.tiktok.com/','https://www.tiktok.com/api/item/detail',2);
    await lookupStarted;
    await zs.setCaptureSettings({modules:{tiktok:false}});releaseLookup();await capture;
    assert.equal(tables.items.rows.length,0);assert.equal(downloads.length,0);
});

test('capture settings ignore inherited module names',async()=>{
    const {zs}=harness();await zs.ready;
    const settings=await zs.setCaptureSettings({modules:{toString:false,__proto__:{tiktok:false}}});
    assert.deepEqual(JSON.parse(JSON.stringify(settings.modules)),{tiktok:true,comments:true});
});

test('pause and revision changes only allow future responses after resume',async()=>{
    const {zs,tables,getFilter}=harness();await zs.ready;
    await zs.setCaptureSettings({options:{openVideoOnly:false}});
    zs.parse_tiktok=()=>[{id:'1',_tt_type:'video'}];
    await zs.setCaptureSettings({paused:true});
    zs.listener({requestId:'paused',tabId:1,url:'https://www.tiktok.com/api/item/detail'});
    assert.equal(getFilter(),undefined);
    await zs.setCaptureSettings({paused:false});
    zs.listener({requestId:'in-flight',tabId:1,url:'https://www.tiktok.com/api/item/detail'});
    const staleFilter=getFilter();staleFilter.ondata({data:new TextEncoder().encode('{}')});
    await zs.setCaptureSettings({modules:{tiktok:false}});
    await zs.setCaptureSettings({modules:{tiktok:true}});
    staleFilter.onstop();await zs.queue;
    assert.equal(tables.items.rows.length,0);
    zs.listener({requestId:'fresh',tabId:1,url:'https://www.tiktok.com/api/item/detail'});
    const freshFilter=getFilter();freshFilter.ondata({data:new TextEncoder().encode('{}')});freshFilter.onstop();await zs.queue;
    assert.equal(tables.items.rows.length,1);
});

test('comments switch gates TikTok comments independently and never downloads them',async()=>{
    const {zs,tables,downloads}=harness();await zs.ready;
    await zs.setCaptureSettings({modules:{comments:false},options:{openVideoOnly:false}});
    let calls=0;
    zs.parse_tiktok=()=>{calls++;return [{id:'v1',_tt_type:'video'},{id:'c1',_tt_type:'comment'}];};
    const parse=()=>zs.parse_request('{}','https://www.tiktok.com/','https://www.tiktok.com/api/comment/list/',2);
    await parse();
    assert.deepEqual(tables.items.rows.map(row=>row.item_id),['v1']);
    await zs.setCaptureSettings({modules:{tiktok:false,comments:true}});
    await parse();
    assert.deepEqual(tables.items.rows.map(row=>[row.item_id,row.download_status]),[['v1','complete'],['c1','not_applicable']]);
    await Promise.all(zs.download_jobs.values());
    assert.deepEqual(downloads.map(row=>row.item_id),['v1']);
    await zs.setCaptureSettings({modules:{comments:false}});
    await parse();assert.equal(calls,2);
});

test('open-video option keeps only the video in the address bar and its comments',async()=>{
    const {zs,tables}=harness({tabUrl:'https://www.tiktok.com/@alice/video/700?lang=de'});await zs.ready;
    zs.parse_tiktok=()=>[
        {id:'700',_tt_type:'video'},{id:'701',_tt_type:'video'},
        {id:'c1',_tt_type:'comment',aweme_id:'700'},{id:'c2',_tt_type:'comment',aweme_id:'701'}
    ];
    await zs.parse_request('{}','','https://www.tiktok.com/api/related/item_list/',2);
    assert.deepEqual(tables.items.rows.map(row=>row.item_id),['700','c1']);

    const feed=harness({tabUrl:'https://www.tiktok.com/foryou'});await feed.zs.ready;
    feed.zs.parse_tiktok=()=>[{id:'700',_tt_type:'video'}];
    await feed.zs.parse_request('{}','','https://www.tiktok.com/api/recommend/item_list/',2);
    assert.equal(feed.tables.items.rows.length,0);
});

test('direct requests go out without cookies, only to known TikTok endpoints',async()=>{
    // Options saved by older versions (2.5's directRequests) are dropped.
    const {zs,context}=harness({tables:{settings:{rows:[{key:'capture-settings',
        value:{paused:false,modules:{},options:{directRequests:false,cookielessRequests:false}}}]}}});await zs.ready;
    assert.deepEqual(Object.keys(zs.capture_settings.options),['openVideoOnly','autoLoadComments']);
    const calls=[];
    context.AbortSignal={timeout:ms=>({ms})};
    context.fetch=async(url,init)=>{calls.push([url,init]);return {ok:true,status:200,text:async()=>'{"status_code":0}'};};
    const send=message=>zs.direct_get(message,{id:-1});
    const page=await send({type:'tidal-direct-get',path:'/api/comment/list/',params:{aweme_id:'700',cursor:0,count:50,'bad key':'x',obj:{}}});
    assert.deepEqual(JSON.parse(JSON.stringify(page)),{url:'https://www.tiktok.com/api/comment/list/?aid=1988&aweme_id=700&cursor=0&count=50',status:200,text:'{"status_code":0}',stored:0});
    assert.deepEqual([calls[0][1].credentials,calls[0][1].redirect,calls[0][1].signal.ms],['omit','error',15000]);
    await assert.rejects(send({type:'tidal-direct-get',path:'https://evil.example/api/comment/list/'}),/Unsupported/);
    assert.equal(calls.length,1);
    let refusals=0;
    context.fetch=async()=>{refusals++;return {ok:false,status:403,text:async()=>'denied'};};
    assert.deepEqual(JSON.parse(JSON.stringify(await send({type:'tidal-direct-get',path:'/api/comment/list/'}))).status,403);
    // A 403/429 starts a shared cool-down: the next request is not sent at all.
    const held=await send({type:'tidal-direct-get',path:'/api/comment/list/'});
    assert.deepEqual([held.status,held.text,refusals,held.cooldownUntil>Date.now()],[429,'',1,true]);
    zs.direct_cooldown_until=0;
    // A video's public page goes out as it is, without API parameters.
    context.fetch=async(url,init)=>{calls.push([url,init]);return {ok:true,status:200,text:async()=>'<html></html>'};};
    assert.equal((await send({type:'tidal-direct-get',path:'/@_/video/700',params:{aid:'x'}})).url,'https://www.tiktok.com/@_/video/700');
    // With the browser's cookies, so its video URLs download (tt_chain_token).
    assert.deepEqual([calls.at(-1)[1].credentials,calls.at(-1)[1].redirect],['include','follow']);
    context.fetch=async()=>({ok:true,status:200,url:'https://evil.example/',text:async()=>'<html></html>'});
    await assert.rejects(send({type:'tidal-direct-get',path:'/@_/video/700'}),/redirected away from TikTok/);
    await assert.rejects(send({type:'tidal-direct-get',path:'/@a/video/700/../../x'}),/Unsupported/);
});

test('directly fetched pages are stored and report how many items were stored',async()=>{
    const {zs,tables,context}=harness({tabUrl:'https://www.tiktok.com/@alice/video/700'});await zs.ready;
    zs.parse_tiktok=body=>JSON.parse(body).comments.map(cid=>({id:cid,_tt_type:'comment',aweme_id:'700'}));
    context.AbortSignal={timeout:()=>null};
    context.fetch=async()=>({ok:true,status:200,text:async()=>JSON.stringify({comments:['1','2']})});
    const tab={id:2,url:'https://www.tiktok.com/@alice/video/700'};
    const send=message=>zs.direct_get(message,tab);
    const get={type:'tidal-direct-get',path:'/api/comment/list/',params:{aweme_id:'700'}};
    assert.equal((await send(get)).stored,2);
    // Already stored items still count as stored; nothing is duplicated.
    assert.equal((await send(get)).stored,2);
    assert.equal(tables.items.rows.length,2);
    // A run without replies stores no reply previews.
    context.fetch=async()=>({ok:true,status:200,text:async()=>JSON.stringify({comments:[{cid:'3',reply_comment:[{cid:'4'}]}]})});
    zs.parse_tiktok=body=>JSON.parse(body).comments.flatMap(c=>[c,...(c.reply_comment||[])]).map(c=>({id:c.cid,_tt_type:'comment',aweme_id:'700'}));
    assert.equal((await send({...get,replyPreviews:false})).stored,1);
    assert.equal((await send(get)).stored,2);
});

test('opened videos load in the background once; auto-started ones stop when the tab moves on',async()=>{
    let url='https://www.tiktok.com/foryou';
    const {zs,injected,context}=harness({tabUrl:()=>url});await zs.ready;
    // TikTok never answers here, so every started loader stays running.
    context.AbortSignal={timeout:()=>({})};context.fetch=()=>new Promise(()=>{});
    const open=next=>{url=next;return zs.autoload_comments({tabId:3,frameId:0,url});};
    const state=id=>zs.video_loaders[id].loader.command({action:'status'});
    await open('https://www.tiktok.com/foryou');
    await open('https://www.tiktok.com/@alice/video/700');
    await open('https://www.tiktok.com/@alice/video/700?is_from_webapp=1');
    assert.deepEqual([Object.keys(zs.video_loaders),injected.length,state('700').state],[['700'],0,'running']);
    // The tab moves on: the auto-started loader stops; a manual start runs on.
    await open('https://www.tiktok.com/@alice/video/701');
    assert.equal(state('700').message,'Stopping…');
    await zs.loader_command(3,{action:'start',manual:true});
    await open('https://www.tiktok.com/@alice/video/702');
    assert.deepEqual([state('701').state,state('701').message],['running','Loading the video details…']);
    // The popup asks for the open video's loader.
    assert.equal((await zs.loader_command(3,{action:'status'})).videoId,'702');
    await zs.setCaptureSettings({options:{autoLoadComments:false}});
    await open('https://www.tiktok.com/@alice/video/704');
    assert.equal(Object.keys(zs.video_loaders).includes('704'),false);
});

test('hashtag pages store listed videos as metadata-only candidates',async()=>{
    const {zs,tables,downloads}=harness({tabUrl:'https://www.tiktok.com/tag/Bundestag?lang=de'});await zs.ready;
    zs.parse_tiktok=()=>[{id:'1',_tt_type:'video'},{id:'c1',_tt_type:'comment',aweme_id:'1'}];
    await zs.parse_request('{}','','https://www.tiktok.com/api/challenge/item_list/',2);
    await Promise.all(zs.download_jobs.values());
    assert.deepEqual(tables.items.rows.map(row=>[row.item_id,row.candidate_hashtag,row.download_status]),[['1','bundestag','not_applicable']]);
    assert.equal(downloads.length,0);

    // Without the open-video option, hashtag videos are captured fully but still tagged.
    const full=harness({tabUrl:'https://www.tiktok.com/tag/bundestag'});await full.zs.ready;
    await full.zs.setCaptureSettings({options:{openVideoOnly:false}});
    full.zs.parse_tiktok=()=>[{id:'1',_tt_type:'video'}];
    await full.zs.parse_request('{}','','https://www.tiktok.com/api/challenge/item_list/',2);
    await Promise.all(full.zs.download_jobs.values());
    assert.equal(full.tables.items.rows[0].candidate_hashtag,'bundestag');
    assert.equal(full.downloads.length,1);
});

// A batch harness: no real tabs or timers; the loader reports `results` per video.
async function batchHarness(results, options={}) {
    const h=harness(options);await h.zs.ready;await h.zs.batch_ready;
    const opened=[];
    h.zs.sleep=async()=>{};
    h.zs.BATCH_PAUSE_MS=[0,0];h.zs.BATCH_RATE_LIMIT_WAIT_MS=0;
    h.zs.batch_controller=async item=>{opened.push(item.url);return async message=>{
        const result=results[item.videoId]||{};
        if(message.action==='start'&&result.video!==false){
            h.tables.items.rows.push({id:h.tables.items.rows.length+1,item_id:item.videoId,source_platform:'tiktok.com',download_status:'complete',data:{}});
        }
        return {state:'done',mode:'api',comments:5,replies:2,saved:8,message:'All comments loaded.',...result};
    };};
    return {...h,opened};
}

test('a job loads BATCH_PARALLEL videos at a time, each video once',async()=>{
    const {zs}=await batchHarness({});
    let now=0,most=0;const seen=[];
    zs.batch_controller=async item=>async message=>{
        if(message.action!=='start')return {state:'done',message:''};
        seen.push(item.videoId);now++;most=Math.max(most,now);
        await new Promise(resolve=>setTimeout(resolve,5));now--;
        return {state:'done',message:''};
    };
    await zs.job_create({source:'links',text:'1\n2\n3\n4\n5\n6\n7'});await zs.batch_run;
    assert.equal(most,zs.BATCH_PARALLEL);
    assert.deepEqual(seen.slice().sort(),['1','2','3','4','5','6','7']);
    assert.equal(zs.batch.state,'done');
});

test('job details: time left from TikTok\'s comment counts, speeds, and the job\'s file sizes',async()=>{
    const {zs,context}=await batchHarness({});
    zs.batch_controller=async()=>async()=>new Promise(()=>{});
    const {id}=await zs.job_create({source:'links',text:'1\n2\n3\n4'});
    zs.batch.state='paused';
    const items=zs.batch.items;
    // Two videos done: a small one (TikTok counts 100) in 10 s and a big one
    // (1,000) in 46 s, so 6 s per video plus 40 ms per comment.
    Object.assign(items[0],{state:'done',startedAt:1000,endedAt:11000,total:100,comments:80,replies:10,requests:10,mediaAt:1});
    Object.assign(items[1],{state:'done',startedAt:1000,endedAt:47000,total:1000,comments:800,replies:100,requests:50,mediaAt:1});
    items[2].expected=200;items[3].expected=100;items[2].mediaAt=2;
    const status=zs.batch_status();
    // Left: 2 × 6 s + 300 × 40 ms = 24 s of work, three videos at a time: 8 s.
    assert.equal(Math.round(status.commentPass.etaMs),8000);
    // 60 requests in 56 s of work at three at a time.
    assert.equal(status.commentPass.requestsPerSecond.toFixed(2),(60/(56/3)).toFixed(2));
    assert.equal(Math.round(status.commentPass.perMinute),Math.round(990/(56000/3)*60000));
    assert.equal(status.expectedAll,1400);
    context.browser.downloads={search:async()=>[
        {filename:'C:\\Users\\x\\Downloads\\tidaltales-comments\\tiktok\\a\\1.mp4',fileSize:5000000},
        {filename:'C:/x/tidaltales-comments/tiktok/a/1_cover.jpg',fileSize:30000},
        {filename:'C:/x/tidaltales-comments/tiktok/b/9.mp4',fileSize:7},
        {filename:'C:/x/tidaltales-comments/runs/r/run.json',fileSize:7}]};
    assert.deepEqual(JSON.parse(JSON.stringify(await zs.job_files(id))),{files:2,bytes:5030000});
});

test('batch list accepts URLs and IDs, skips duplicates and unusable lines',async()=>{
    const {zs,tables}=await batchHarness({});
    tables.items.rows.push({id:1,item_id:'555',source_platform:'tiktok.com',data:{author:{uniqueId:'carol'}}});
    const result=await zs.job_create({source:'links',text:['https://www.tiktok.com/@alice/video/111?lang=de','https://www.tiktok.com/@bob/photo/222',
        '111','555','999','not a url',''].join('\n')});
    // '111' as a second line is a duplicate of the first URL, not an unknown line.
    assert.deepEqual(JSON.parse(JSON.stringify([result.videos,result.unknown])),[4,['not a url']]);
    // An ID without a known author gets the placeholder author "_".
    assert.deepEqual(JSON.parse(JSON.stringify(zs.batch.items.map(item=>item.url))),['https://www.tiktok.com/@alice/video/111',
        'https://www.tiktok.com/@bob/photo/222','https://www.tiktok.com/@carol/video/555','https://www.tiktok.com/@_/video/999']);
    await assert.rejects(zs.job_create({source:'links',text:'nothing useful'}),/No usable/);
});

test('batch processes every video and records outcomes',async()=>{
    const {zs,opened}=await batchHarness({222:{video:false}});
    await zs.job_create({source:'links',text:'https://www.tiktok.com/@a/video/111\nhttps://www.tiktok.com/@b/video/222'});await zs.batch_run;
    assert.deepEqual(opened,['https://www.tiktok.com/@a/video/111','https://www.tiktok.com/@b/video/222']);
    const status=zs.batch_status();
    assert.deepEqual([status.state,status.done,status.failed,status.pending],['done',1,1,0]);
    const report=zs.batch;
    assert.deepEqual(JSON.parse(JSON.stringify(report.items.map(item=>[item.videoId,item.state,item.comments,item.video]))),
        [['111','done',5,true],['222','failed',5,false]]);
    assert.match(report.items[1].message,/metadata was not captured/);
});

test('batch retries rate-limited videos, then pauses, and survives a restart',async()=>{
    const {zs,tables}=await batchHarness({111:{message:'TikTok stopped answering (rate limit or captcha).'}});
    await zs.job_create({source:'links',text:'https://www.tiktok.com/@a/video/111\nhttps://www.tiktok.com/@b/video/222'});await zs.batch_run;
    const status=zs.batch_status();
    assert.equal(status.state,'paused');
    assert.match(status.message,/keeps refusing/);
    assert.equal(zs.batch.items[0].attempts,3);
    // The other video loaded alongside (BATCH_PARALLEL) and finished.
    assert.equal(zs.batch.items[1].state,'done');

    // A batch that was running when the browser closed comes back paused.
    zs.batch.state='running';zs.batch.items[1].state='running';await zs.batch_save();
    const restarted=harness({tables});await restarted.zs.ready;await restarted.zs.batch_ready;
    assert.deepEqual([restarted.zs.batch.state,restarted.zs.batch.items[1].state],['paused','pending']);
});

test('batch refuses to run while TikTok capture is off',async()=>{
    const {zs,opened}=await batchHarness({});
    await zs.setCaptureSettings({modules:{comments:false}});
    await zs.job_create({source:'links',text:'https://www.tiktok.com/@a/video/111'});await zs.batch_run;
    assert.equal(opened.length,0);
    assert.match(zs.batch_status().message,/Turn on TikTok/);
});
test('collection counts come from indexes and separate download issues',async()=>{
    const {zs,tables}=harness();await zs.ready;
    const video=(id,status,extra={})=>({item_id:id,source_platform:'tiktok.com',download_status:status,data:{_tt_type:'video',id},...extra});
    // Video 1 was visited twice (one visit failed); 2 failed, then is pending again.
    tables.items.rows.push(video('1','complete'),video('1','failed'),video('2','pending'),video('2','failed'),video('3','partial'),video('4',undefined),
        video('5','not_applicable',{candidate_hashtag:'afd'}),video('5','not_applicable',{candidate_hashtag:'cdu'}),
        {item_id:'c',source_platform:'tiktok.com',download_status:'not_applicable',data:{_tt_type:'comment',aweme_id:'1'}});
    assert.deepEqual(JSON.parse(JSON.stringify(await zs.collection_stats())),
        {total:9,media:4,comments:1,candidates:1,downloads:{complete:1,pending:1,issues:1,unknown:1}});
});
test('batch saves each video\'s comments and the report to Downloads',async()=>{
    const {zs,tables,texts}=await batchHarness({});
    tables.items.rows.push({id:50,item_id:'7',timestamp_collected:1765202400000,source_platform:'tiktok.com',download_status:'not_applicable',
        data:{_tt_type:'comment',cid:'7',aweme_id:'111',text:'hallo',create_time:1765202400,user:{unique_id:'x'}}});
    await zs.job_create({source:'links',text:'https://www.tiktok.com/@a/video/111\nhttps://www.tiktok.com/@b/video/222'});await zs.batch_run;
    const folder=`tidaltales-comments/runs/${zs.batch.name}`;
    assert.match(zs.batch.name,/^run-\d{8}-\d{4}$/);
    // 222 has no comments, so it gets no per-video file; no candidates, so no candidates.jsonl.
    assert.deepEqual(Object.keys(texts).sort(),['comments.jsonl','comments/111.jsonl','comments_apify.json','report.json','run.json','sample.txt'].map(name=>`${folder}/${name}`));
    const line=JSON.parse(texts[`${folder}/comments/111.jsonl`]);
    assert.deepEqual([line.post_id,line.comment_id,line.text,line.run_id],['111','7','hallo',`tidaltales-comments-${zs.batch.name}`]);
    assert.equal(texts[`${folder}/comments.jsonl`],texts[`${folder}/comments/111.jsonl`]);
    assert.equal(JSON.parse(texts[`${folder}/report.json`]).items.length,2);
    const run=JSON.parse(texts[`${folder}/run.json`]);
    assert.deepEqual([run.plugin_version,run.videos.done,Boolean(run.finished_at),run.settings.options.openVideoOnly],['9.9.9',2,true,true]);
    assert.equal(texts[`${folder}/sample.txt`],'https://www.tiktok.com/@a/video/111\nhttps://www.tiktok.com/@b/video/222\n');
    // The same comments in Apify's format.
    const apify=JSON.parse(texts[`${folder}/comments_apify.json`]);
    assert.deepEqual([apify.length,apify[0].cid,apify[0].text],[1,'7','hallo']);
});
test('a run\'s per-video limits reach the loader and run.json',async()=>{
    const {zs,texts}=await batchHarness({});
    const starts=[];
    zs.batch_controller=async()=>async message=>{if(message.action==='start')starts.push(message.options);return {state:'done',message:''};};
    await zs.job_create({source:'links',text:'111',name:'limited',limits:{commentsPerVideo:'500',repliesPerComment:'0'}});await zs.batch_run;
    assert.deepEqual(JSON.parse(JSON.stringify(starts)),[{max:500,includeReplies:false,maxReplies:0}]);
    assert.deepEqual(JSON.parse(texts['tidaltales-comments/runs/limited/run.json']).limits,{commentsPerVideo:500,repliesPerComment:0});
    await zs.job_create({source:'links',text:'111',name:'all',limits:{commentsPerVideo:'',repliesPerComment:''}});
    assert.deepEqual(JSON.parse(JSON.stringify(zs.run_options())),{max:0,includeReplies:true,maxReplies:0});
});
test('a named run records its hashtags and writes the sampling frame',async()=>{
    const {zs,tables,texts}=await batchHarness({});
    const candidate=(id,tag)=>({id:tables.items.rows.length+1,item_id:id,candidate_hashtag:tag,timestamp_collected:1,source_platform:'tiktok.com',
        download_status:'not_applicable',data:{_tt_type:'video',id,author:{uniqueId:'a'}}});
    tables.items.rows.push(candidate('111','afd'),candidate('111','cdu'),candidate('333','spd'));
    const {name}=await zs.job_create({source:'links',text:'111',name:'AfD Dez/2026'});
    assert.equal(name,'AfD-Dez-2026');
    assert.deepEqual(JSON.parse(JSON.stringify(zs.batch.hashtags)),['afd','cdu']);
    const frame=texts['tidaltales-comments/runs/AfD-Dez-2026/candidates.jsonl'].trim().split('\n').map(line=>JSON.parse(line).post_id);
    assert.deepEqual(frame,['111','333']);
});
test('a failed automatic save is reported in the batch status',async()=>{
    const {zs}=await batchHarness({},{saveTextStatus:'interrupted'});
    await zs.job_create({source:'links',text:'https://www.tiktok.com/@a/video/111'});await zs.batch_run;
    assert.match(zs.batch_status().message,/Could not save [\w./]+ to Downloads/);
});
test('a job\'s video is loaded in the background without a tab',async()=>{
    const {zs,tables,context,injected}=harness();await zs.ready;await zs.batch_ready;
    vm.runInContext(fs.readFileSync('modules/tiktok.js','utf8'),context);
    zs.sleep=async()=>{};zs.BATCH_PAUSE_MS=[0,0];
    context.AbortSignal={timeout:()=>null};
    const comment=(cid,total=0)=>({cid,aweme_id:'111',text:'t'+cid,reply_comment_total:total});
    const pages={'/@a/video/111':videoPage({id:'111',author:{uniqueId:'a'},stats:{commentCount:3}}),
        '/api/comment/list/':{status_code:0,comments:[comment('1',1),comment('2')],has_more:0,cursor:2,total:3},
        '/api/comment/list/reply/':{status_code:0,comments:[{...comment('3'),reply_id:'1'}],has_more:0,cursor:1}};
    context.fetch=async url=>{const body=pages[new URL(url).pathname];return {ok:true,status:200,text:async()=>typeof body==='string'?body:JSON.stringify(body)};};
    await zs.job_create({source:'links',text:'https://www.tiktok.com/@a/video/111'});await zs.batch_run;
    const item=zs.batch.items[0];
    assert.deepEqual([item.state,item.mode,item.comments,item.replies,item.video],['done','api',2,1,true]);
    assert.deepEqual(tables.items.rows.filter(r=>r.data._tt_type==='comment').map(r=>r.item_id).sort(),['1','2','3']);
    assert.equal(injected.length,0);
});
test('a job saves every video first, then collects comments, without downloading a video twice',async()=>{
    const {zs,context,downloads,texts}=harness();await zs.ready;await zs.batch_ready;
    vm.runInContext(fs.readFileSync('modules/tiktok.js','utf8'),context);
    zs.sleep=async()=>{};zs.BATCH_PAUSE_MS=[0,0];
    context.AbortSignal={timeout:()=>null};
    const requested=[];
    const page=id=>videoPage({id,author:{uniqueId:'a'},stats:{commentCount:1},video:{playAddr:`https://v16.tiktok.com/video/${id}.mp4`}});
    context.fetch=async url=>{const path=new URL(url).pathname;requested.push(path);
        const body=path.startsWith('/@')?page(path.split('/').pop()):{status_code:0,comments:[],has_more:0,cursor:0,total:0};
        return {ok:true,status:200,text:async()=>typeof body==='string'?body:JSON.stringify(body)};};
    await zs.job_create({source:'links',text:'111\n222'});await zs.batch_run;
    await Promise.all(zs.download_jobs.values());
    assert.deepEqual(requested.slice(0,2),['/@_/video/111','/@_/video/222']);
    assert.ok(requested.indexOf('/api/comment/list/')>1);
    assert.deepEqual([zs.batch_status().phase,zs.batch_status().media,zs.batch.state],['comments',2,'done']);
    // Each video's files once, although each page was fetched twice.
    assert.deepEqual(downloads.map(row=>row.item_id),['111','222']);
    const run=JSON.parse(texts[`tidaltales-comments/runs/${zs.batch.name}/run.json`]);
    assert.deepEqual([run.videos.saved_first,run.videos.first_pass_complete],[2,true]);
});
test('a refused batch request in the background is retried, not scrolled',async()=>{
    const {zs,context}=harness();await zs.ready;await zs.batch_ready;
    zs.sleep=async()=>{};zs.BATCH_PAUSE_MS=[0,0];zs.BATCH_RATE_LIMIT_WAIT_MS=0;
    context.AbortSignal={timeout:()=>null};
    context.fetch=async()=>({ok:true,status:200,text:async()=>''});
    await zs.job_create({source:'links',text:'https://www.tiktok.com/@a/video/111'});await zs.batch_run;
    assert.deepEqual([zs.batch.items[0].state,zs.batch.items[0].attempts,zs.batch.state],['failed',3,'paused']);
});
test('private videos and their comments are not stored; the batch skips them',async()=>{
    const {zs,tables,context}=harness();await zs.ready;await zs.batch_ready;
    vm.runInContext(fs.readFileSync('modules/tiktok.js','utf8'),context);
    zs.sleep=async()=>{};zs.BATCH_PAUSE_MS=[0,0];
    context.AbortSignal={timeout:()=>null};
    const requested=[];
    const pages={'/@_/video/999':videoPage({id:'999',author:{uniqueId:'p',privateAccount:true}}),
        '/api/comment/list/':{status_code:0,comments:[{cid:'1',aweme_id:'999',text:'x'}],has_more:0,cursor:1,total:1}};
    context.fetch=async url=>{const path=new URL(url).pathname;requested.push(path);const body=pages[path];return {ok:true,status:200,text:async()=>typeof body==='string'?body:JSON.stringify(body)};};
    await zs.job_create({source:'links',text:'999'});await zs.batch_run;
    assert.deepEqual([zs.batch.items[0].state,zs.batch_status().skipped],['skipped',1]);
    // The media pass and the comment pass each fetch the video page; the comments never.
    assert.deepEqual(requested,['/@_/video/999','/@_/video/999']);
    // Passive capture: a comment arriving after its private video is dropped too.
    await zs.parse_request(JSON.stringify(pages['/api/comment/list/']),'https://www.tiktok.com/@_/video/999',
        'https://www.tiktok.com/api/comment/list/?aweme_id=999',-1);
    assert.equal(tables.items.rows.length,0);
});
test('a captcha in a loader tab shows "!" on the toolbar until solved or closed',async()=>{
    const {zs,badge}=await batchHarness({});
    zs.captcha_seen(7,true);
    assert.deepEqual([badge.text,badge.color,zs.captcha_tab],['!','#c62828',7]);
    zs.captcha_seen(8,false);   // another tab's all-clear changes nothing
    assert.equal(badge.text,'!');
    zs.captcha_seen(7,false);
    assert.deepEqual([badge.text,badge.title,zs.captcha_tab],['',null,null]);
});

test('the toolbar badge shows batch progress, red when paused',async()=>{
    const {zs,badge}=await batchHarness({222:{message:'TikTok stopped answering (rate limit or captcha).'}});
    await zs.job_create({source:'links',text:'https://www.tiktok.com/@a/video/111\nhttps://www.tiktok.com/@b/video/222'});await zs.batch_run;
    // 222 is refused three times, counts as failed, and the batch pauses.
    assert.deepEqual([badge.text,badge.color],['2/2','#c62828']);
    zs.batch.items[1].state='done';zs.batch.state='done';await zs.batch_save();
    assert.equal(badge.text,'✓');
});
test('deleted videos are skipped with their cause; other TikTok codes are reported',async()=>{
    const {zs,context}=harness();await zs.ready;await zs.batch_ready;
    vm.runInContext(fs.readFileSync('modules/tiktok.js','utf8'),context);
    zs.sleep=async()=>{};zs.BATCH_PAUSE_MS=[0,0];
    context.AbortSignal={timeout:()=>null};
    const detail=(id,code,msg)=>`<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({__DEFAULT_SCOPE__:{'webapp.video-detail':{statusCode:code,statusMsg:msg}}})}</script>`;
    const requested=[];
    context.fetch=async url=>{const {pathname}=new URL(url);requested.push(pathname);
        const body=pathname==='/@_/video/111'?detail('111',10204,"item doesn't exist"):pathname==='/@_/video/222'?detail('222',10216,'blocked'):
            JSON.stringify({status_code:0,comments:[],has_more:0,cursor:0,total:0});
        return {ok:true,status:200,text:async()=>body};};
    await zs.job_create({source:'links',text:'111\n222'});await zs.batch_run;
    const [deleted,blocked]=zs.batch.items;
    assert.deepEqual([deleted.state,deleted.reason],['skipped','deleted']);
    assert.match(deleted.message,/does not exist/);
    // Not mapped: TikTok's code and words reach the report; comments are still tried.
    assert.equal(blocked.state,'failed');
    assert.match(blocked.message,/status 10216 \(blocked\)/);
    assert.ok(requested.includes('/api/comment/list/'));
    assert.equal(requested.filter(path=>path==='/@_/video/111').length,2); // media pass + comment pass
});
test('video status reports the newest capture of a video and its files',async()=>{
    const {zs,tables}=harness();await zs.ready;
    tables.items.rows.push({id:1,item_id:'700',source_platform:'tiktok.com',timestamp_collected:1,download_status:'failed',local_files:[]},
        {id:2,item_id:'700',source_platform:'tiktok.com',timestamp_collected:2,download_status:'complete',
            local_files:[{filename:'x.mp4',type:'video',status:'complete'}]},
        {id:3,item_id:'700',source_platform:'tiktok.com',timestamp_collected:3,download_status:'not_applicable',data:{_tt_type:'comment'}});
    assert.deepEqual(JSON.parse(JSON.stringify(await zs.video_status('700'))),
        {status:'complete',error:null,files:[{type:'video',status:'complete',error:null}]});
    assert.equal(await zs.video_status('999'),null);
});
test('a batch video runs as long as it progresses and stops when it stalls',async()=>{
    const {zs,context}=harness();await zs.ready;await zs.batch_ready;
    // The background runs in its own context, with its own Date.
    const ContextDate=vm.runInContext('Date',context);
    let clock=0;const realNow=ContextDate.now;ContextDate.now=()=>clock;
    try {
        zs.BATCH_PAUSE_MS=[0,0];zs.BATCH_STALL_MS=5000;
        // Each status poll is one second; the loader progresses for 20 s (past the 5 s stall limit), then hangs.
        zs.sleep=async ms=>{clock+=ms;};
        let polls=0;
        zs.batch_controller=async()=>async message=>{
            if(message.action==='stop') return {state:'stopped'};
            polls++;return {state:'running',requests:Math.min(polls,20),comments:0,replies:0,message:'Loading…'};
        };
        await zs.job_create({source:'links',text:'https://www.tiktok.com/@a/video/111'});await zs.batch_run;
        const item=zs.batch.items[0];
        assert.ok(polls>20&&polls<30,`polls ${polls}`);
        assert.match(item.message,/No progress for 0\.0833/);
    } finally { ContextDate.now=realNow; }
});

test('dashboard lists a hashtag\'s videos and counts each video\'s comments',async()=>{
    const {zs,tables}=harness();await zs.ready;
    const row=(item_id,extra)=>tables.items.rows.push({id:tables.items.rows.length+1,item_id,source_platform:'tiktok.com',timestamp_collected:1,...extra});
    const video=(id,extra={})=>row(id,{data:{id,_tt_type:'video',desc:'d'+id,author:{uniqueId:'a'},stats:{commentCount:10},
        video:{cover:id==='2'?'javascript:x':'https://p16.example/c.jpg'}},download_status:'not_applicable',candidate_hashtag:'afd',...extra});
    video('1');video('2');video('3',{candidate_hashtag:'cdu'});
    row('1',{data:{id:'1',_tt_type:'video',author:{uniqueId:'a'}},download_status:'complete'});
    // One row per comment (since 2.14); c2 belongs to video 2.
    for(const [cid,aweme_id] of [['c1','1'],['c3','1'],['c2','2']]) row(cid,{data:{_tt_type:'comment',aweme_id,cid},download_status:'not_applicable'});
    assert.deepEqual(JSON.parse(JSON.stringify(await zs.dashboard_hashtags())),[{tag:'afd',videos:2,first:1,last:1},{tag:'cdu',videos:1,first:1,last:1}]);
    const cards=JSON.parse(JSON.stringify(await zs.dashboard_videos({tag:'afd'})));
    assert.deepEqual(cards.map(card=>[card.id,card.author,card.comments,card.cover,card.url]),[
        ['1','a',10,'https://p16.example/c.jpg','https://www.tiktok.com/@a/video/1'],['2','a',10,'','https://www.tiktok.com/@a/video/2']]);
    // The job's first video never finishes here, so the second stays queued.
    zs.batch_controller=()=>()=>new Promise(()=>{});
    await zs.job_create({source:'links',text:'1\n9'});
    assert.deepEqual(JSON.parse(JSON.stringify(await zs.dashboard_videos({job:zs.batch.id}))).map(card=>[card.id,card.url]),
        [['1','https://www.tiktok.com/@a/video/1'],['9','https://www.tiktok.com/@_/video/9']]);
    const progress=JSON.parse(JSON.stringify(await zs.dashboard_progress(['1','2','9'],zs.batch.id)));
    assert.deepEqual([progress.comments,progress.media,progress.run['9'].state],[{1:2,2:1},{1:'complete'},'pending']);
});

// A hashtag job's search: the loader "finds" videos 'b' then 'a' (stored as candidates now).
function fakeSearch(h,found=['b','a']){
    const {zs,tables}=h;
    zs.wait_for_tab_load=()=>async()=>{};zs.SEARCH_POLL_MS=0;
    zs.loader_command=async(tabId,message)=>{
        if(message.action==='start') for(const id of found) tables.items.rows.push({id:tables.items.rows.length+1,item_id:id,candidate_hashtag:'afd',
            timestamp_collected:Date.now(),source_platform:'tiktok.com',download_status:'not_applicable',data:{_tt_type:'video',id,author:{uniqueId:'u'+id}}});
        return message.action==='start'?{state:'running',videos:found.length}:{state:'done',message:'The list ended.'};
    };
}
test('a hashtag job freezes what its search found, in TikTok\'s order, then collects it',async()=>{
    const h=await batchHarness({});const {zs,tables,texts,opened}=h;
    fakeSearch(h);
    // Found by an earlier search: not part of this job's frame.
    tables.items.rows.push({id:1,item_id:'old',candidate_hashtag:'afd',timestamp_collected:1,source_platform:'tiktok.com',download_status:'not_applicable',data:{_tt_type:'video',id:'old'}});
    await assert.rejects(zs.job_create({source:'hashtag',tag:'two words'}),/Enter one hashtag/);
    const {id,name}=await zs.job_create({source:'hashtag',tag:' #AfD ',limits:{repliesPerComment:'0'}});
    await zs.batch_run;await zs.batch_run;
    const job=zs.job(id);
    assert.match(name,/^afd-\d{8}-\d{4}$/);
    assert.deepEqual(JSON.parse(JSON.stringify(job.frame.map(entry=>[entry.videoId,entry.rank]))),[['b',1],['a',2]]);
    assert.deepEqual(JSON.parse(JSON.stringify([job.state,opened.map(url=>url.split('?')[0])])),['done',['https://www.tiktok.com/@ub/video/b','https://www.tiktok.com/@ua/video/a']]);
    const frame=texts[`${job.folder}/frame.jsonl`].trim().split('\n').map(line=>JSON.parse(line));
    assert.deepEqual(frame.map(record=>[record.rank,record.post_id]),[[1,'b'],[2,'a']]);
    const run=JSON.parse(texts[`${job.folder}/run.json`]);
    assert.deepEqual([run.type,run.search.hashtag,run.search.found,run.sample.rule,run.limits.repliesPerComment,Boolean(run.started_at),run.client.plugin_version],
        ['hashtag','afd',2,'all videos found',0,true,'9.9.9']);
});
test('a reviewed hashtag job collects only the selected videos; jobs queue one at a time',async()=>{
    const h=await batchHarness({});const {zs,opened}=h;
    fakeSearch(h);
    const first=await zs.job_create({source:'hashtag',tag:'afd',review:true});
    await zs.batch_run;
    assert.equal(zs.job(first.id).state,'review');
    assert.equal(zs.batch_status(zs.job(first.id)).total,2);
    // While one job collects (held at video 'a'), a new one waits.
    let release;const gate=new Promise(resolve=>{release=resolve;});
    const controller=zs.batch_controller;zs.batch_controller=async item=>{if(item.videoId==='a') await gate;return controller(item);};
    await zs.job_collect(first.id,['a']);
    const second=await zs.job_create({source:'links',text:'https://www.tiktok.com/@c/video/333'});
    assert.equal(second.state,'queued');
    const firstRun=zs.batch_run;release();await firstRun;await zs.batch_run;
    assert.deepEqual([zs.job(first.id).state,zs.job(first.id).sample.rule,zs.job(second.id).state],['done','selected by the researcher from 2 found','done']);
    assert.deepEqual(opened.map(url=>url.split('/').pop()),['a','333']);
    assert.deepEqual(JSON.parse(JSON.stringify(zs.jobs_status().map(job=>job.id))),[second.id,first.id]);
});

test('a video\'s progress (finished threads, list position) is remembered and cleared with the collection',async()=>{
    const {zs,tables}=harness();await zs.ready;
    await zs.video_progress_save('700',['c1','c2'],150);await zs.video_progress_save('700',['c2',3],null);
    const known=JSON.parse(JSON.stringify(await zs.known_comments('700')));
    assert.deepEqual([known.finished,known.cursor],[['c1','c2','3'],150]);
    assert.deepEqual(JSON.parse(JSON.stringify(await zs.known_comments('701'))).cursor,0);
    tables.items.rows.push({id:1,item_id:'c1',data:{_tt_type:'comment',aweme_id:'700',cid:'c1'}});
    await zs.clear_collection();
    assert.equal(tables.items.rows.length,0);
    assert.equal(tables.settings.rows.some(row=>/^(finished-threads|list-cursor):/.test(row.key)),false);
    assert.ok(tables.settings.rows.some(row=>row.key==='session'));
});

test('a comment has one row: a later visit updates it, and old duplicates are removed',async()=>{
    const {zs,tables,context}=harness({tabUrl:'https://www.tiktok.com/@a/video/700'});await zs.ready;
    let likes=1;
    zs.parse_tiktok=()=>[{id:'c1',cid:'c1',_tt_type:'comment',aweme_id:'700',digg_count:likes}];
    const parse=()=>zs.parse_request('{}','','https://www.tiktok.com/api/comment/list/',2);
    await parse();await zs.nav_handler(2);likes=5;await parse();await zs.nav_handler(2);await parse();
    assert.deepEqual(tables.items.rows.map(row=>[row.item_id,row.data.digg_count]),[['c1',5]]);
    // Rows stored by earlier versions: the newest of each comment stays.
    const row=(id,item_id,time)=>({id,item_id,source_platform:'tiktok.com',timestamp_collected:time,data:{_tt_type:'comment',cid:item_id}});
    tables.items.rows.push(row(10,'c2',1),row(11,'c2',3),row(12,'c2',2),{id:13,item_id:'v',timestamp_collected:1,source_platform:'tiktok.com',data:{_tt_type:'video'}});
    assert.equal(await context.dedupeComments(tables.items),2);
    assert.deepEqual(tables.items.rows.map(row=>row.id).slice(1),[11,13]);
});

test('a commenter\'s avatar is stored once, only from TikTok\'s CDN, and reaches the viewer',async()=>{
    const {zs,tables,context}=harness();await zs.ready;
    const fetched=[];
    context.fetch=async url=>{fetched.push(url);return {ok:true,blob:async()=>({type:'image/jpeg',size:3000})};};
    const user=(uid,host='p16-sign.tiktokcdn-eu.com')=>({uid,unique_id:'u'+uid,avatar_thumb:{url_list:[`https://${host}/a.image?x`,`https://${host}/a.jpeg?x`]}});
    zs.queue_avatar(user('1'));zs.queue_avatar(user('1'));zs.queue_avatar(user('2','evil.example'));zs.queue_avatar({uid:'3'});
    tables.items.rows.push({id:1,item_id:'c1',source_platform:'tiktok.com',data:{_tt_type:'comment',cid:'c1',aweme_id:'700',user:user('1')}});
    await new Promise(resolve=>setTimeout(resolve,10));
    // The JPEG link (Firefox cannot show TikTok's HEIC ".image").
    assert.deepEqual(fetched,['https://p16-sign.tiktokcdn-eu.com/a.jpeg?x']);
    const data=await zs.video_comments('700');
    assert.deepEqual([Object.keys(data.avatars),data.threads[0].uid,fetched.length],[['1'],'1',1]);
});

test('a collection run from before 2.23 becomes the first job, paused if it was running',async()=>{
    const legacy={id:'batch-1',name:'afd-dez',folder:'tidaltales-comments/runs/afd-dez',createdAt:1,state:'running',message:'',
        items:[{videoId:'1',url:'https://www.tiktok.com/@a/video/1',state:'running',attempts:1}]};
    const {zs,tables}=harness({tables:{settings:{rows:[{key:'batch',value:legacy}]}}});await zs.ready;await zs.batch_ready;
    assert.deepEqual(JSON.parse(JSON.stringify([zs.jobs.length,zs.batch.type,zs.batch.state,zs.batch.items[0].state,zs.batch.events])),
        [1,'links','paused','pending',{captchas:0,rateLimits:0}]);
    assert.ok(tables.settings.rows.some(row=>row.key==='jobs'));
});
