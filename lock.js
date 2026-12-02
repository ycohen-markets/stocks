/* Lock screen (נעילה בקוד) – optional, set in Settings.
   The code itself is never stored: only a salted PBKDF2 hash (150,000 rounds) stays in this browser.
   After many wrong tries the screen waits longer and longer.
   "Forgot the code" removes the lock AND wipes the twelvedata key from this device,
   so nobody can get past the lock and still use your private data. */
(function(){
'use strict';
var K='st_lock', AWAY_MS=60*1000, ITER=150000;
var ok=!!(window.crypto&&crypto.subtle&&crypto.getRandomValues&&window.TextEncoder&&window.isSecureContext!==false);
function get(){ try{ var v=JSON.parse(localStorage.getItem(K)); return v&&v.hash&&v.salt?v:null; }catch(e){ return null; } }
function put(v){ try{ if(v) localStorage.setItem(K,JSON.stringify(v)); else localStorage.removeItem(K); return true; }catch(e){ return false; } }
function b64(buf){ var a=new Uint8Array(buf), s=''; for(var i=0;i<a.length;i++) s+=String.fromCharCode(a[i]); return btoa(s); }
function unb64(s){ var t=atob(s), a=new Uint8Array(t.length); for(var i=0;i<t.length;i++) a[i]=t.charCodeAt(i); return a; }
function derive(pin,salt,iter){
  return crypto.subtle.importKey('raw',new TextEncoder().encode(pin),'PBKDF2',false,['deriveBits'])
    .then(function(k){ return crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',salt:salt,iterations:iter},k,256); }).then(b64);
}
function same(a,b){ if(a.length!==b.length) return false; var r=0; for(var i=0;i<a.length;i++) r|=a.charCodeAt(i)^b.charCodeAt(i); return r===0; }
function check(pin){ var L=get(); if(!L) return Promise.resolve(true); return derive(pin,unb64(L.salt),L.iter||ITER).then(function(h){ return same(h,L.hash); }); }
function setPin(pin){ var salt=crypto.getRandomValues(new Uint8Array(16)); return derive(pin,salt,ITER).then(function(h){ return put({v:1,salt:b64(salt),iter:ITER,hash:h,fails:0,until:0}); }); }

/* ---- the screen ---- */
var scr=document.createElement('div'); scr.id='lockScr'; scr.className='lockscr hidden'; scr.setAttribute('dir','rtl');
scr.innerHTML='<div class="lockbox" role="dialog" aria-modal="true" aria-labelledby="lockTtl">'+
  '<div class="lockico">🔒</div><h2 id="lockTtl" style="margin:0">האפליקציה נעולה</h2>'+
  '<p id="lockMsg" class="hint" style="margin:0"></p>'+
  '<input id="lockIn" type="password" inputmode="numeric" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="20">'+
  '<button id="lockGo" class="pri" type="button">כניסה</button>'+
  '<div id="lockErr" class="err"></div>'+
  '<button id="lockCancel" type="button" class="hidden">ביטול</button>'+
  '<button id="lockForgot" type="button" class="lklink">שכחתי את הקוד</button></div>';
document.body.appendChild(scr);
function q(id){ return document.getElementById(id); }
var mode='', first='', busy=false, hiddenAt=0, after=null, forgotFrom='';
function inert(on){ Array.prototype.forEach.call(document.body.children,function(el){ if(el!==scr){ if(on) el.setAttribute('inert',''); else el.removeAttribute('inert'); } }); }

function show(m,opts){
  mode=m; first=''; after=(opts&&opts.after)||null;
  var t={unlock:'האפליקציה נעולה',set1:'בחירת קוד נעילה',set2:'בחירת קוד נעילה',verify:'הקוד הנוכחי',forgot:'שכחת את הקוד?'}[m];
  var msg={unlock:'הקלד את הקוד כדי להיכנס.',set1:'בחר קוד של 4 ספרות לפחות (אפשר גם אותיות).',set2:'הקלד את אותו קוד שוב, לאישור.',verify:'הקלד את הקוד הנוכחי.',
    forgot:'אפשר לבטל את הנעילה. כדי שאף אחד אחר לא יוכל לעקוף אותה, זה ימחק מהמכשיר את מפתח הגישה של טוולב דאטה (תצטרך להדביק אותו שוב). ההערות, הסימונים והנתונים נשארים.'}[m];
  q('lockTtl').textContent=t; q('lockMsg').textContent=msg; q('lockErr').textContent='';
  q('lockIn').value=''; q('lockIn').classList.toggle('hidden',m==='forgot');
  q('lockGo').textContent=m==='unlock'?'כניסה':m==='forgot'?'כן, בטל את הנעילה ומחק את המפתח':m==='set2'?'שמור':'המשך';
  q('lockCancel').classList.toggle('hidden',m==='unlock');
  q('lockForgot').classList.toggle('hidden',!(m==='unlock'||m==='verify'));
  scr.classList.remove('hidden'); document.documentElement.classList.add('locked'); inert(true);
  if(m!=='forgot') setTimeout(function(){ try{ q('lockIn').focus(); }catch(e){} },50);
}
function hide(){ scr.classList.add('hidden'); document.documentElement.classList.remove('locked'); inert(false); mode=''; first=''; q('lockIn').value=''; refreshSettings(); }
function wait(L){ var s=Math.ceil((((L&&L.until)||0)-Date.now())/1000); return s>0?s:0; }
function fail(){
  var L=get(); if(!L) return; L.fails=(L.fails||0)+1;
  if(L.fails>=5) L.until=Date.now()+Math.min(3600,30*Math.pow(2,L.fails-5))*1000;
  put(L); var w=wait(L);
  q('lockErr').textContent=w?('קוד שגוי. נסה שוב בעוד '+(w>=60?Math.ceil(w/60)+' דקות':w+' שניות')+'.'):'קוד שגוי.';
}
function go(){
  if(busy) return; var v=q('lockIn').value; var err=q('lockErr');
  if(mode==='forgot'){
    try{ var d=JSON.parse(localStorage.getItem('stocktracker_v1')||'null'); if(d&&typeof d==='object'){ d.apiKey=''; localStorage.setItem('stocktracker_v1',JSON.stringify(d)); } localStorage.setItem('st_lock_wipe','1'); }catch(e){}
    put(null); location.reload(); return;
  }
  if(mode==='set1'){ if(v.length<4){ err.textContent='הקוד צריך להיות באורך 4 לפחות.'; return; } first=v; var f=first; show('set2',{after:after}); first=f; return; }
  if(mode==='set2'){ if(v!==first){ err.textContent='הקודים לא זהים. מתחילים מחדש.'; var a=after; setTimeout(function(){ show('set1',{after:a}); },900); return; }
    busy=true; q('lockGo').disabled=true; err.textContent='שומר…';
    setPin(v).then(function(saved){ busy=false; q('lockGo').disabled=false; if(!saved){ err.textContent='לא הצלחתי לשמור בדפדפן הזה.'; return; } hide(); note('הנעילה הופעלה. מעכשיו האפליקציה תבקש את הקוד בכל פתיחה, ואחרי דקה ברקע.'); })
      .catch(function(){ busy=false; q('lockGo').disabled=false; err.textContent='לא הצלחתי לשמור את הקוד.'; });
    return; }
  // unlock / verify
  var L=get(); if(!L){ hide(); return; }
  var w=wait(L); if(w){ err.textContent='יותר מדי ניסיונות. נסה שוב בעוד '+(w>=60?Math.ceil(w/60)+' דקות':w+' שניות')+'.'; return; }
  if(!v) return;
  busy=true; q('lockGo').disabled=true; err.textContent='בודק…';
  check(v).then(function(good){
    busy=false; q('lockGo').disabled=false;
    if(!good){ q('lockIn').value=''; fail(); return; }
    var L2=get(); if(L2){ L2.fails=0; L2.until=0; put(L2); }
    var next=after; if(mode==='unlock') hide(); else if(next) next(); else hide();
  }).catch(function(){ busy=false; q('lockGo').disabled=false; err.textContent='משהו השתבש בבדיקה. נסה שוב.'; });
}
q('lockGo').addEventListener('click',go);
q('lockIn').addEventListener('keydown',function(e){ if(e.key==='Enter'){ e.preventDefault(); go(); } });
q('lockCancel').addEventListener('click',function(){ if(mode==='forgot'&&forgotFrom==='unlock'&&get()){ show('unlock'); return; } hide(); });
q('lockForgot').addEventListener('click',function(){ forgotFrom=mode; show('forgot'); });

/* ---- lock on open, and again after a minute in the background ---- */
if(get()&&ok) show('unlock');
document.addEventListener('visibilitychange',function(){
  if(document.hidden){ hiddenAt=Date.now(); return; }
  if(get()&&ok&&mode===''&&hiddenAt&&Date.now()-hiddenAt>AWAY_MS) show('unlock');
});
window.addEventListener('pageshow',function(e){ if(e.persisted&&get()&&ok&&mode==='') show('unlock'); });

/* ---- the Settings part ---- */
function note(t){ var s=q('lockState'); if(s){ s.textContent=t; s.dataset.note='1'; } }
function refreshSettings(){
  var st=q('lockState'); if(!st) return; var on=!!get();
  if(!ok){ st.textContent='הדפדפן הזה לא תומך בנעילה.'; ['lockSet','lockOff','lockNow'].forEach(function(id){ var b=q(id); if(b) b.classList.add('hidden'); }); return; }
  if(!st.dataset.note) st.textContent=on?'הנעילה פעילה: האפליקציה מבקשת קוד בכל פתיחה, ואחרי דקה ברקע.':'הנעילה כבויה. אם תפעיל אותה, האפליקציה תבקש קוד בכל פתיחה בטלפון הזה.';
  st.dataset.note='';
  q('lockSet').textContent=on?'שינוי הקוד':'הפעלת נעילה בקוד';
  q('lockOff').classList.toggle('hidden',!on); q('lockNow').classList.toggle('hidden',!on);
}
function bind(){
  if(mode) inert(true); // the rest of the page exists only now
  if(!q('lockSet')) return;
  q('lockSet').addEventListener('click',function(){ if(get()) show('verify',{after:function(){ show('set1'); }}); else show('set1'); });
  q('lockOff').addEventListener('click',function(){ show('verify',{after:function(){ put(null); hide(); note('הנעילה בוטלה.'); }}); });
  q('lockNow').addEventListener('click',function(){ if(get()) show('unlock'); });
  refreshSettings();
}
if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',bind); else bind();
})();
