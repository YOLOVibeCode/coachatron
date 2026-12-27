import { raw, type SafeHtml } from './html.js';

export interface VoiceInputScriptOpts {
  buttonId: string;
  textareaId: string;
  statusId: string;
  listeningText: string;
  doneText?: string;
  unavailableText?: string;
}

/** Inline browser dictation for a textarea + mic button (landing week box, schedule setup). */
export function voiceInputScript(opts: VoiceInputScriptOpts): SafeHtml {
  const listening = JSON.stringify(opts.listeningText);
  const done = JSON.stringify(opts.doneText ?? 'Got it! Feel free to edit anything below.');
  const unavailable = JSON.stringify(
    opts.unavailableText ?? "Voice isn't available here, but you can type it in instead.",
  );
  const btnId = JSON.stringify(opts.buttonId);
  const taId = JSON.stringify(opts.textareaId);
  const statusId = JSON.stringify(opts.statusId);

  return raw(`<script>(function(){
var SR=window.SpeechRecognition||window.webkitSpeechRecognition;
var btn=document.getElementById(${btnId});
var ta=document.getElementById(${taId});
var status=document.getElementById(${statusId});
var LISTEN=${listening};
var DONE=${done};
var UNAVAIL=${unavailable};
if(!btn||!ta)return;
if(!SR){btn.hidden=true;if(status)status.textContent=UNAVAIL;return;}
var rec=new SR();rec.continuous=true;rec.interimResults=true;var listening=false;var active=false;var heard=false;var base="";
btn.addEventListener("click",function(){if(listening){rec.stop();return;}try{rec.start();}catch(e){btn.hidden=true;if(status)status.textContent=UNAVAIL;}});
ta.addEventListener("input",function(){active=false;if(listening)rec.stop();});
rec.onstart=function(){listening=true;active=true;heard=false;base=ta.value;btn.setAttribute("aria-pressed","true");if(status)status.textContent=LISTEN;};
rec.onend=function(){listening=false;btn.setAttribute("aria-pressed","false");if(status){if(status.textContent===LISTEN)status.textContent=heard?DONE:"";}};
rec.onerror=function(){listening=false;btn.setAttribute("aria-pressed","false");btn.hidden=true;if(status)status.textContent=UNAVAIL;};
rec.onresult=function(ev){if(!active)return;var fin="",live="";for(var i=0;i<ev.results.length;i++){var r=ev.results[i],t=String(r[0].transcript||"").trim();if(!t)continue;if(!r.isFinal){live+=(live?" ":"")+t;continue;}var lf=fin.toLowerCase(),lt=t.toLowerCase();if(lf&&lt.indexOf(lf)===0)fin=t;else if(!lf||lf.slice(-lt.length)!==lt)fin+=(fin?" ":"")+t;}var said=(fin+(fin&&live?" ":"")+live).trim();if(said)heard=true;ta.value=base+(base&&said&&!/\\s$/.test(base)?" ":"")+said;};
})();</script>`);
}