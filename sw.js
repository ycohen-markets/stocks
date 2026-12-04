// Network-first, and always ask the server for the newest version (no stale HTTP cache);
// fall back to the saved copy only when offline.
// The cache key ignores "?t=..." so each data file is saved once, not once per visit.
const C='st-v3';
self.addEventListener('install',e=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==C).map(k=>caches.delete(k)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{
  const u=new URL(e.request.url);
  if(e.request.method!=='GET' || u.origin!==location.origin) return;
  const key=u.origin+u.pathname;
  e.respondWith(fetch(e.request,{cache:'no-cache'}).then(r=>{ if(r.ok){ const c=r.clone(); e.waitUntil(caches.open(C).then(x=>x.put(key,c)).catch(()=>{})); } return r; }).catch(()=>caches.match(key)));
});
