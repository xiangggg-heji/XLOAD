
/* L · Pocket Companion — Service Worker（离线优先 · 安全更新）
 * 改了 sw.js 本身或想强制所有设备换新缓存时，把 VERSION 加 1 即可。
 * v12：导航缓存先校验外壳完整（含 window.__appReady=1），坏的缓存直接丢弃走网络；
 * 安装成功后立即 skipWaiting 接管，避免旧坏缓存一直占着不放。
 * v13：安装时 index.html 拉取失败会重试 3 次（手机网络不稳导致 1.48MB 拉取失败时，旧版会整个安装失败、旧 SW 永远不换）。 */
const VERSION='v13';
const CACHE='l-companion-'+VERSION;          // 程序外壳（随版本更换）
const RUNTIME='l-companion-runtime';         // 运行时资源（图片、字体等，跨版本保留）
const KEEP=[CACHE,RUNTIME];
const RUNTIME_MAX=150;                       // 运行时缓存最多条数，防止撑爆 iPhone 存储
const CORE=['./index.html','./manifest.json','./idle.png','./avatar.png'];
/* 页面里实际使用的是带 ?v=9 的地址，且表情立绘会随机切换：一并预缓存，首次联网后断网也能完整显示 */
const MOODS=['idle','happy','cute','shy','smile','worry','okfine','eyes_closed','side','cry'];
const ASSETS=['avatar','cute'].concat(MOODS).map(n=>'./'+n+'.png?v=9').concat(['./avatar.png','./cute.png']);
const FONT_HOSTS=['fonts.googleapis.com','fonts.gstatic.com'];
/* 同源下的 AI / 接口路径：永远不缓存、不拦截，避免旧缓存伪装成功 */
const NO_CACHE=/^\/(api|v1|ai|chat|completions?)(\/|$)/i;
const OFFLINE_HTML='<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>离线</title><body style="font-family:-apple-system,sans-serif;text-align:center;padding:40vh 24px 0;color:#555">您已离线，且没有缓存 APP；<br>请联网后重新打开 APP。</body>';

/* ---------- 安装：把新版本完整缓存好；失败则放弃本次更新，旧版本继续可用 ---------- */
self.addEventListener('install',event=>{
event.waitUntil((async()=>{
try{
const cache=await caches.open(CACHE);
let res=null,lastErr=null;
for(let a=0;a<3&&!res;a++){try{const r=await fetch('./index.html',{cache:'reload'});if(r&&r.ok)res=r;else lastErr=new Error('index.html 预缓存失败');}catch(e){lastErr=e;if(a<2)await new Promise(r=>setTimeout(r,800));}}
if(!res)throw lastErr||new Error('index.html 预缓存失败');
await cache.put('./index.html',res.clone());
await cache.put('./',res);
for(const f of CORE.slice(1).concat(ASSETS)){try{await cache.add(new Request(f,{cache:'reload'}))}catch(_){}}   // 单个资源失败不影响整体安装
self.skipWaiting();   // v12：新版装好立即接管，坏缓存不等人
}catch(err){
try{await caches.delete(CACHE)}catch(_){}
throw err; // 安装失败 → 浏览器继续使用旧版 Service Worker，不影响现有使用
}
/* v12 已改为安装成功后立即 skipWaiting（见上）；旧版等完全关闭才接管的做法会让坏缓存一直占着 */
})());
});

/* ---------- 激活：新版缓存就绪后才清理旧缓存 ---------- */
self.addEventListener('activate',event=>{
event.waitUntil((async()=>{
const keys=await caches.keys();
await Promise.all(keys.filter(k=>k.startsWith('l-companion-')&&!KEEP.includes(k)).map(k=>caches.delete(k)));
await self.clients.claim();
})());
});

/* ---------- 页面消息：SKIP_WAITING 立即启用新版 / GET_VERSION 查询版本 ---------- */
self.addEventListener('message',event=>{
const d=event.data||{};
if(d.type==='SKIP_WAITING')self.skipWaiting();
if(d.type==='GET_VERSION'&&event.source)event.source.postMessage({type:'SW_VERSION',version:VERSION});
});

/* ---------- 请求拦截 ---------- */
self.addEventListener('fetch',event=>{
const req=event.request;
if(req.method!=='GET')return;                       // POST（AI 请求等）一律放行
if(req.headers.has('range'))return;                 // 音视频分段请求交给浏览器
const url=new URL(req.url);
const sameOrigin=url.origin===self.location.origin;
if(!sameOrigin&&!FONT_HOSTS.includes(url.hostname))return;   // 其他跨域（含 AI 服务）不拦截
if(sameOrigin&&NO_CACHE.test(url.pathname))return;           // 同源接口不缓存
if(req.mode==='navigate'){event.respondWith(handleNavigate(event));return}
event.respondWith(handleAsset(event,req,sameOrigin));
});

const isCore=url=>CORE.concat(ASSETS).some(f=>new URL(f,self.location).href===url)||url===new URL('./',self.location).href;

/* 打开页面：外壳优先读缓存，同时后台检查更新 */
/* v12：缓存的外壳必须含主程序标记才算有效，否则是坏缓存，不能提供 */
async function shellOK(res){if(!res)return null;try{const t=await res.clone().text();return t.indexOf('window.__appReady=1')>=0?res:null;}catch(_){return null;}}
async function handleNavigate(event){
const cached=(await shellOK(await caches.match('./index.html')))||(await shellOK(await caches.match('./')));
if(cached){event.waitUntil(updateShell());return cached}
/* 缓存的外壳损坏时删掉它，走网络拿新的，别再继续提供坏文件 */
try{const keys=await caches.keys();for(const k of keys){const c=await caches.open(k);for(const u of ['./index.html','./']){const r=await c.match(u);if(r&&!(await shellOK(r)))await c.delete(u);}}}catch(_){}
try{
const res=await fetch(event.request);
if(res&&res.ok)event.waitUntil(updateShell());
return res;
}catch(_){
return new Response(OFFLINE_HTML,{status:200,headers:{'Content-Type':'text/html;charset=utf-8'}});
}
}

/* 后台更新外壳；内容真的变了才通知页面「新版本已下载」 */
async function updateShell(){
try{
const res=await fetch('./index.html',{cache:'no-cache'});
if(!res.ok||!(res.headers.get('content-type')||'').includes('text/html'))return;   // 防止把断网认证页等写进缓存
const cache=await caches.open(CACHE);
const oldRes=await cache.match('./index.html');
const [nb,ob]=await Promise.all([res.clone().arrayBuffer(),oldRes?oldRes.arrayBuffer():Promise.resolve(null)]);
let changed=!ob;
if(ob){
const h=async b=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',b))).join(',');
changed=(await h(nb))!==(await h(ob));
}
if(!changed)return;
await cache.put('./index.html',res.clone());
await cache.put('./',res);
const cs=await self.clients.matchAll({type:'window'});
cs.forEach(c=>c.postMessage({type:'SHELL_UPDATED',version:VERSION}));
}catch(_){/* 网络不可用：保持现有缓存 */}
}

/* 其他资源：优先缓存，同时后台刷新（stale-while-revalidate） */
async function handleAsset(event,req,sameOrigin){
const cached=(await caches.match(req))||(sameOrigin?await caches.match(req,{ignoreSearch:true}):undefined);   // 版本参数变化时仍可离线回退
const fetching=fetch(req,{cache:'no-cache'}).then(async res=>{
if(res&&(res.status===200||res.type==='opaque')){
const name=sameOrigin&&isCore(req.url)?CACHE:RUNTIME;
try{
const cache=await caches.open(name);
await cache.put(req,res.clone());
if(name===RUNTIME)trimRuntime(cache);
}catch(_){/* 存储空间不足时忽略，不影响正常显示 */}
}
return res;
}).catch(()=>null);
if(cached){event.waitUntil(fetching);return cached}
const res=await fetching;
return res||new Response('',{status:504,statusText:'Offline'});
}

async function trimRuntime(cache){
try{
const keys=await cache.keys();
for(let i=0;i<keys.length-RUNTIME_MAX;i++)await cache.delete(keys[i]);
}catch(_){}
}

