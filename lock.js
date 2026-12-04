/* Lock screen (נעילה בקוד, ואפשר גם טביעת אצבע / זיהוי פנים) – optional, set in Settings.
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
function setPin(pin){ var old=get(); var salt=crypto.getRandomValues(new Uint8Array(16)); return derive(pin,salt,ITER).then(function(h){ var L={v:1,salt:b64(salt),iter:ITER,hash:h,fails:0,until:0}; if(old&&old.bio) L.bio=old.bio; return put(L); }); }

/* ---- fingerprint / Face ID (WebAuthn, the phone's own biometric unlock) ----
   The phone keeps a private key that it uses only after your finger/face is checked.
   Here we keep just its public key, and check the phone's signature on a fresh random challenge. */
var bioOk=false, bioKnown=false;
try{ if(ok&&window.PublicKeyCredential&&PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable) PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().then(function(v){ bioOk=!!v; bioKnown=true; refreshSettings(); if(mode==='unlock'&&!v) show('unlock',{noAuto:true}); }).catch(function(){ bioKnown=true; }); else bioKnown=true; }catch(e){ bioKnown=true; }
function hasBio(){ var L=get(); return !!((bioOk||!bioKnown)&&L&&L.bio&&L.bio.id&&L.bio.pk); }
(function(){ var L=get(); if(L&&L.bio&&!L.bio.pk){ delete L.bio; L.bioRedo=1; put(L); } })(); // an old fingerprint without a checkable key: remove it, and ask to add it again // a saved fingerprint is trusted right away, without waiting for the slow check
function sha256(buf){ return crypto.subtle.digest('SHA-256',buf); }
function cat(a,b){ var o=new Uint8Array(a.byteLength+b.byteLength); o.set(new Uint8Array(a),0); o.set(new Uint8Array(b),a.byteLength); return o; }
function derToRaw(der){ // ECDSA signature: DER -> r||s (64 bytes)
  var d=new Uint8Array(der), i=2; if(d[1]&0x80) i=2+(d[1]&0x7f);
  function part(){ if(d[i++]!==2) throw new Error('der'); var n=d[i++], v=d.slice(i,i+n); i+=n; while(v.length>32&&v[0]===0) v=v.slice(1); var o=new Uint8Array(32); o.set(v,32-v.length); return o; }
  var r=part(), s=part(), out=new Uint8Array(64); out.set(r,0); out.set(s,32); return out;
}
function bioAdd(){
  var L=get(); if(!L||!bioOk) return Promise.reject(new Error('no'));
  return navigator.credentials.create({publicKey:{
    challenge:crypto.getRandomValues(new Uint8Array(32)),
    rp:{name:'מעקב המניות שלי'},
    user:{id:crypto.getRandomValues(new Uint8Array(16)),name:'owner',displayName:'מעקב המניות שלי'},
    pubKeyCredParams:[{type:'public-key',alg:-7},{type:'public-key',alg:-257}],
    authenticatorSelection:{authenticatorAttachment:'platform',userVerification:'required',residentKey:'discouraged'},
    timeout:60000, attestation:'none'}}).then(function(c){
    if(!c) throw new Error('no');
    var r=c.response, pk=null, alg=-7;
    try{ if(r.getPublicKey){ var k=r.getPublicKey(); if(k) pk=b64(k); } if(r.getPublicKeyAlgorithm) alg=r.getPublicKeyAlgorithm(); }catch(e){}
    if(!pk) throw new Error('nopk'); // without the public key the phone's signature could not be checked
    var L2=get(); if(!L2) throw new Error('no'); L2.bio={id:b64(c.rawId),pk:pk,alg:alg}; if(!put(L2)) throw new Error('save'); return true;
  });
}
function bioCheck(){
  var L=get(); if(!L||!L.bio) return Promise.resolve(false);
  var ch=crypto.getRandomValues(new Uint8Array(32));
  return navigator.credentials.get({publicKey:{challenge:ch,allowCredentials:[{type:'public-key',id:unb64(L.bio.id)}],userVerification:'required',timeout:60000}}).then(function(a){
    if(!a||b64(a.rawId)!==L.bio.id) return false;
    var r=a.response, cd=JSON.parse(new TextDecoder().decode(r.clientDataJSON));
    var want=b64(ch).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
    if(cd.type!=='webauthn.get'||cd.challenge!==want||cd.origin!==location.origin) return false;
    var ad=new Uint8Array(r.authenticatorData); if(ad.length<37||!(ad[32]&0x01)||!(ad[32]&0x04)) return false; // 0x01 = present, 0x04 = the phone checked the finger/face
    if(!L.bio.pk) return false;
    return sha256(new TextEncoder().encode(location.hostname)).then(function(rp){ var a=new Uint8Array(rp); for(var i=0;i<32;i++) if(a[i]!==ad[i]) return false; // signed for this site only
     return sha256(r.clientDataJSON).then(function(h){
      var data=cat(r.authenticatorData,h), ec=L.bio.alg!==-257;
      return crypto.subtle.importKey('spki',unb64(L.bio.pk),ec?{name:'ECDSA',namedCurve:'P-256'}:{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['verify']).then(function(key){
        return crypto.subtle.verify(ec?{name:'ECDSA',hash:'SHA-256'}:{name:'RSASSA-PKCS1-v1_5'},key,ec?derToRaw(r.signature):r.signature,data);
      });
    }); });
  });
}

/* ---- the screen ---- */
var scr=document.createElement('div'); scr.id='lockScr'; scr.className='lockscr hidden'; scr.setAttribute('dir','rtl');
scr.innerHTML='<div class="lockbox" role="dialog" aria-modal="true" aria-labelledby="lockTtl">'+
  '<div class="lockico">🔒</div><h2 id="lockTtl" style="margin:0">האפליקציה נעולה</h2>'+
  '<p id="lockMsg" class="hint" style="margin:0"></p>'+
  '<input id="lockIn" type="password" inputmode="numeric" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="20">'+
  '<button id="lockBioGo" class="pri hidden" type="button">👆 כניסה בטביעת אצבע / זיהוי פנים</button>'+
  '<button id="lockGo" class="pri" type="button">כניסה</button>'+
  '<button id="lockPin" type="button" class="lklink hidden">כניסה בקוד במקום</button>'+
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
  var msg={unlock:'הקלד את הקוד כדי להיכנס.',set1:(opts&&opts.wantBio?'לפני טביעת האצבע בוחרים קוד גיבוי, למקרה שהאצבע לא נקלטת. ':'')+'בחר קוד של 4 ספרות לפחות (אפשר גם אותיות).',set2:'הקלד את אותו קוד שוב, לאישור.',verify:'הקלד את הקוד הנוכחי.',
    forgot:'אפשר לבטל את הנעילה. כדי שאף אחד אחר לא יוכל לעקוף אותה, זה ימחק מהמכשיר את מפתח הגישה של טוולב דאטה (תצטרך להדביק אותו שוב) ואת רשימת "המניות שלי" (אפשר לשחזר אותה מגיבוי). ההערות, הסימונים והנתונים נשארים.'}[m];
  q('lockTtl').textContent=t; q('lockMsg').textContent=msg; q('lockErr').textContent='';
  q('lockIn').value=''; q('lockIn').classList.toggle('hidden',m==='forgot');
  q('lockGo').textContent=m==='unlock'?'כניסה':m==='forgot'?'כן, בטל את הנעילה ומחק את המפתח':m==='set2'?'שמור':'המשך';
  q('lockCancel').classList.toggle('hidden',m==='unlock');
  q('lockForgot').classList.toggle('hidden',!(m==='unlock'||m==='verify'));
  var bio=m==='unlock'&&hasBio(); q('lockBioGo').classList.toggle('hidden',!bio);
  pinMode(!bio);
  if(bio){ q('lockMsg').textContent='היכנס בטביעת אצבע (או זיהוי פנים).'; if(!(opts&&opts.noAuto)) setTimeout(function(){ if(mode==='unlock') bioGo(true); },60); }
  scr.classList.remove('hidden'); document.documentElement.classList.add('locked'); inert(true);
  if(m!=='forgot'&&!bio) setTimeout(function(){ try{ q('lockIn').focus(); }catch(e){} },50);
}
function pinMode(on){ // with a fingerprint, the code box stays hidden (no keyboard) until asked for
  var b=mode==='unlock'&&!on; q('lockIn').classList.toggle('hidden',b||mode==='forgot'); q('lockGo').classList.toggle('hidden',b);
  q('lockPin').classList.toggle('hidden',!b); if(b) q('lockForgot').classList.add('hidden'); else q('lockForgot').classList.toggle('hidden',!(mode==='unlock'||mode==='verify'));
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
    try{ var d=JSON.parse(localStorage.getItem('stocktracker_v1')||'null'); if(d&&typeof d==='object'){ d.apiKey=''; d.holdings=[]; localStorage.setItem('stocktracker_v1',JSON.stringify(d)); } localStorage.setItem('st_lock_wipe','1'); }catch(e){}
    put(null); location.reload(); return;
  }
  if(mode==='set1'){ if(v.length<4){ err.textContent='הקוד צריך להיות באורך 4 לפחות.'; return; } first=v; var f=first; show('set2',{after:after}); first=f; return; }
  if(mode==='set2'){ if(v!==first){ err.textContent='הקודים לא זהים. מתחילים מחדש.'; var a=after; setTimeout(function(){ show('set1',{after:a}); },900); return; }
    busy=true; q('lockGo').disabled=true; err.textContent='שומר…';
    setPin(v).then(function(saved){ busy=false; q('lockGo').disabled=false; if(!saved){ err.textContent='לא הצלחתי לשמור בדפדפן הזה.'; return; } hide(); note('הנעילה הופעלה. מעכשיו האפליקציה תבקש את הקוד בכל פתיחה, ואחרי דקה ברקע.'+(bioOk&&!(get()||{}).bio?' עכשיו לחץ על "👆 כניסה בטביעת אצבע" כדי להוסיף גם אותה.':'')); })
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
var bioBusy=false;
function bioGo(auto){
  if(bioBusy||mode!=='unlock') return; bioBusy=true; if(!auto) q('lockErr').textContent='';
  bioCheck().then(function(good){ bioBusy=false;
    if(good&&mode==='unlock'){ var L=get(); if(L){ L.fails=0; L.until=0; put(L); } hide(); }
    else if(!auto) q('lockErr').textContent='טביעת האצבע לא אושרה. נסה שוב, או הקלד את הקוד.';
  }).catch(function(){ bioBusy=false; if(!auto) q('lockErr').textContent='טביעת האצבע בוטלה או לא עבדה. נסה שוב, או הקלד את הקוד.'; });
}
q('lockBioGo').addEventListener('click',function(){ bioGo(false); });
q('lockPin').addEventListener('click',function(){ pinMode(true); q('lockMsg').textContent='הקלד את הקוד כדי להיכנס.'; setTimeout(function(){ try{ q('lockIn').focus(); }catch(e){} },50); });
q('lockGo').addEventListener('click',go);
q('lockIn').addEventListener('keydown',function(e){ if(e.key==='Enter'){ e.preventDefault(); go(); } });
q('lockCancel').addEventListener('click',function(){ if(mode==='forgot'&&forgotFrom==='unlock'&&get()){ show('unlock'); return; } hide(); });
q('lockForgot').addEventListener('click',function(){ forgotFrom=mode; show('forgot'); });

/* ---- lock on open, and again after a minute in the background ---- */
if(get()&&ok) show('unlock');
document.addEventListener('visibilitychange',function(){
  if(document.hidden){ hiddenAt=Date.now(); if(get()&&ok) document.documentElement.classList.add('lockhide'); return; } // hide the data from the app-switcher picture
  document.documentElement.classList.remove('lockhide');
  if(get()&&ok&&mode!=='unlock'&&hiddenAt&&Date.now()-hiddenAt>AWAY_MS) show('unlock'); // also when a lock dialog (change code / forgot) was left open
});
['focus','pointerdown'].forEach(function(ev){ window.addEventListener(ev,function(){ if(!document.hidden) document.documentElement.classList.remove('lockhide'); },true); }); // safety net
window.addEventListener('pageshow',function(e){ document.documentElement.classList.remove('lockhide'); if(e.persisted&&get()&&ok&&mode!=='unlock') show('unlock'); });

/* ---- the Settings part ---- */
function note(t){ var s=q('lockState'); if(s){ s.textContent=t; s.dataset.note='1'; } }
function refreshSettings(){
  var st=q('lockState'); if(!st) return; var on=!!get();
  if(!ok){ st.textContent='הדפדפן הזה לא תומך בנעילה.'; ['lockSet','lockOff','lockNow'].forEach(function(id){ var b=q(id); if(b) b.classList.add('hidden'); }); return; }
  var keepNote=!!st.dataset.note; st.dataset.note='';
  var redo=on&&(get()||{}).bioRedo;
  if(!keepNote) st.textContent=(redo?'⚠️ צריך להוסיף שוב את טביעת האצבע (שדרגנו את הבדיקה שלה). לחץ על הכפתור למטה. ':'')+(on?'הנעילה פעילה: האפליקציה מבקשת קוד בכל פתיחה, ואחרי דקה ברקע.':'הנעילה כבויה. אם תפעיל אותה, האפליקציה תבקש קוד בכל פתיחה בטלפון הזה.')+(on&&hasBio()?' אפשר להיכנס גם בטביעת אצבע.':'');
  q('lockSet').textContent=on?'שינוי הקוד':'הפעלת נעילה בקוד';
  q('lockOff').classList.toggle('hidden',!on); q('lockNow').classList.toggle('hidden',!on);
  var bb=q('lockBio'); if(bb){ var L=get(); bb.classList.remove('hidden'); bb.textContent=L&&L.bio?'הסרת טביעת האצבע':'👆 כניסה בטביעת אצבע / זיהוי פנים'; }
}
function bind(){
  if(mode) inert(true); // the rest of the page exists only now
  if(!q('lockSet')) return;
  q('lockSet').addEventListener('click',function(){ if(get()) show('verify',{after:function(){ show('set1'); }}); else show('set1'); });
  q('lockOff').addEventListener('click',function(){ show('verify',{after:function(){ put(null); hide(); note('הנעילה בוטלה.'); }}); });
  q('lockNow').addEventListener('click',function(){ if(get()) show('unlock',{noAuto:true}); });
  var bb=document.createElement('button'); bb.id='lockBio'; bb.type='button'; bb.className='hidden'; q('lockSet').parentNode.insertBefore(bb,q('lockSet').nextSibling);
  bb.addEventListener('click',function(){
    var L=get();
    if(!bioOk){ note('הטלפון או הדפדפן הזה לא מאפשר לאתרים להשתמש בטביעת אצבע או בזיהוי פנים (אולי לא הוגדרה טביעת אצבע בטלפון עצמו). אפשר להשתמש בקוד.'); refreshSettings(); return; }
    if(!L){ show('set1',{wantBio:true}); return; }
    if(L.bio){ delete L.bio; put(L); refreshSettings(); note('טביעת האצבע הוסרה. הכניסה תהיה רק בקוד.'); return; }
    bb.disabled=true;
    bioAdd().then(function(){ bb.disabled=false; var L3=get(); if(L3&&L3.bioRedo){ delete L3.bioRedo; put(L3); } note('טביעת האצבע נוספה. מעכשיו אפשר להיכנס בה, והקוד נשאר כגיבוי.'); refreshSettings(); })
      .catch(function(e){ bb.disabled=false; note(e&&e.message==='nopk'?'הדפדפן הזה לא מאפשר לבדוק את טביעת האצבע בצורה בטוחה. עדכן את כרום ונסה שוב, או השתמש בקוד.':'לא הצלחתי להוסיף טביעת אצבע (אולי בוטל). אפשר לנסות שוב.'); refreshSettings(); });
  });
  refreshSettings();
}
if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',bind); else bind();
})();
