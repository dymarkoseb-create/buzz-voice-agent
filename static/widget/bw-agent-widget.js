"use strict";
/* ============================================================
   Buzz — widget głosowy buzzwind.ai
   Jeden plik, samodzielny. Wstrzykuje własne style, montuje się
   w <div id="bw-agent-hero"> i dokłada dymek + okno rozmowy.
   Używa zmiennych CSS strony (var(--mint) itd.) z fallbackami.

   SZEW DO agent.js (produkcja):
     BuzzWidget.setState('idle'|'connecting'|'listening'|'speaking'|'error'|'closed')
     BuzzWidget.setLevel(0..1)
     BuzzWidget.pushTranscript('user'|'agent', tekst)
     BuzzWidget.setError(tekst)
   Sterowanie połączeniem (UI to woła):
     window.BuzzAgent.start()   // agent.js nadpisuje: łączy WebRTC + TTS
     window.BuzzAgent.stop()
     window.BuzzAgent.setMuted(bool)
   Dopóki agent.js nie nadpisze BuzzAgent, działa wbudowane DEMO
   (mikrofon = cyan, symulowana odpowiedź = mint). __preview:true.
   ============================================================ */
(function () {

  /* ---------- style ---------- */
  var CSS = `
  #bw-agent-hero{margin-top:40px;max-width:520px}
  .bw-panel{position:relative;border:1px solid var(--line,rgba(255,255,255,.08));border-radius:var(--r,16px);
    background:linear-gradient(180deg,rgba(61,220,151,.06),transparent 62%),var(--panel,#121a26);
    padding:26px 26px 22px;overflow:hidden;box-shadow:var(--shadow,0 26px 70px rgba(0,0,0,.45))}
  .bw-eyebrow{display:inline-flex;align-items:center;gap:9px;color:var(--mint,#3ddc97);font-size:.72rem;font-weight:800;letter-spacing:.13em;text-transform:uppercase;margin-bottom:12px}
  .bw-eyebrow::before{content:"";width:22px;height:1px;background:currentColor;box-shadow:0 0 12px currentColor}
  .bw-h{font-family:'Space Grotesk',sans-serif;font-weight:700;letter-spacing:-.03em;font-size:1.5rem;line-height:1.12;margin:0 0 6px;color:var(--ink,#eef2f7)}
  .bw-sub{color:#D6DEE9;font-size:.96rem;margin:0 0 18px}
  .bw-mic{display:inline-flex;align-items:center;gap:11px;border:0;cursor:pointer;background:var(--mint,#3ddc97);color:#06120c;font-weight:800;font-size:.98rem;padding:14px 24px;border-radius:999px;box-shadow:0 12px 34px var(--mint-glow,rgba(61,220,151,.18));transition:transform .18s,box-shadow .18s}
  .bw-mic:hover{transform:translateY(-2px)}
  .bw-mic svg{width:18px;height:18px;stroke:#06120c;fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
  @keyframes bw-cta-pulse{0%,100%{box-shadow:0 12px 34px rgba(61,220,151,.35),0 0 24px rgba(61,220,151,.32),0 0 0 4px rgba(3,38,143,.12),0 0 22px rgba(3,38,143,.18)}50%{box-shadow:0 18px 52px rgba(61,220,151,.48),0 0 38px rgba(61,220,151,.42),0 0 0 18px rgba(3,38,143,.42),0 0 58px 14px rgba(3,38,143,.46)}}
  @keyframes bw-panel-pulse{0%,100%{border-color:rgba(61,220,151,.20);box-shadow:0 26px 70px rgba(0,0,0,.45),0 0 0 rgba(61,220,151,0)}50%{border-color:rgba(61,220,151,.60);box-shadow:0 26px 70px rgba(0,0,0,.45),0 0 38px rgba(61,220,151,.18)}}
  .bw-panel:not(.bw-open){animation:bw-panel-pulse 2.2s ease-in-out infinite}
  .bw-panel:not(.bw-open) .bw-mic{animation:bw-cta-pulse 1.55s ease-in-out infinite}
  .bw-fine{margin:12px 0 0;color:#B8C3D1;font-size:.78rem}
  .bw-privacy{margin-top:6px;font-size:.72rem;opacity:.85;line-height:1.45}
  .bw-privacy a{color:inherit;text-decoration:underline}
  .bw-idle{margin-top:16px;height:44px;opacity:.75}
  .bw-idle canvas{width:100%;height:100%;display:block}

  .bw-conv{display:none}
  .bw-panel.bw-open .bw-invite{display:none}
  .bw-panel.bw-open .bw-conv{display:block}

  .bw-status{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:12px}
  .bw-state{display:inline-flex;align-items:center;gap:9px;font-family:'Space Grotesk',sans-serif;font-size:.72rem;font-weight:700;letter-spacing:.16em;text-transform:uppercase;color:#D6DEE9}
  .bw-state .d{width:8px;height:8px;border-radius:50%;background:var(--ink-faint,#69758a);transition:background .3s,box-shadow .3s}
  .bw-state[data-s="listening"] .d{background:var(--cyan,#3de8ff);box-shadow:0 0 12px var(--cyan,#3de8ff)}
  .bw-state[data-s="speaking"] .d{background:var(--mint,#3ddc97);box-shadow:0 0 12px var(--mint,#3ddc97)}
  .bw-state[data-s="connecting"] .d{animation:bw-blink 1s steps(2) infinite}
  .bw-state[data-s="error"] .d{background:var(--danger,#ff6b6b);box-shadow:0 0 12px var(--danger,#ff6b6b)}
  @keyframes bw-blink{0%,100%{opacity:.3}50%{opacity:1}}
  .bw-x{border:0;background:transparent;cursor:pointer;color:#9FAABA;width:30px;height:30px;border-radius:8px;display:grid;place-items:center;transition:background .2s,color .2s}
  .bw-x:hover{background:rgba(255,255,255,.05);color:var(--ink,#eef2f7)}
  .bw-x svg{width:16px;height:16px;stroke:currentColor;fill:none;stroke-width:2;stroke-linecap:round}
  .bw-viz{height:92px;margin-bottom:12px}
  .bw-viz canvas{width:100%;height:100%;display:block}
  .bw-log{max-height:180px;overflow:auto;display:flex;flex-direction:column;gap:8px;margin-bottom:14px;padding-right:4px}
  .bw-log:empty{display:none}
  .bw-msg{font-size:.9rem;line-height:1.45;padding:9px 12px;border-radius:11px;max-width:88%}
  .bw-msg.user{align-self:flex-end;background:rgba(61,232,255,.10);border:1px solid rgba(61,232,255,.22);color:var(--ink,#eef2f7)}
  .bw-msg.agent{align-self:flex-start;background:var(--bg-soft,#0e141d);border:1px solid var(--line,rgba(255,255,255,.08));color:#D6DEE9}
  .bw-actions{display:flex;gap:9px}
  .bw-btn{flex:1;display:inline-flex;align-items:center;justify-content:center;gap:8px;border:1px solid var(--line-strong,rgba(255,255,255,.15));background:transparent;color:var(--ink,#eef2f7);font-weight:700;font-size:.86rem;padding:11px;border-radius:999px;cursor:pointer;transition:background .2s,border-color .2s,color .2s}
  .bw-btn:hover{background:rgba(255,255,255,.04)}
  .bw-btn svg{width:15px;height:15px;stroke:currentColor;fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
  .bw-btn[data-muted="true"]{border-color:var(--mint,#3ddc97);color:var(--mint,#3ddc97)}
  .bw-btn.end{border-color:rgba(255,107,107,.4);color:#ffb4ae}
  .bw-btn.end:hover{background:var(--danger-soft,rgba(255,107,107,.09))}

  .bw-bubble{position:fixed;right:22px;bottom:22px;z-index:120;width:60px;height:60px;border:0;padding:0;border-radius:50%;cursor:pointer;background:var(--panel,#121a26);box-shadow:0 14px 34px rgba(0,0,0,.5),inset 0 0 0 1px var(--line-strong,rgba(255,255,255,.15));opacity:0;transform:translateY(16px) scale(.9);pointer-events:none;transition:opacity .35s cubic-bezier(.16,1,.3,1),transform .35s cubic-bezier(.16,1,.3,1),box-shadow .2s}
  .bw-bubble.show{opacity:1;transform:none;pointer-events:auto}
  .bw-bubble canvas{width:100%;height:100%;display:block;border-radius:50%}
  .bw-bubble::after{content:"Porozmawiaj z Buzzem";position:absolute;right:72px;top:50%;transform:translateY(-50%);white-space:nowrap;font-family:'Space Grotesk',sans-serif;font-size:.82rem;font-weight:600;color:#DDE5EE;background:var(--panel,#121a26);padding:8px 13px;border:1px solid rgba(255,255,255,.16);border-radius:10px;opacity:1;pointer-events:none;transition:opacity .2s,color .2s,border-color .2s,background .2s,transform .2s}
  .bw-bubble:hover{box-shadow:0 16px 40px rgba(0,0,0,.52),0 0 24px rgba(61,220,151,.24),inset 0 0 0 1px rgba(61,232,255,.28)}
  .bw-bubble:hover::after{opacity:1;color:var(--mint,#3ddc97);border-color:rgba(61,220,151,.45);background:#172130;transform:translateY(-50%) translateX(-3px)}

  .bw-dock{position:fixed;right:22px;bottom:92px;z-index:121;width:min(380px,calc(100vw - 44px));max-height:560px;display:none;flex-direction:column;border:1px solid var(--line-strong,rgba(255,255,255,.15));border-radius:18px;background:var(--panel,#121a26);box-shadow:var(--shadow,0 26px 70px rgba(0,0,0,.45));overflow:hidden}
  .bw-dock.show{display:flex;animation:bw-up .3s cubic-bezier(.16,1,.3,1)}
  @keyframes bw-up{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:none}}
  .bw-dock .bw-dock-body{padding:18px;overflow:auto}
  .bw-dock .bw-log{max-height:220px}

  @media(max-width:820px){
    #bw-agent-hero{margin-top:32px;max-width:none}
    @keyframes bw-cta-pulse-mobile{0%,100%{box-shadow:0 10px 30px rgba(61,220,151,.38),0 0 22px rgba(61,220,151,.34),0 0 0 4px rgba(3,38,143,.15),0 0 22px rgba(3,38,143,.20)}50%{box-shadow:0 16px 46px rgba(61,220,151,.52),0 0 36px rgba(61,220,151,.46),0 0 0 20px rgba(3,38,143,.48),0 0 64px 15px rgba(3,38,143,.52)}}
    .bw-panel:not(.bw-open) .bw-mic{animation:bw-cta-pulse-mobile 1.45s ease-in-out infinite}
    .bw-bubble{right:16px;bottom:16px}
    .bw-bubble::after{font-size:.76rem;padding:7px 10px}
    .bw-dock{right:16px;left:16px;width:auto;bottom:84px}
  }
  @media(prefers-reduced-motion:reduce){
    .bw-panel:not(.bw-open),.bw-panel:not(.bw-open) .bw-mic{animation:none}
    .bw-state[data-s="connecting"] .d{animation:none}
    .bw-bubble{transition:opacity .2s}
    .bw-dock.show{animation:none}
  }`;

  var MIC_SVG = '<svg viewBox="0 0 24 24"><path d="M12 2a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3zM5 11a7 7 0 0 0 14 0M12 18v3"/></svg>';
  var X_SVG   = '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>';
  var MUTE_SVG= '<svg viewBox="0 0 24 24"><path d="M9 9v3a3 3 0 0 0 5 2M15 11V5a3 3 0 0 0-6 0M5 11a7 7 0 0 0 10 6M12 18v3M3 3l18 18"/></svg>';

  var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* ---------- kolory ---------- */
  function cssVar(name, fb){ var v = getComputedStyle(document.documentElement).getPropertyValue(name).trim(); return v || fb; }
  function hexToRgb(h){ h=h.replace("#",""); if(h.length===3) h=h.split("").map(function(c){return c+c;}).join(""); return [parseInt(h.slice(0,2),16),parseInt(h.slice(2,4),16),parseInt(h.slice(4,6),16)]; }
  function rgba(rgb,a){ return "rgba("+rgb.map(Math.round).join(",")+","+a+")"; }
  var COL;
  function readColors(){
    COL = {
      mint:  hexToRgb(cssVar("--mint","#3ddc97")),
      cyan:  hexToRgb(cssVar("--cyan","#3de8ff")),
      muted: hexToRgb(cssVar("--ink-faint","#69758a")),
      danger:hexToRgb(cssVar("--danger","#ff6b6b"))
    };
  }

  /* ---------- stan / poziom ---------- */
  var state = "idle";       // idle | connecting | listening | speaking | error | closed
  var target = 0, smooth = 0;
  var curRGB, dstRGB;
  var LABELS = { idle:"Gotowy", connecting:"Łączę…", listening:"Słucham", speaking:"Buzz mówi", error:"Błąd", closed:"Rozłączono" };
  function colorFor(s){ if(s==="listening")return COL.cyan; if(s==="speaking")return COL.mint; if(s==="error")return COL.danger; return COL.muted; }

  /* ---------- rejestr płócien ---------- */
  var canvases = []; // {el,ctx,kind,w,h,dpr}
  function reg(el, kind){
    var o = { el:el, ctx:el.getContext("2d"), kind:kind, w:0,h:0,dpr:1 };
    function size(){ var d=window.devicePixelRatio||1,r=el.getBoundingClientRect(); o.dpr=d; o.w=Math.max(1,Math.round(r.width*d)); o.h=Math.max(1,Math.round(r.height*d)); el.width=o.w; el.height=o.h; }
    o.size = size; size(); canvases.push(o); return o;
  }

  var N = 84;
  var levels = new Float32Array(N);

  function drawWave(o){
    var ctx=o.ctx,w=o.w,h=o.h,mid=h/2,maxA=h*0.42,step=w/(N-1);
    ctx.clearRect(0,0,w,h);
    var col="rgb("+curRGB.map(Math.round).join(",")+")";
    ctx.beginPath();
    for(var i=0;i<N;i++){ var f=Math.sin((i/(N-1))*Math.PI); var y=mid-levels[i]*maxA*f; if(i===0)ctx.moveTo(i*step,y); else ctx.lineTo(i*step,y); }
    for(var j=N-1;j>=0;j--){ var f2=Math.sin((j/(N-1))*Math.PI); ctx.lineTo(j*step,mid+levels[j]*maxA*f2); }
    ctx.closePath();
    var g=ctx.createLinearGradient(0,mid-maxA,0,mid+maxA);
    g.addColorStop(0,rgba(curRGB,0)); g.addColorStop(.5,rgba(curRGB,.26)); g.addColorStop(1,rgba(curRGB,0));
    ctx.fillStyle=g; ctx.fill();
    ctx.lineWidth=2*o.dpr; ctx.strokeStyle=col; ctx.shadowColor=col; ctx.shadowBlur=12*o.dpr;
    ctx.beginPath();
    for(var k=0;k<N;k++){ var f3=Math.sin((k/(N-1))*Math.PI); var yy=mid-levels[k]*maxA*f3; if(k===0)ctx.moveTo(k*step,yy); else ctx.lineTo(k*step,yy); }
    ctx.stroke(); ctx.shadowBlur=0;
  }
  function drawRing(o){
    var ctx=o.ctx,w=o.w,h=o.h,cx=w/2,cy=h/2,rB=Math.min(w,h)*0.30;
    ctx.clearRect(0,0,w,h);
    var col="rgb("+curRGB.map(Math.round).join(",")+")";
    ctx.lineWidth=2*o.dpr; ctx.strokeStyle=rgba(curRGB,.35);
    ctx.beginPath(); ctx.arc(cx,cy,rB,0,Math.PI*2); ctx.stroke();
    ctx.strokeStyle=col; ctx.shadowColor=col; ctx.shadowBlur=10*o.dpr;
    ctx.beginPath(); ctx.arc(cx,cy,rB+smooth*(Math.min(w,h)*0.16),0,Math.PI*2); ctx.stroke(); ctx.shadowBlur=0;
    ctx.fillStyle=col; ctx.beginPath(); ctx.arc(cx,cy,(Math.min(w,h)*0.07)*(1+smooth*0.9),0,Math.PI*2); ctx.fill();
  }

  function frame(){
    var base;
    if(state==="listening"||state==="speaking") base=target;
    else if(state==="connecting") base=0.12+0.05*Math.sin(performance.now()/220);
    else if(state==="error") base=0.04;
    else base = reduce?0.05:0.06+0.03*Math.sin(performance.now()/900);
    var k = base>smooth?0.35:0.12; smooth += (base-smooth)*k;
    levels.copyWithin(0,1); levels[N-1]=smooth;
    curRGB=[curRGB[0]+(dstRGB[0]-curRGB[0])*0.08,curRGB[1]+(dstRGB[1]-curRGB[1])*0.08,curRGB[2]+(dstRGB[2]-curRGB[2])*0.08];
    for(var i=0;i<canvases.length;i++){ var o=canvases[i]; if(!o.el.isConnected||o.el.offsetParent===null&&o.kind!=="ring") continue; if(o.kind==="ring")drawRing(o); else drawWave(o); }
    requestAnimationFrame(frame);
  }

  /* ---------- budowa DOM ---------- */
  var els = {}; // referencje
  function convHTML(host){
    return ''+
      '<div class="bw-status">'+
        '<span class="bw-state" data-s="idle"><span class="d"></span><span class="t">Gotowy</span></span>'+
        '<button class="bw-x" type="button" aria-label="Zakończ rozmowę" data-act="end-x">'+X_SVG+'</button>'+
      '</div>'+
      '<div class="bw-viz"><canvas data-viz="'+host+'" aria-hidden="true"></canvas></div>'+
      '<div class="bw-log" role="log" aria-live="polite"></div>'+
      '<div class="bw-actions">'+
        '<button class="bw-btn" type="button" data-act="mute"><span class="i">'+MUTE_SVG+'</span><span class="t">Wycisz</span></button>'+
        '<button class="bw-btn end" type="button" data-act="end">'+X_SVG+'Zakończ</button>'+
      '</div>';
  }

  function build(){
    // 1) panel w hero (jeśli jest mount)
    var mount = document.getElementById("bw-agent-hero");
    if(mount){
      var panel=document.createElement("div"); panel.className="bw-panel";
      panel.innerHTML =
        '<div class="bw-invite">'+
          '<span class="bw-eyebrow">Wirtualny asystent Buzzwind</span>'+
          '<h3 class="bw-h">Porozmawiaj z Buzzem</h3>'+
          '<p class="bw-sub">Zapytaj o cokolwiek. Odpowie głosem.</p>'+
          '<button class="bw-mic" type="button" data-act="start-hero">'+MIC_SVG+'Rozpocznij rozmowę</button>'+
          '<p class="bw-fine">Rozmowa głosowa · wymaga dostępu do mikrofonu</p>'+
          '<p class="bw-fine bw-privacy">Rozmowa jest zapisywana jako tekst, '+
            'żeby poprawiać odpowiedzi Buzza — bez nagrania audio. '+
            '<a href="https://buzzwind.ai/polityka-prywatnosci/" '+
            'target="_blank" rel="noopener">Polityka prywatności</a></p>'+
          '<div class="bw-idle"><canvas data-viz="idle" aria-hidden="true"></canvas></div>'+
        '</div>'+
        '<div class="bw-conv">'+convHTML("hero")+'</div>';
      mount.appendChild(panel);
      els.panel=panel;
      reg(panel.querySelector('[data-viz="idle"]'),"wave");
      reg(panel.querySelector('[data-viz="hero"]'),"wave");
    }

    // 2) dymek + okno
    var bubble=document.createElement("button");
    bubble.className="bw-bubble"; bubble.type="button";
    bubble.setAttribute("aria-label","Porozmawiaj z Buzzem");
    bubble.innerHTML='<canvas data-viz="ring" aria-hidden="true"></canvas>';
    document.body.appendChild(bubble); els.bubble=bubble;
    reg(bubble.querySelector('[data-viz="ring"]'),"ring");

    var dock=document.createElement("div"); dock.className="bw-dock"; dock.setAttribute("role","dialog"); dock.setAttribute("aria-label","Rozmowa z Buzzem");
    dock.innerHTML='<div class="bw-dock-body">'+convHTML("dock")+'</div>';
    document.body.appendChild(dock); els.dock=dock;
    reg(dock.querySelector('[data-viz="dock"]'),"wave");

    bindEvents();
    observeHero(mount);
  }

  /* ---------- interakcje ---------- */
  var open=false, muted=false;
  function eachState(fn){ document.querySelectorAll(".bw-state").forEach(fn); }
  function eachLog(fn){ document.querySelectorAll(".bw-log").forEach(fn); }

  function openHero(){ if(els.panel){ els.panel.classList.add("bw-open"); } open=true; startAgent(); }
  function openDock(){ els.dock.classList.add("show"); open=true; startAgent(); }
  function closeAll(){ open=false; if(els.panel)els.panel.classList.remove("bw-open"); els.dock.classList.remove("show"); stopAgent(); }

  function bindEvents(){
    document.addEventListener("click", function(e){
      var b=e.target.closest("[data-act]"); if(!b)return;
      var a=b.getAttribute("data-act");
      if(a==="start-hero") openHero();
      else if(a==="end"||a==="end-x") closeAll();
      else if(a==="mute") toggleMute(b);
    });
    els.bubble.addEventListener("click", function(){ if(els.dock.classList.contains("show")) closeAll(); else openDock(); });
    document.addEventListener("keydown", function(e){ if(e.key==="Escape"&&open) closeAll(); });
  }
  function toggleMute(){
    muted=!muted;
    document.querySelectorAll('[data-act="mute"]').forEach(function(b){
      b.setAttribute("data-muted",muted?"true":"false");
      var t=b.querySelector(".t"); if(t)t.textContent=muted?"Wyciszony":"Wycisz";
    });
    if(window.BuzzAgent&&BuzzAgent.setMuted) BuzzAgent.setMuted(muted);
  }

  /* dymek pojawia się, gdy panel w hero wyjdzie z widoku */
  function observeHero(mount){
    if(!mount){ els.bubble.classList.add("show"); return; }
    if(!("IntersectionObserver" in window)){ els.bubble.classList.add("show"); return; }
    var io=new IntersectionObserver(function(en){
      en.forEach(function(x){ els.bubble.classList.toggle("show", !x.isIntersecting); });
    },{threshold:0.15});
    io.observe(mount);
  }

  /* ---------- interfejs publiczny ---------- */
  var BuzzWidget = {
    setState:function(s){
      if(!LABELS[s])return; state=s; dstRGB=colorFor(s);
      eachState(function(el){ el.setAttribute("data-s", s==="closed"?"idle":s); var t=el.querySelector(".t"); if(t)t.textContent=LABELS[s]; });
    },
    setLevel:function(v){ if(typeof v==="number"&&!isNaN(v)) target=Math.max(0,Math.min(1,v)); },
    pushTranscript:function(role,text){
      if(!text)return;
      eachLog(function(log){
        if(!log.closest(".bw-conv,.bw-dock-body"))return;
        var m=document.createElement("div"); m.className="bw-msg "+(role==="user"?"user":"agent"); m.textContent=text;
        log.appendChild(m); log.scrollTop=log.scrollHeight;
      });
    },
    setError:function(text){ this.pushTranscript("agent", text||"Coś poszło nie tak."); this.setState("error"); }
  };
  window.BuzzWidget = BuzzWidget;

  /* ---------- SZEW: start/stop rozmowy ---------- */
  function startAgent(){ if(window.BuzzAgent&&BuzzAgent.start) BuzzAgent.start(); }
  function stopAgent(){ if(window.BuzzAgent&&BuzzAgent.stop) BuzzAgent.stop(); BuzzWidget.setState("closed"); BuzzWidget.setLevel(0); }

  /* ---------- DEMO (podgląd) — agent.js to nadpisze ---------- */
  window.BuzzAgent = window.BuzzAgent || (function(){
    var mic=null, ac=null, raf=null, timers=[], running=false, speaking=false;
    function clearTimers(){ timers.forEach(clearTimeout); timers=[]; }
    return {
      __preview:true,
      async start(){
        if(running)return; running=true; speaking=false;
        BuzzWidget.setState("connecting");
        timers.push(setTimeout(async function(){
          try{ mic=await navigator.mediaDevices.getUserMedia({audio:true}); }
          catch(e){ BuzzWidget.setError("Brak zgody na mikrofon. Zezwól w przeglądarce i spróbuj ponownie."); running=false; return; }
          var Ctx=window.AudioContext||window.webkitAudioContext; ac=new Ctx();
          if(ac.state==="suspended"){ try{ await ac.resume(); }catch(e){} }
          var src=ac.createMediaStreamSource(mic), an=ac.createAnalyser(); an.fftSize=512; src.connect(an);
          var data=new Uint8Array(an.fftSize);
          BuzzWidget.setState("listening");
          BuzzWidget.pushTranscript("agent","To jest podgląd. Powiedz coś — fala reaguje na Twój głos (cyan). Za chwilę pokażę też kolor Buzza (mint).");
          (function loop(){
            an.getByteTimeDomainData(data);
            var s=0; for(var i=0;i<data.length;i++){var v=(data[i]-128)/128; s+=v*v;}
            var rms=Math.sqrt(s/data.length);
            if(!speaking) BuzzWidget.setLevel(Math.min(1,rms*3.2));
            raf=requestAnimationFrame(loop);
          })();
          // symulowana odpowiedź agenta — tylko podgląd
          timers.push(setTimeout(function(){
            speaking=true; BuzzWidget.setState("speaking");
            BuzzWidget.pushTranscript("agent","Tak brzmi kolor Buzza. W produkcji tu leci głos z ElevenLabs, a poziom bierze się z realnego dźwięku.");
            var t0=performance.now();
            (function spk(){
              if(!speaking)return;
              BuzzWidget.setLevel(0.25+0.6*Math.abs(Math.sin((performance.now()-t0)/180)));
              if(performance.now()-t0<3200) requestAnimationFrame(spk);
              else { speaking=false; if(running) BuzzWidget.setState("listening"); }
            })();
          }, 3000));
        }, 700));
      },
      stop(){ running=false; speaking=false; clearTimers(); if(raf)cancelAnimationFrame(raf); if(mic){mic.getTracks().forEach(function(t){t.stop();}); mic=null;} if(ac){try{ac.close();}catch(e){} ac=null;} },
      setMuted(m){ if(mic) mic.getAudioTracks().forEach(function(t){ t.enabled=!m; }); }
    };
  })();

  /* ---------- init ---------- */
  function init(){
    var st=document.createElement("style"); st.id="bw-widget-styles"; st.textContent=CSS; document.head.appendChild(st);
    readColors(); curRGB=COL.muted.slice(); dstRGB=COL.muted.slice();
    build();
    BuzzWidget.setState("idle");
    window.addEventListener("resize", function(){ canvases.forEach(function(o){ o.size(); }); });
    requestAnimationFrame(frame);
  }
  if(document.readyState==="loading") document.addEventListener("DOMContentLoaded", init);
  else init();

})();
