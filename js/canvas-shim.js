/* ============================================
   Tricorder Agent — canvas storage shim
   ------------------------------------------------------------------
   A live canvas runs in an iframe with sandbox="allow-scripts" and without
   allow-same-origin. That is deliberate: the page gets an origin of its own
   and cannot reach the app, its storage or the agent API.

   The price is that localStorage, sessionStorage and document.cookie do not
   just return nothing in there, they THROW, before anything is drawn. A game
   that reads its high score comes up blank. This snippet goes ahead of the
   page's own scripts and puts in-memory stand-ins in their place. The data
   lives as long as the frame does.
   ============================================ */

const TricorderCanvasShim = (() => {
    // One self-contained <script>. Kept as a single line so it can be
    // embedded in a srcdoc attribute without any escaping surprises.
    const SCRIPT = '<script>/* tricorder sandbox storage shim */(function(){'
        + 'function mk(){var d=Object.create(null);'
        + 'var api={getItem:function(k){k=String(k);return k in d?d[k]:null;},'
        + 'setItem:function(k,v){d[String(k)]=String(v);},'
        + 'removeItem:function(k){delete d[String(k)];},'
        + 'clear:function(){d=Object.create(null);},'
        + 'key:function(i){var ks=Object.keys(d);return i<ks.length?ks[i]:null;}};'
        // configurable:true matters: ownKeys below reports only the stored keys
        // (as real Storage does), and a Proxy may not hide a non-configurable
        // own property — Object.keys(store) would throw a TypeError.
        + 'Object.defineProperty(api,"length",{configurable:true,get:function(){return Object.keys(d).length;}});'
        // Real Storage also answers plain property access (store.theme = "dark"),
        // which plenty of demos use — a Proxy covers both styles.
        + 'if(typeof Proxy!=="function")return api;'
        + 'return new Proxy(api,{get:function(t,p){return p in t?t[p]:(typeof p==="string"&&p in d?d[p]:undefined);},'
        + 'set:function(t,p,v){if(!(p in t))d[String(p)]=String(v);return true;},'
        + 'has:function(t,p){return (p in t)||(p in d);},'
        + 'deleteProperty:function(t,p){delete d[p];return true;},'
        + 'ownKeys:function(){return Object.keys(d);},'
        + 'getOwnPropertyDescriptor:function(t,p){return p in d?{value:d[p],writable:true,enumerable:true,configurable:true}:undefined;}});}'
        // Unreachable covers both cases: the getter throws (sandboxed), and
        // the object exists but refuses writes (Safari private browsing).
        + 'function unreachable(n){try{var s=window[n];if(!s)return true;s.setItem("__tcs","1");s.removeItem("__tcs");return false;}catch(e){return true;}}'
        + 'var names=["localStorage","sessionStorage"];'
        + 'for(var i=0;i<names.length;i++){var n=names[i];if(!unreachable(n))continue;var store=mk();'
        + 'try{Object.defineProperty(window,n,{value:store,configurable:true});}catch(e){try{window[n]=store;}catch(_){}}}'
        + 'try{void document.cookie;}catch(e){var jar={};'
        + 'try{Object.defineProperty(document,"cookie",{configurable:true,'
        + 'get:function(){return Object.keys(jar).map(function(k){return k+"="+jar[k];}).join("; ");},'
        + 'set:function(v){var p=String(v).split(";")[0];var i2=p.indexOf("=");if(i2>0)jar[p.slice(0,i2).trim()]=p.slice(i2+1);}});}catch(_){}}'
        + '})();<\/script>';

    // The flags of every canvas frame. NEVER add allow-same-origin. The other two
    // bring back alert/confirm/prompt and form submission, which demos use and
    // which cannot reach the parent page.
    const SANDBOX = 'allow-scripts allow-modals allow-forms';

    // Put the shim ahead of the page's own scripts: right after <head> when
    // there is one, else after the doctype/<html>, else at the very front.
    function inject(html) {
        const doc = String(html);
        if (/<head[^>]*>/i.test(doc)) return doc.replace(/<head[^>]*>/i, `$&${SCRIPT}`);
        if (/<html[^>]*>/i.test(doc)) return doc.replace(/<html[^>]*>/i, `$&${SCRIPT}`);
        return SCRIPT + doc;
    }

    // The same page in a tab of its own. A blob: URL inherits the origin of the
    // app that made it, so opening the model's HTML directly would hand it the
    // agent API. This page holds nothing but a sandboxed frame.
    function standalone(html) {
        const attr = inject(html).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
        return '<!doctype html><meta charset="utf-8"><title>Canvas</title>'
            + '<style>html,body{margin:0;height:100%;background:#fff}iframe{display:block;width:100%;height:100%;border:0}</style>'
            + `<iframe sandbox="${SANDBOX}" referrerpolicy="no-referrer" srcdoc="${attr}"></iframe>`;
    }

    return { SCRIPT, SANDBOX, inject, standalone };
})();

if (typeof module !== 'undefined' && module.exports) {
    module.exports = TricorderCanvasShim;
}
if (typeof window !== 'undefined') {
    window.TricorderCanvasShim = TricorderCanvasShim;
}
