'use strict';
// Decisions screen (Step A). Renders into #decisions-screen if present; house admin only via API 403.
(function(){var el=document.getElementById('decisions-screen');if(!el)return;
 function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];});}
 fetch('/api/agents/automation').then(function(r){return r.json();}).then(function(d){
  var tab=document.getElementById('tab-decisions');if(tab&&d.ok)tab.style.display='';if(!d.ok){el.textContent='Decisions unavailable.';return;}
  var h='<h2>Decisions</h2><p id="dec-msg" role="alert"></p><p>Automation '+(d.switches.master?'ON':'OFF (kill switch)')+' · Daily ceiling '+d.settings.daily_ceiling+' (default, confirm) · AI spend cap TBD · Contact type: '+d.settings.contact_type+' (none = nobody contacted, Michael to choose) · '+(d.settings.weekdays_only?'Weekdays only (default, confirm)':'Every day')+'</p>';
  h+='<h3>Tell Scribe who to collect</h3><input id="scribe-words" placeholder="faith-based influencers, all sizes"><button id="scribe-ask">Ask Scribe</button><p id="scribe-repeat"></p><button id="scribe-yes" style="display:none">Yes, start this job</button><button id="scribe-no" style="display:none">Not yet</button>';
  h+='<h3>Posting preferences</h3><input id="pref-platforms" placeholder="platforms"><input id="pref-tone" placeholder="tone"><input id="pref-frequency" placeholder="how often"><input id="pref-time" placeholder="time of day"><button id="pref-save">Save preferences</button>';
  h+='<h3>What to collect</h3><input id="dec-words" placeholder="collect influencers"><button id="dec-add">Add</button><ul>';
  d.instructions.forEach(function(i){h+='<li>'+esc(i.words)+' — '+esc(i.status)+' <button data-pause="'+i.id+'">Pause</button> <button data-remove="'+i.id+'">Remove</button></li>';});
  h+='</ul><h3>Daily pool summary</h3>';
  if(!d.pool.length)h+='<p>No pool items waiting.</p>';
  d.pool.forEach(function(p){h+='<div>'+esc(p.words)+': found '+p.found+', vetted '+p.vetted+', gated '+esc(p.gated_json)+' <button data-approve="'+p.id+'">Approve</button> <button data-discard="'+p.id+'">Discard</button></div>';});
  el.innerHTML=h;
  fetch('/api/agents/automation/scribe/preferences').then(function(r){return r.json();}).then(function(d){if(!d.ok||!d.preferences)return;var p=d.preferences;var map={'pref-platforms':p.platforms,'pref-tone':p.tone,'pref-frequency':p.frequency,'pref-time':p.time_of_day};Object.keys(map).forEach(function(id){var i=document.getElementById(id);if(i)i.value=map[id]||'';});}).catch(function(){});
  function msg(t){var m=document.getElementById('dec-msg');if(m)m.textContent=t;}
  function send(method,u,b){return fetch(u,{method:method,headers:{'Content-Type':'application/json','X-Requested-With':'XMLHttpRequest'},body:JSON.stringify(b||{})}).then(function(r){return r.json().catch(function(){return{};}).then(function(d){if(r.ok&&d.ok!==false){location.reload();return;}
    if(d.error==='automation_off')msg('Automation is OFF, nothing executed.');
    else msg('That did not go through ('+(d.error||r.status)+'). Nothing was changed.');});}).catch(function(){msg('That did not go through (network). Nothing was changed.');});}
  var scribeJobId=null;
  function askScribe(){fetch('/api/agents/automation/scribe/job',{method:'POST',headers:{'Content-Type':'application/json','X-Requested-With':'XMLHttpRequest'},body:JSON.stringify({words:document.getElementById('scribe-words').value})}).then(function(r){return r.json();}).then(function(d){if(!d.ok){msg('That did not go through ('+(d.error||'bad')+'). Nothing was changed.');return;}scribeJobId=d.instruction.id;document.getElementById('scribe-repeat').textContent=d.repeat;document.getElementById('scribe-yes').style.display='';document.getElementById('scribe-no').style.display='';}).catch(function(){msg('That did not go through (network). Nothing was changed.');});}
  var ask=document.getElementById('scribe-ask');if(ask)ask.onclick=askScribe;
  var yes=document.getElementById('scribe-yes');if(yes)yes.onclick=function(){if(scribeJobId)send('POST','/api/agents/automation/scribe/job/'+scribeJobId+'/confirm',{yes:true});};
  var no=document.getElementById('scribe-no');if(no)no.onclick=function(){if(scribeJobId)send('POST','/api/agents/automation/scribe/job/'+scribeJobId+'/confirm',{yes:false});};
  var pref=document.getElementById('pref-save');if(pref)pref.onclick=function(){send('PUT','/api/agents/automation/scribe/preferences',{platforms:document.getElementById('pref-platforms').value,tone:document.getElementById('pref-tone').value,frequency:document.getElementById('pref-frequency').value,time_of_day:document.getElementById('pref-time').value});};
  var add=document.getElementById('dec-add');if(add)add.onclick=function(){send('POST','/api/agents/automation/instructions',{words:document.getElementById('dec-words').value});};
  el.querySelectorAll('[data-pause]').forEach(function(b){b.onclick=function(){send('PATCH','/api/agents/automation/instructions/'+b.dataset.pause,{status:'paused'});};});
  el.querySelectorAll('[data-remove]').forEach(function(b){b.onclick=function(){if(b.dataset.armed){send('PATCH','/api/agents/automation/instructions/'+b.dataset.remove,{status:'removed'});}else{b.dataset.armed='1';b.textContent='Sure? Click again to remove';msg('Click Remove again to confirm. Nothing removed yet.');}};});
  el.querySelectorAll('[data-approve]').forEach(function(b){b.onclick=function(){send('POST','/api/agents/automation/pool/'+b.dataset.approve+'/approve',{});};});
  el.querySelectorAll('[data-discard]').forEach(function(b){b.onclick=function(){if(b.dataset.armed){send('POST','/api/agents/automation/pool/'+b.dataset.discard+'/discard',{});}else{b.dataset.armed='1';b.textContent='Sure? Click again to discard';msg('Click Discard again to confirm. Nothing discarded yet.');}};});
 }).catch(function(){el.textContent='Decisions unavailable.';});
})();
