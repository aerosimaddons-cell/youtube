const CACHE='reelvault-shell-v11';
const ASSETS=['./','./index.html','./logo.svg','./manifest.webmanifest','./effects.js','./extras.js','./config.js'];
self.addEventListener('install',event=>event.waitUntil(caches.open(CACHE).then(c=>c.addAll(ASSETS)).then(()=>self.skipWaiting())));
self.addEventListener('activate',event=>event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',event=>{
 const su=new URL(event.request.url);
 if(event.request.method==='POST'&&su.pathname.endsWith('/share-target')){event.respondWith((async()=>{const fd=await event.request.formData();const c=await caches.open('rv-share');for(const f of fd.getAll('videos'))await c.put('/shared/'+Date.now()+Math.random().toString(36).slice(2),new Response(f,{headers:{'x-name':encodeURIComponent(f.name),'content-type':f.type}}));const link=[fd.get('url'),fd.get('text')].filter(Boolean).join(' ');return Response.redirect(new URL('./?share='+encodeURIComponent(link),self.registration.scope).href,303)})());return}
 const req=event.request;
 if(req.method!=='GET'||new URL(req.url).origin!==location.origin)return;
 event.respondWith(caches.match(req).then(hit=>hit||fetch(req).then(res=>{if(res.ok){const copy=res.clone();caches.open(CACHE).then(c=>c.put(req,copy))}return res}).catch(()=>caches.match('./index.html'))));
});